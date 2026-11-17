import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';

import { createWorker, waitForStable } from '../src/worker.js';

const abort = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const pendingStability = (records, index) => (_filePath, { signal }) => {
  records[index] = signal;
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(abort()), { once: true });
  });
};

test('shutdown waits for the active note and does not start queued work', async () => {
  let notifyStarted;
  let release;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const active = new Promise((resolve) => { release = resolve; });
  const processed = [];
  const worker = createWorker({
    config: { vault_path: '/unused', stability_seconds: 0 },
    stability: async () => {},
    process: async (relativePath) => {
      processed.push(relativePath);
      notifyStarted();
      await active;
      return { status: 'classified' };
    },
  });

  worker.enqueue('inbox/first.md');
  await started;
  worker.enqueue('inbox/second.md');
  let stopped = false;
  const shutdown = worker.closeAndWait().then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  release();
  await shutdown;
  assert.deepEqual(processed, ['inbox/first.md']);
});

test('shutdown cancels an unfinished stability check instead of waiting for it', async () => {
  const signals = [];
  const processed = [];
  const worker = createWorker({
    config: { vault_path: '/unused', stability_seconds: 0 },
    stability: pendingStability(signals, 0),
    process: async (relativePath) => {
      processed.push(relativePath);
    },
  });

  worker.enqueue('inbox/slow.md');
  await sleep(20);
  assert.equal(signals[0].aborted, false);

  const outcome = await Promise.race([
    worker.closeAndWait().then(() => 'stopped'),
    sleep(1_000).then(() => 'still-waiting'),
  ]);
  assert.equal(outcome, 'stopped');
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(processed, []);
});

test('shutdown aborts pending stability and still awaits the active mutation', async () => {
  let notifyStarted;
  let release;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const active = new Promise((resolve) => { release = resolve; });
  const signals = [];
  const processed = [];
  const stalled = pendingStability(signals, 0);
  const worker = createWorker({
    config: { vault_path: '/unused', stability_seconds: 0 },
    stability: (filePath, options) => (
      filePath.endsWith('first.md') ? Promise.resolve() : stalled(filePath, options)
    ),
    process: async (relativePath) => {
      processed.push(relativePath);
      notifyStarted();
      await active;
      return { status: 'classified' };
    },
  });

  worker.enqueue('inbox/first.md');
  await started;
  worker.enqueue('inbox/slow.md');
  await sleep(20);

  let stopped = false;
  const shutdown = worker.closeAndWait().then(() => { stopped = true; });
  await sleep(20);
  assert.equal(stopped, false);
  assert.equal(signals[0].aborted, true);

  release();
  await shutdown;
  assert.deepEqual(processed, ['inbox/first.md']);
});

test('enqueue after close is ignored', async () => {
  const processed = [];
  const worker = createWorker({
    config: { vault_path: '/unused', stability_seconds: 0 },
    stability: async () => {},
    process: async (relativePath) => {
      processed.push(relativePath);
    },
  });

  worker.close();
  worker.enqueue('inbox/late.md');
  await worker.closeAndWait();
  await sleep(20);
  assert.deepEqual(processed, []);
});

test('waitForStable aborts its pending timer instead of polling forever', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-stability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'note.md');
  await writeFile(file, '본문\n');

  const controller = new AbortController();
  const pending = waitForStable(file, { intervalMs: 60_000, signal: controller.signal })
    .then(() => 'settled', (error) => error.name);
  await sleep(5);
  controller.abort();

  const outcome = await Promise.race([pending, sleep(1_000).then(() => 'still-waiting')]);
  assert.equal(outcome, 'AbortError');
});
