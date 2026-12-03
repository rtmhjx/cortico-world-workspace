import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDshWorkspace } from '../src/runtime/index.mjs';

test('paging errors identify the bad argument and preserve versioned reads and seeks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-paging-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = await openDshWorkspace({ root, enableProcess: false });
  t.after(() => runtime.dispose());
  const handler = runtime.tools.find(tool => tool.name === 'workspace_read').handler;
  const path = '分页.txt';
  const read = async args => JSON.parse(await handler({ path, ...args }));
  await writeFile(join(root, path), 'abc你defghijkl');

  const first = await read({ limit: 4 });
  assert.equal(first.text, 'abc');
  assert.equal(first.nextOffset, 3);
  await assert.rejects(read({ offset: 9 }), /WORKSPACE_READ_VERSION_REQUIRED.*version.*nextOffset.*offset 0/);
  await assert.rejects(read({ offset: -1 }), /offset must be a non-negative/);
  await assert.rejects(read({ offset: 1.5 }), /offset must be a non-negative/);
  await assert.rejects(read({ limit: 3 }), /limit must be an integer.*4.*262144/);
  await assert.rejects(read({ limit: 262145 }), /limit must be an integer.*4.*262144/);

  const next = await read({ offset: first.nextOffset, version: first.version, limit: 4 });
  assert.equal(next.text, '你d');
  const seek = await read({ offset: 9, version: first.version });
  assert.equal(seek.text, 'ghijkl');
  assert.equal(seek.complete, true);

  await writeFile(join(root, path), 'updated');
  await assert.rejects(read({ offset: 9, version: first.version }), /WORKSPACE_REVISION_CONFLICT.*offset 0.*version/);
  const fresh = await read({ offset: 0 });
  assert.equal(fresh.text, 'updated');
  assert.notEqual(fresh.version, first.version);
});
