import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { queuePublicInput } from '../src/public-input.js';

const CLI_MODULE = new URL('../src/cli.js', import.meta.url).href;
const WORKER_MODULE = new URL('../src/worker.js', import.meta.url).href;

const PARTICIPANT = `
import { rm, writeFile } from 'node:fs/promises';

const spec = JSON.parse(process.argv[2]);
const { runCli } = await import(${JSON.stringify(CLI_MODULE)});
const { createWorker } = await import(${JSON.stringify(WORKER_MODULE)});

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const report = (event, detail = {}) => process.stdout.write(JSON.stringify({ event, ...detail }) + '\\n');

const config = {
  activation_approved_at: '2026-08-21T00:00:00.000Z',
  vault_path: spec.vaultRoot,
  paths: { inbox: 'inbox', notes: 'notes', review: 'review', bases: 'bases' },
  scan_interval_minutes: 60,
  stability_seconds: 0,
  backup_retention_days: 7,
  log_retention_days: 7,
};

const deps = {
  loadRuntime: async () => config,
  stateRoot: () => spec.stateRoot,
  prune: async () => {
    report('prune:begin');
    if (spec.case === 'prune') await sleep(spec.holdMs);
    report('prune:end');
  },
  writeWorkerParticipant: async () => {
    report('participant:write:begin');
    if (spec.case === 'participant') await sleep(spec.holdMs);
    await writeFile(spec.participantFile, 'participant');
    report('participant:write:end');
  },
  clearWorkerParticipant: async () => {
    report('participant:clear');
    await rm(spec.participantFile, { force: true });
  },
  log: async () => {},
  process: async ({ relativePath }) => {
    report('process:begin', { relativePath });
    if (spec.processHoldMs) await sleep(spec.processHoldMs);
    report('process:end', { relativePath });
    return { status: 'processed' };
  },
  createWorker: (options) => {
    report('worker:create');
    if (spec.case === 'failure') {
      return {
        start: async () => { report('worker:start'); throw new Error('boom'); },
        close: () => { report('worker:close:now'); },
        closeAndWait: async () => { report('worker:close:end'); },
      };
    }
    const worker = createWorker(options);
    return {
      start: async () => {
        report('worker:start:begin');
        if (spec.case === 'start') await sleep(spec.holdMs);
        await worker.start();
        report('worker:start:end');
      },
      close: () => {
        report('worker:close:now');
        worker.close();
      },
      closeAndWait: async () => {
        report('worker:close:begin');
        await worker.closeAndWait();
        report('worker:close:end');
      },
    };
  },
};

let code = 0;
try {
  code = await runCli(['worker'], {
    deps,
    write: () => {},
    writeError: (message) => { report('error', { message: String(message) }); },
  });
} catch (error) {
  report('thrown', { message: String(error?.message ?? error) });
  code = 1;
}
report('listeners', { sigterm: process.listenerCount('SIGTERM'), sigint: process.listenerCount('SIGINT') });
report('exit', { code });
process.exitCode = code;
`;

async function workspace() {
  const base = await mkdtemp(path.join(tmpdir(), 'obsidian-worker-lifecycle-'));
  const vaultRoot = path.join(base, 'vault');
  const stateRoot = path.join(base, 'state');
  for (const directory of ['inbox', 'notes', 'review']) {
    await mkdir(path.join(vaultRoot, directory), { recursive: true });
  }
  await mkdir(stateRoot, { recursive: true });
  const scriptPath = path.join(base, 'lifecycle.mjs');
  await writeFile(scriptPath, PARTICIPANT);
  return {
    base,
    vaultRoot,
    stateRoot,
    scriptPath,
    participantFile: path.join(stateRoot, 'worker.json'),
  };
}

