import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { CommandJobs } from '../src/runtime/command-jobs.mjs';
import { openDshWorkspace } from '../src/runtime/index.mjs';

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-jobs-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('expected job transition');
}

test('queue failure retains completion, restart retries the same ID without executing the command again', async t => {
  const dir = tempDirectory(t);
  const errors = [];
  let executions = 0;
  const first = new CommandJobs(dir, () => false, error => errors.push(error));
  const receipt = JSON.parse(await first.run('node', 0, undefined, () => {
    executions++;
    return JSON.stringify({code: 0, stdout: 'ok'});
  }));
  await until(() => errors.length);
  assert.equal(first.operate({action: 'read', id: receipt.id}).state, 'completed');
  await first.close();
  const delivered = [];
  const next = new CommandJobs(dir, (entry, {retry}) => { delivered.push({id: entry.id, retry}); });
  await until(() => delivered.length);
  assert.equal(next.operate({action: 'read', id: receipt.id}).result.stdout, 'ok');
  await next.close();
  assert.deepEqual(delivered, [{id: receipt.id, retry: true}]);
  assert.equal(executions, 1);
  const saved = JSON.parse(readFileSync(join(dir, receipt.id + '.json'), 'utf8'));
  assert.equal(saved.noticeAttempts, undefined);
  const replayed = [];
  const final = new CommandJobs(dir, entry => { replayed.push(entry.id); });
  assert.equal(final.operate({action: 'list'}).jobs.length, 1);
  await sleep(20);
  await final.close();
  assert.deepEqual(replayed, []);
});

test('old terminal receipts remain readable and are not replayed; interrupted intent wakes exactly this consumer', async t => {
  const dir = tempDirectory(t);
  const legacy = {id: randomUUID(), command: 'node', state: 'completed', startedAt: 1, endedAt: 2, result: {code: 0}};
  const orphan = {id: randomUUID(), command: 'node', state: 'running', startedAt: 1};
  for (const entry of [legacy, orphan]) writeFileSync(join(dir, entry.id + '.json'), JSON.stringify(entry));
  const seen = [];
  const jobs = new CommandJobs(dir, (entry, options) => { seen.push([entry.id, entry.state, options.retry]); });
  assert.deepEqual(jobs.operate({action: 'read', id: legacy.id}).result, legacy.result);
  for (const {id} of [legacy, orphan]) {
    const read = jobs.operate({action: 'read', id, sinceOutputBytes: 0});
    assert.equal(read.outputBytes, undefined);
    assert.equal(read.newOutputBytes, undefined);
  }
  await until(() => seen.length);
  await jobs.close();
  assert.deepEqual(seen, [[orphan.id, 'unknown-after-restart', false]]);
});

test('independent sessions cannot rewrite a live owner; process exit releases the lease', async t => {
  const dir = tempDirectory(t);
  const jobs = new CommandJobs(dir);
  const {promise: work, resolve: finish} = Promise.withResolvers();
  const receipt = JSON.parse(await jobs.run('node', 0, undefined, () => work));
  const moduleUrl = new URL('../src/runtime/command-jobs.mjs', import.meta.url).href;
  const probe = `import {CommandJobs} from ${JSON.stringify(moduleUrl)};try { new CommandJobs(process.argv[1]); } catch(e){console.error(e.message);process.exit(20);}`;
  const locked = spawnSync(process.execPath, ['--input-type=module', '-e', probe, dir], {encoding: 'utf8'});
  assert.equal(locked.status, 20);
  assert.match(locked.stderr, /WORKSPACE_JOB_DIRECTORY_IN_USE/);
  assert.equal(jobs.operate({action: 'read', id: receipt.id}).state, 'running');
  finish(JSON.stringify({code: 0}));
  await jobs.close();
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', probe, dir]).status, 0);
  const free = new CommandJobs(dir);
  await Promise.all([free.close(), free.close()]);
});

