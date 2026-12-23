import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTasksFileSystem } from './tasks-fs.mjs';
import { SqliteLocalAgentStore } from '@cursor/sdk/sqlite';

async function collect(iterable) {
  const rows = [];
  for await (const row of iterable) rows.push(row);
  return rows;
}

test('task filesystem writes markdown in the tasks directory and refuses everything else', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-fs-'));
  const tasksDir = path.join(tmp, 'Tasks');
  const dailyDir = path.join(tmp, 'Daily');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(dailyDir, { recursive: true });
  const dailyFile = path.join(dailyDir, '2026-12-18.md');
  fs.writeFileSync(dailyFile, 'keep this digest\n');
  fs.writeFileSync(path.join(tasksDir, 'notes.txt'), 'not a task\n');

  const tree = createTasksFileSystem(tasksDir);
  await tree.write('/alpha.md', '---\ntitle: Alpha\n---\n\nHello board\n');

  assert.equal(fs.readFileSync(path.join(tasksDir, 'alpha.md'), 'utf8').includes('Hello board'), true);
  assert.equal(await tree.read('/alpha.md'), fs.readFileSync(path.join(tasksDir, 'alpha.md'), 'utf8'));
  assert.deepEqual(await tree.stat('/'), { kind: 'directory' });
  assert.deepEqual(await tree.stat('/alpha.md'), { kind: 'file' });
  assert.deepEqual(await tree.stat('/missing.md'), { kind: 'missing' });

  const listed = await collect(tree.list('/'));
  assert.deepEqual(listed.map((row) => row.path), ['/alpha.md']);

  const matches = await collect(tree.glob('*.md', '/'));
  assert.deepEqual(matches.map((row) => row.path), ['/alpha.md']);

  const hits = await collect(tree.grep({ pattern: 'Hello', path: '/' }));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, '/alpha.md');
  assert.equal(hits[0].line, 'Hello board');

  await assert.rejects(() => tree.write('/notes.txt', 'nope'), /only task markdown files/);
  await assert.rejects(() => tree.write('/nested/alpha.md', 'nope'), /only task markdown files/);
  await assert.rejects(() => tree.write('/../Daily/2026-12-18.md', 'changed'), /only task markdown files/);
  await assert.rejects(() => tree.read('/../Daily/2026-12-18.md'), /not found:/);
  await assert.rejects(() => tree.read('/Daily/2026-12-18.md'), /not found:/);
  await assert.rejects(() => tree.delete('/alpha.md'), /delete is not supported/);

  assert.equal(fs.readFileSync(dailyFile, 'utf8'), 'keep this digest\n');
  assert.equal(fs.existsSync(path.join(dailyDir, 'changed.md')), false);
  assert.equal(fs.readFileSync(path.join(tasksDir, 'notes.txt'), 'utf8'), 'not a task\n');
  assert.equal(fs.existsSync(path.join(tasksDir, 'alpha.md')), true);
});

test('local agent store writes index.db in the agents directory', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-chat-store-'));
  const store = await SqliteLocalAgentStore.open({
    workspaceRef: stateDir,
    stateRoot: stateDir,
  });
  try {
    assert.equal(fs.existsSync(path.join(stateDir, 'index.db')), true);
  } finally {
    await store.dispose();
  }
});
