import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyTransaction, listTransactions, restoreTransaction } from '../src/vault.js';
import { releaseAbandonedLock, vaultLockPath } from '../src/vault-lock.js';

const VAULT_MODULE = new URL('../src/vault.js', import.meta.url).href;

const PARTICIPANT = `
const spec = JSON.parse(process.argv[2]);
const vault = await import(${JSON.stringify(VAULT_MODULE)});
const { readFile, writeFile } = await import('node:fs/promises');

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');

async function waitFor(filePath) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    try {
      await readFile(filePath);
      return;
    } catch {
      await sleep(20);
    }
  }
  throw new Error('participant wait timed out');
}

const options = {
  vaultRoot: spec.vaultRoot,
  stateRoot: spec.stateRoot,
  lockRoot: spec.lockRoot,
  writes: new Map(spec.writes ?? []),
  expected: new Map(spec.expected ?? []),
};
if (spec.move) options.move = spec.move;
if (spec.noopMove) options.moveFile = async () => {};
if (spec.holdFile) {
  options.validate = async ({ writes }) => {
    if (!writes.has(spec.writes[0][0])) throw new Error('validate received different writes');
    await writeFile(spec.holdFile, String(process.pid));
    await waitFor(spec.goFile);
  };
}

try {
  const id = await vault.applyTransaction(options);
  report({ ok: true, id });
} catch (error) {
  report({ ok: false, code: error.code ?? null, rollback: error.rollback_error ?? null });
}
`;

async function workspace() {
  const base = await mkdtemp(path.join(tmpdir(), 'obsidian-coordination-'));
  const vaultRoot = path.join(base, 'vault');
  await mkdir(path.join(vaultRoot, '00 수집함'), { recursive: true });
  await mkdir(path.join(vaultRoot, '10 노트'), { recursive: true });
  const scriptPath = path.join(base, 'participant.mjs');
  await writeFile(scriptPath, PARTICIPANT);
  return {
    base,
    vaultRoot,
    lockRoot: path.join(base, 'locks'),
    scriptPath,
    parentState: path.join(base, 'parent-state'),
    childState: path.join(base, 'child-state'),
    goFile: path.join(base, 'go'),
    holdFile: path.join(base, 'holding'),
  };
}

function startParticipant(scriptPath, spec) {
  const child = spawn(process.execPath, [scriptPath, JSON.stringify(spec)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const safety = setTimeout(() => child.kill('SIGKILL'), 15_000);
  safety.unref();
  child.once('close', () => clearTimeout(safety));
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      const line = stdout.trim().split('\n').filter(Boolean).at(-1);
      let result = null;
      try {
        result = line ? JSON.parse(line) : null;
      } catch {
        result = null;
      }
      resolve({ code, signal, result, stdout, stderr });
    });
  });
  return { child, done, pid: child.pid, spec };
}

async function waitForFile(filePath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(filePath);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${filePath}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

async function settle(handle, timeoutMs = 15_000) {
  const guard = setTimeout(() => handle.child.kill('SIGKILL'), timeoutMs);
  const outcome = await handle.done;
  clearTimeout(guard);
  return outcome;
}

async function releaseParticipant(handle) {
  await writeFile(handle.spec.goFile, '').catch(() => {});
  return settle(handle);
}

test('a second process computes against the vault, not its own state root, and loses to the committed write', async () => {
  const { vaultRoot, lockRoot, scriptPath, parentState, childState, goFile, holdFile } = await workspace();
  const note = '10 노트/a.md';
  await writeFile(path.join(vaultRoot, note), 'base');

  const participant = startParticipant(scriptPath, {
    vaultRoot,
    lockRoot,
    stateRoot: childState,
    writes: [[note, 'from child']],
    expected: [[note, 'base']],
    holdFile,
    goFile,
  });
  await waitForFile(holdFile);

  setTimeout(() => { void writeFile(goFile, ''); }, 200);
  await assert.rejects(applyTransaction({
    vaultRoot,
    lockRoot,
    stateRoot: parentState,
    writes: new Map([[note, 'from parent']]),
    expected: new Map([[note, 'base']]),
    lockTimeout: 10_000,
  }), { code: 'stale_transaction' });

  const outcome = await settle(participant);
  assert.equal(outcome.result?.ok, true, outcome.stderr);
  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'from child');
  assert.equal((await listTransactions(childState))[0].status, 'committed');
  assert.equal((await listTransactions(parentState)).length, 0);
  await assert.rejects(access(await vaultLockPath(vaultRoot, { lockRoot })), { code: 'ENOENT' });
});

