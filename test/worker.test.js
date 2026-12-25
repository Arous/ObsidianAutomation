import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

import * as workerModule from '../src/worker.js';
import { queuePublicInput } from '../src/public-input.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['00 수집함', '10 노트', '90 검토']) {
    await mkdir(path.join(root, directory));
  }
  return {
    root,
    config: {
      vault_path: root,
      paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토' },
      scan_interval_minutes: 15,
      stability_seconds: 2,
      max_note_bytes: 100,
    },
  };
}

function markdown(data, body = '# 본문\n') {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body}`;
}

test('scan selects producer-queued inputs but not protected, legacy or review notes', async (t) => {
  const { root, config } = await fixture(t);
  const stateRoot = path.join(root, 'state');
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const text = markdown({ source });
  await writeFile(path.join(root, '00 수집함/new.md'), text);
  await writeFile(path.join(root, '00 수집함/private.md'), markdown({ source, classification_locked: true }));
  await writeFile(path.join(root, '10 노트/managed.md'), markdown({ classification_version: 1 }));
  await writeFile(path.join(root, '90 검토/approved.md'), markdown({ classification_status: 'approved' }));
  const queued = await queuePublicInput({ config, stateRoot, relativePath: '00 수집함/new.md', source, text });
  assert.equal(queued?.version, 3);
  assert.equal(await queuePublicInput({ config, stateRoot, relativePath: '00 수집함/private.md', source, text: markdown({ source, classification_locked: true }) }), null);
  assert.deepEqual(await workerModule.scanPaths(config, { stateRoot }), ['00 수집함/new.md']);
});

test('a later scan recovers a note whose watch event was missed', async (t) => {
  const { root, config } = await fixture(t);
  const stateRoot = path.join(root, 'state');
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const processed = [];
  const worker = workerModule.createWorker({
    config,
    stateRoot,
    process: async (relativePath) => { processed.push(relativePath); return { status: 'classified' }; },
    watchFactory: () => ({ close() {} }),
    stabilityMs: 0,
  });
  await worker.start();
  await worker.idle();
  const text = markdown({ source });
  await writeFile(path.join(root, '00 수집함/missed.md'), text);
  await queuePublicInput({ config, stateRoot, relativePath: '00 수집함/missed.md', source, text });
  await worker.scan();
  await worker.idle();
  worker.close();
  assert.deepEqual(processed, ['00 수집함/missed.md']);
});

test('the worker processes files sequentially and reschedules stale AI work', async (t) => {
  const { config } = await fixture(t);
  let active = 0;
  let maxActive = 0;
  const attempts = new Map();
  const worker = workerModule.createWorker({
    config,
    process: async (relativePath) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const count = (attempts.get(relativePath) ?? 0) + 1;
      attempts.set(relativePath, count);
      return { status: relativePath.endsWith('a.md') && count === 1 ? 'rescheduled' : 'classified' };
    },
    watchFactory: () => ({ close() {} }),
    stability: async () => {},
    stabilityMs: 0,
  });
  worker.enqueue('00 수집함/a.md');
  worker.enqueue('00 수집함/b.md');
  await worker.idle();
  worker.close();
  assert.equal(maxActive, 1);
  assert.equal(attempts.get('00 수집함/a.md'), 2);
  assert.equal(attempts.get('00 수집함/b.md'), 1);
});

test('stability waits another full interval when size or mtime changes', async () => {
  const stats = [
    { size: 1, mtimeMs: 1 },
    { size: 2, mtimeMs: 2 },
    { size: 2, mtimeMs: 2 },
  ];
  let waits = 0;
  await workerModule.waitForStable('/note.md', {
    intervalMs: 2_000,
    statFile: async () => stats.shift() ?? { size: 2, mtimeMs: 2 },
    delay: async (milliseconds) => { waits += 1; assert.equal(milliseconds, 2_000); },
  });
  assert.equal(waits, 2);
});

test('watcher errors are reported without crashing the worker', async (t) => {
  const { config } = await fixture(t);
  const watchers = [];
  const errors = [];
  const worker = workerModule.createWorker({
    config,
    process: async () => ({ status: 'classified' }),
    watchFactory: () => {
      const watcher = new EventEmitter();
      watcher.close = () => {};
      watchers.push(watcher);
      return watcher;
    },
    stabilityMs: 0,
    onError: (error) => errors.push(error.code),
  });
  await worker.start();
  const watchError = new Error('watch failed');
  watchError.code = 'ENOSPC';
  watchers[0].emit('error', watchError);
  worker.close();
  assert.deepEqual(errors, ['ENOSPC']);
});