async function queueFixture(vaultRoot, stateRoot, name, text) {
  const config = { vault_path: vaultRoot, paths: { inbox: 'inbox', notes: 'notes', review: 'review' }, local_only_folders: [] };
  await queuePublicInput({ config, stateRoot, relativePath: `inbox/${name}`, source: 'https://github.com/obsidianmd/obsidian-api', text });
}

function startLifecycle(scriptPath, spec) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [scriptPath, JSON.stringify(spec)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const safety = setTimeout(() => child.kill('SIGKILL'), 15_000);
  safety.unref();
  const events = [];
  const waiters = new Set();
  let buffer = '';
  let stderr = '';
  const record = (event) => {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (events.some(waiter.predicate)) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) record(JSON.parse(line));
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => { clearTimeout(safety); resolve({ code, signal, events, stderr }); });
  });
  const waitFor = (predicate, label, timeoutMs = 10_000) => {
    if (events.some(predicate)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`timed out waiting for ${label}: ${JSON.stringify(events)}`));
      }, timeoutMs);
      const waiter = {
        predicate,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      waiters.add(waiter);
    });
  };
  const waitForEvent = (name) => waitFor((event) => event.event === name, name);
  return { child, done, waitFor, waitForEvent, events };
}

async function settle(handle, timeoutMs = 15_000) {
  const guard = setTimeout(() => handle.child.kill('SIGKILL'), timeoutMs);
  const outcome = await handle.done;
  clearTimeout(guard);
  return outcome;
}

const names = (events) => events.map((event) => event.event);
const indexOf = (events, name) => names(events).indexOf(name);
const assertNoFile = async (filePath) => {
  await assert.rejects(access(filePath), { code: 'ENOENT' });
};

test('a stop during the startup prune finishes the prune and never stamps or starts the worker', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  const handle = startLifecycle(scriptPath, {
    case: 'prune',
    holdMs: 300,
    vaultRoot,
    stateRoot,
    participantFile,
  });
  await handle.waitForEvent('prune:begin');
  handle.child.kill('SIGTERM');

  const outcome = await settle(handle);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(names(outcome.events).includes('prune:end'), 'the in-flight prune completed');
  assert.ok(indexOf(outcome.events, 'prune:end') > indexOf(outcome.events, 'prune:begin'));
  const startupEvents = ['worker:create', 'worker:start:begin', 'participant:write:begin', 'process:begin'];
  assert.deepEqual(names(outcome.events).filter((name) => startupEvents.includes(name)), []);
  await assertNoFile(participantFile);
  assert.deepEqual(outcome.events.find((event) => event.event === 'listeners'), { event: 'listeners', sigterm: 0, sigint: 0 });
});

test('a stop while the participant stamp is in flight skips worker creation and clears the stamp', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  const handle = startLifecycle(scriptPath, {
    case: 'participant',
    holdMs: 300,
    vaultRoot,
    stateRoot,
    participantFile,
  });
  await handle.waitForEvent('participant:write:begin');
  handle.child.kill('SIGTERM');

  const outcome = await settle(handle);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(indexOf(outcome.events, 'participant:write:end') >= 0, 'the in-flight stamp completed before cleanup');
  assert.ok(indexOf(outcome.events, 'participant:clear') > indexOf(outcome.events, 'participant:write:end'));
  assert.deepEqual(names(outcome.events).filter((name) => name.startsWith('worker:')), []);
  assert.deepEqual(names(outcome.events).filter((name) => name === 'process:begin'), []);
  await assertNoFile(participantFile);
});