test('a killed lock owner blocks every participant until the lock is released explicitly', async () => {
  const { vaultRoot, lockRoot, scriptPath, parentState, childState, goFile, holdFile } = await workspace();
  const note = '10 노트/a.md';
  await writeFile(path.join(vaultRoot, note), 'base');

  const participant = startParticipant(scriptPath, {
    vaultRoot,
    lockRoot,
    stateRoot: childState,
    writes: [[note, 'from child']],
    expected: [[note, 'base']],
    holdFile,
    goFile,
  });
  await waitForFile(holdFile);
  participant.child.kill('SIGKILL');
  const crashed = await settle(participant);
  assert.equal(crashed.signal, 'SIGKILL');

  const transaction = () => applyTransaction({
    vaultRoot,
    lockRoot,
    stateRoot: parentState,
    writes: new Map([[note, 'recovered']]),
    expected: new Map([[note, 'base']]),
    lockTimeout: 0,
  });

  const busy = await transaction().then(() => null, (error) => error);
  assert.equal(busy?.code, 'lock_busy');
  assert.equal(busy.owner?.pid, participant.pid);
  assert.equal(typeof busy.owner_token, 'string');
  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'base');

  await assert.rejects(releaseAbandonedLock({ vaultRoot, lockRoot, ownerToken: 'not-the-owner' }), {
    code: 'lock_owner_mismatch',
  });
  assert.equal(await releaseAbandonedLock({ vaultRoot, lockRoot, ownerToken: busy.owner_token }), true);

  await transaction();
  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'recovered');
});

test('a rollback finishes under the same lock, so the waiter only ever sees the pre-transaction state', async () => {
  const { vaultRoot, lockRoot, scriptPath, parentState, childState, goFile, holdFile } = await workspace();
  const note = '10 노트/a.md';
  const source = '00 수집함/b.md';
  await writeFile(path.join(vaultRoot, note), 'one');
  await writeFile(path.join(vaultRoot, source), 'two');

  const participant = startParticipant(scriptPath, {
    vaultRoot,
    lockRoot,
    stateRoot: childState,
    writes: [[note, 'ONE']],
    expected: [[note, 'one']],
    move: { from: source, to: '10 노트/b.md' },
    noopMove: true,
    holdFile,
    goFile,
  });
  await waitForFile(holdFile);

  setTimeout(() => { void writeFile(goFile, ''); }, 200);
  await applyTransaction({
    vaultRoot,
    lockRoot,
    stateRoot: parentState,
    writes: new Map([[note, 'from parent']]),
    expected: new Map([[note, 'one']]),
    lockTimeout: 10_000,
  });

  const outcome = await settle(participant);
  assert.equal(outcome.result?.code, 'move_verification_failed', outcome.stderr);
  assert.equal((await listTransactions(childState))[0].status, 'restored');
  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'from parent');
  assert.equal(await readFile(path.join(vaultRoot, source), 'utf8'), 'two');
});

test('every alias of one vault resolves to one lock', async () => {
  const { base, vaultRoot, lockRoot, scriptPath, parentState, childState, goFile, holdFile } = await workspace();
  const note = '10 노트/a.md';
  await writeFile(path.join(vaultRoot, note), 'base');
  const alias = path.join(base, 'vault-alias');
  await symlink(vaultRoot, alias);

  const real = await vaultLockPath(vaultRoot, { lockRoot });
  assert.equal(await vaultLockPath(alias, { lockRoot }), real);
  assert.equal(await vaultLockPath(`${vaultRoot}/`, { lockRoot }), real);
  assert.equal(await vaultLockPath(path.join(vaultRoot, '10 노트', '..'), { lockRoot }), real);

  const participant = startParticipant(scriptPath, {
    vaultRoot,
    lockRoot,
    stateRoot: childState,
    writes: [[note, 'from child']],
    expected: [[note, 'base']],
    holdFile,
    goFile,
  });
  await waitForFile(holdFile);
  try {
    await assert.rejects(applyTransaction({
      vaultRoot: alias,
      lockRoot,
      stateRoot: parentState,
      writes: new Map([[note, 'from parent']]),
      expected: new Map([[note, 'base']]),
      lockTimeout: 0,
    }), (error) => error.code === 'lock_busy' && error.owner?.pid === participant.pid);
  } finally {
    const outcome = await releaseParticipant(participant);
    assert.equal(outcome.result?.ok, true, outcome.stderr);
  }
});

test('restore waits for the vault lock and then refuses to erase the newer participant write', async () => {
  const { vaultRoot, lockRoot, scriptPath, parentState, childState, goFile, holdFile } = await workspace();
  const note = '10 노트/a.md';
  await writeFile(path.join(vaultRoot, note), 'base');
  const transactionId = await applyTransaction({
    vaultRoot,
    lockRoot,
    stateRoot: parentState,
    writes: new Map([[note, 'automated']]),
    expected: new Map([[note, 'base']]),
  });

  const participant = startParticipant(scriptPath, {
    vaultRoot,
    lockRoot,
    stateRoot: childState,
    writes: [[note, 'from child']],
    expected: [[note, 'automated']],
    holdFile,
    goFile,
  });
  await waitForFile(holdFile);
  try {
    await assert.rejects(restoreTransaction({
      vaultRoot,
      lockRoot,
      stateRoot: parentState,
      transactionId,
      lockTimeout: 0,
    }), { code: 'lock_busy' });
  } finally {
    const outcome = await releaseParticipant(participant);
    assert.equal(outcome.result?.ok, true, outcome.stderr);
  }

  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'from child');
  await assert.rejects(restoreTransaction({
    vaultRoot, lockRoot, stateRoot: parentState, transactionId,
  }), { code: 'restore_conflict' });
  assert.equal(await readFile(path.join(vaultRoot, note), 'utf8'), 'from child');
});
