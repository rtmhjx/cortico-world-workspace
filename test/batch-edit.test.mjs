import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDshWorkspace } from '../src/runtime/index.mjs';

test('batch edits match one original version and publish only after every match is valid', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fs = await openDshWorkspace({ root, enableProcess: false });
  t.after(() => fs.dispose());
  const invoke = async (name, args) => JSON.parse(await fs.tools.find(tool => tool.name === name).handler(args));
  const path = '编码.txt';
  const file = join(root, path);
  const original = '\ufeffalpha\r\nbeta\r\ndup dup\r\n';
  await writeFile(file, original);
  const { version } = await invoke('workspace_read', { path });
  const change = (oldString, newString = '') => ({ oldString, newString });
  const edit = edits => invoke('workspace_edit', { path, version, edits });
  for (const [edits, message] of [
    [[change('alpha'), change('not there')], /NOT_FOUND/],
    [[change('alpha'), change('dup')], /AMBIGUOUS/],
    [[change('alpha'), change('pha')], /OVERLAP/],
  ]) {
    await assert.rejects(edit(edits), message);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  const commit = await edit([change('beta', '$&'), change('alpha', 'beta')]);
  assert.equal(commit.replacements, 2);
  assert.equal(await readFile(file, 'utf8'), '\ufeffbeta\r\n$&\r\ndup dup\r\n');
  await assert.rejects(edit([change('beta')]), /REVISION_CONFLICT/);
  const [a, b] = await Promise.allSettled(['first', 'second'].map(word =>
    invoke('workspace_edit', { path, version: commit.version, edits: [change('beta', word)] })));
  assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  const { version: current } = await invoke('workspace_read', { path });
  await invoke('workspace_edit', { path, version: current, oldString: '$&', newString: '旧接口' });
  assert.match(await readFile(file, 'utf8'), /旧接口/);
});