test('a stop during worker start closes before any queued note is processed', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(path.join(vaultRoot, 'inbox', 'one.md'), '# one');
  await queueFixture(vaultRoot, stateRoot, 'one.md', '# one');
  const handle = startLifecycle(scriptPath, {
    case: 'start',
    holdMs: 300,
    vaultRoot,
    stateRoot,
    participantFile,
  });
  await handle.waitForEvent('worker:start:begin');
  handle.child.kill('SIGTERM');

  const outcome = await settle(handle);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.ok(indexOf(outcome.events, 'worker:start:end') >= 0, 'start completed before the final close');
  assert.ok(indexOf(outcome.events, 'worker:close:begin') > indexOf(outcome.events, 'worker:start:end'));
  assert.ok(indexOf(outcome.events, 'worker:close:end') > indexOf(outcome.events, 'worker:close:begin'));
  assert.ok(indexOf(outcome.events, 'participant:clear') > indexOf(outcome.events, 'worker:close:end'));
  assert.deepEqual(outcome.events.filter((event) => event.event === 'process:begin'), []);
  await assertNoFile(participantFile);
});

test('a stop during an active note drains it, drops the queued note, and clears participation last', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(path.join(vaultRoot, 'inbox', 'one.md'), '# one');
  await writeFile(path.join(vaultRoot, 'inbox', 'two.md'), '# two');
  await queueFixture(vaultRoot, stateRoot, 'one.md', '# one');
  await queueFixture(vaultRoot, stateRoot, 'two.md', '# two');
  const handle = startLifecycle(scriptPath, {
    case: 'drain',
    processHoldMs: 300,
    vaultRoot,
    stateRoot,
    participantFile,
  });
  await handle.waitForEvent('process:begin');
  handle.child.kill('SIGTERM');

  const outcome = await settle(handle);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.equal(outcome.events.filter((event) => event.event === 'process:begin').length, 1);
  assert.equal(outcome.events.filter((event) => event.event === 'process:end').length, 1);
  assert.ok(indexOf(outcome.events, 'process:end') < indexOf(outcome.events, 'worker:close:end'));
  assert.ok(indexOf(outcome.events, 'participant:clear') > indexOf(outcome.events, 'worker:close:end'));
  await assertNoFile(participantFile);
});

test('repeated signals during shutdown close the worker once', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(path.join(vaultRoot, 'inbox', 'one.md'), '# one');
  await queueFixture(vaultRoot, stateRoot, 'one.md', '# one');
  const handle = startLifecycle(scriptPath, {
    case: 'double',
    processHoldMs: 300,
    vaultRoot,
    stateRoot,
    participantFile,
  });
  await handle.waitForEvent('process:begin');
  handle.child.kill('SIGTERM');
  await handle.waitForEvent('worker:close:begin');
  handle.child.kill('SIGTERM');
  handle.child.kill('SIGINT');

  const outcome = await settle(handle);
  assert.equal(outcome.code, 0, outcome.stderr);
  assert.equal(outcome.events.filter((event) => event.event === 'worker:close:now').length, 1);
  assert.equal(outcome.events.filter((event) => event.event === 'worker:close:begin').length, 1);
  assert.equal(outcome.events.filter((event) => event.event === 'worker:close:end').length, 1);
  assert.equal(outcome.events.filter((event) => event.event === 'participant:clear').length, 1);
  await assertNoFile(participantFile);
});

test('a failed startup clears participation, removes signal handlers, and exits nonzero', async (t) => {
  const { base, vaultRoot, stateRoot, scriptPath, participantFile } = await workspace();
  t.after(() => rm(base, { recursive: true, force: true }));
  const handle = startLifecycle(scriptPath, {
    case: 'failure',
    vaultRoot,
    stateRoot,
    participantFile,
  });

  const outcome = await settle(handle);
  assert.equal(outcome.code, 1);
  assert.ok(outcome.events.some((event) => event.event === 'error' && event.message === 'boom'));
  assert.ok(indexOf(outcome.events, 'worker:close:end') > indexOf(outcome.events, 'worker:start'));
  assert.ok(indexOf(outcome.events, 'participant:clear') > indexOf(outcome.events, 'worker:close:end'));
  assert.deepEqual(outcome.events.find((event) => event.event === 'listeners'), { event: 'listeners', sigterm: 0, sigint: 0 });
  await assertNoFile(participantFile);
});