test('inline execution cleans provisional receipts and observes old max wait contract', async t => {
  const jobs = new CommandJobs(tempDirectory(t));
  assert.equal(await jobs.run('node', 1000, undefined, async () => '{"code":0}'), '{"code":0}');
  await assert.rejects(jobs.run('node', 1000, undefined, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(jobs.operate({action: 'list'}), {jobs: []});
  await assert.rejects(jobs.run('node', -1, undefined, () => assert.fail()), /INVALID_WAIT_MS/);
  await jobs.close();
  await assert.rejects(jobs.run('node', 0, undefined, () => assert.fail()), /WORKSPACE_CLOSED/);
});

test('reads compare a caller-provided output counter and preserve it at completion', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-jobs-'));
  const notified = [];
  const jobs = new CommandJobs(directory, job => notified.push(job.id));
  const {promise: work, resolve: finish} = Promise.withResolvers();
  let restored;
  t.after(async () => {
    finish('{"code":0}');
    await jobs.close();
    await restored?.close();
    rmSync(directory, {recursive: true, force: true});
  });
  let emit;
  const started = JSON.parse(await jobs.run('test', 0, undefined, (_signal, observe) => {
    emit = observe;
    return work;
  }));
  const id = started.id;
  const read = sinceOutputBytes => jobs.operate({action: 'read', id, sinceOutputBytes});
  assert.equal(started.outputBytes, 0);
  assert.equal(started.notifyOnCompletion, true);
  assert.match(started.hint, /workspace\.job/);
  assert.equal(read().newOutputBytes, undefined);
  const saved = readFileSync(join(directory, id + '.json'), 'utf8');
  emit(9);
  assert.equal(read(0).newOutputBytes, 9);
  assert.equal(read(9).newOutputBytes, 0);
  emit(4);
  assert.equal(read(9).newOutputBytes, 4);
  assert.equal(read(0).newOutputBytes, 13); // Another caller's earlier observation.
  assert.equal(readFileSync(join(directory, id + '.json'), 'utf8'), saved);
  assert.throws(() => read(-1), /sinceOutputBytes/);
  assert.throws(() => read(14), /sinceOutputBytes/);
  finish('{"code":0,"output":"done"}');
  await until(() => notified.includes(id));
  assert.equal(read(9).result.output, 'done');
  assert.equal(read(9).newOutputBytes, 4);
  await jobs.close();
  restored = new CommandJobs(directory);
  assert.equal(restored.operate({action: 'read', id, sinceOutputBytes: 13}).newOutputBytes, 0);
});

test('native command progress counts both output streams beyond the retained output limit', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-jobs-'));
  // On Linux with systemd-run, force preflight failure so the real command
  // runs via fallback. The discarded wrapper's stderr must not inflate 66007.
  const processEnv = {...process.env, TINA_WORKSPACE_ISOLATE_SCOPE: '1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(directory, 'absent-bus')};
  const workspace = await openDshWorkspace({root: directory, jobsDir: join(directory, 'jobs'), processEnv});
  const use = async (name, args) => JSON.parse(await workspace.tools.find(tool => tool.name === name).handler(args));
  const marker = join(directory, 'release');
  t.after(async () => {
    writeFileSync(marker, '');
    await workspace.dispose();
    rmSync(directory, {recursive: true, force: true});
  });
  const script = `process.stdout.write('你'.repeat(22000));
    process.stderr.write('x'.repeat(7));
    const fs=require('node:fs');
    const timer=setInterval(()=>{if(fs.existsSync(process.argv[1])) clearInterval(timer)},20);`;
  const started = await use('workspace_run', {command: process.execPath, args: ['-e', script, marker], waitMs: 0, timeoutMs: 10000});
  assert.equal(started.notifyOnCompletion, false);
  assert.doesNotMatch(started.hint, /will wake|will notify|await.*event/i);
  const args = {action: 'read', id: started.id, sinceOutputBytes: 0};
  const read = () => workspace.jobs.operate(args);
  await until(() => read().outputBytes === 66007);
  assert.equal(read().state, 'running');
  assert.equal(read().newOutputBytes, 66007);
  writeFileSync(marker, '');
  await until(() => read().state === 'completed');
  const completed = await use('workspace_job', args);
  assert.equal(completed.result.truncated, true);
  assert.equal(completed.outputBytes, 66007);
});
