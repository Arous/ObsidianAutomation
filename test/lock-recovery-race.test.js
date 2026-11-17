import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  releaseAbandonedLock,
  vaultGuardPath,
  vaultLockPath,
  withVaultLock,
} from '../src/vault-lock.js';

async function workspace() {
  const base = await mkdtemp(path.join(tmpdir(), 'obsidian-lock-recovery-'));
  const vaultRoot = path.join(base, 'vault');
  await mkdir(path.join(vaultRoot, '00 수집함'), { recursive: true });
  await mkdir(path.join(vaultRoot, '10 노트'), { recursive: true });
  const lockRoot = path.join(base, 'locks');
  const lockPath = await vaultLockPath(vaultRoot, { lockRoot });
  return {
    base,
    vaultRoot,
    lockRoot,
    lockPath,
    guardPath: await vaultGuardPath(vaultRoot, { lockRoot }),
    ownerFile: path.join(lockPath, 'owner.json'),
  };
}

async function holdLock(space) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const holder = withVaultLock(space.vaultRoot, {
    lockRoot: space.lockRoot,
    purpose: 'recovery-test',
  }, async () => {
    started();
    await held;
  });
  await ready;
  const owner = JSON.parse(await readFile(space.ownerFile, 'utf8'));
  return {
    owner,
    async finish() {
      release();
      await holder;
    },
  };
}

test('a guard left by a crashed writer blocks acquisition and recovery instead of being stolen', async () => {
  const space = await workspace();
  const holder = await holdLock(space);
  await mkdir(space.guardPath, { mode: 0o700 });
  try {
    await assert.rejects(releaseAbandonedLock({
      vaultRoot: space.vaultRoot,
      lockRoot: space.lockRoot,
      ownerToken: holder.owner.token,
      timeout: 150,
    }), { code: 'lock_guard_busy' });
    await assert.rejects(withVaultLock(
      space.vaultRoot,
      { lockRoot: space.lockRoot, timeout: 150 },
      async () => { throw new Error('a guarded lock must not be entered'); },
    ), { code: 'lock_guard_busy' });
    const intact = JSON.parse(await readFile(space.ownerFile, 'utf8'));
    assert.equal(intact.token, holder.owner.token);
  } finally {
    await rm(space.guardPath, { recursive: true, force: true });
  }
  await holder.finish();
  await assert.rejects(access(space.lockPath), { code: 'ENOENT' });
  await assert.rejects(access(space.guardPath), { code: 'ENOENT' });
});

test('a recovery with an already released token refuses the fresh owner', async () => {
  const space = await workspace();
  const first = await holdLock(space);
  assert.equal(await releaseAbandonedLock({
    vaultRoot: space.vaultRoot,
    lockRoot: space.lockRoot,
    ownerToken: first.owner.token,
  }), true);
  await first.finish();

  const second = await holdLock(space);
  await assert.rejects(releaseAbandonedLock({
    vaultRoot: space.vaultRoot,
    lockRoot: space.lockRoot,
    ownerToken: first.owner.token,
    timeout: 150,
  }), { code: 'lock_owner_mismatch' });
  const intact = JSON.parse(await readFile(space.ownerFile, 'utf8'));
  assert.equal(intact.token, second.owner.token);
  await second.finish();

  await assert.rejects(access(space.lockPath), { code: 'ENOENT' });
  await assert.rejects(access(space.guardPath), { code: 'ENOENT' });
});

test('stale recoveries never unlink the lock a fresh writer owns', async () => {
  const space = await workspace();
  const holder = await holdLock(space);
  const staleToken = holder.owner.token;

  const unexpected = [];
  let sampling = true;
  const recoveries = Array.from({ length: 12 }, () => releaseAbandonedLock({
    vaultRoot: space.vaultRoot,
    lockRoot: space.lockRoot,
    ownerToken: staleToken,
    timeout: 200,
  }).then(() => 'released', (error) => error.code));

  const sampler = (async () => {
    while (sampling) {
      try {
        await withVaultLock(space.vaultRoot, { lockRoot: space.lockRoot, timeout: 0 }, async () => {
          const before = JSON.parse(await readFile(space.ownerFile, 'utf8')).token;
          await new Promise((resolve) => setTimeout(resolve, 2));
          const after = JSON.parse(await readFile(space.ownerFile, 'utf8')).token;
          assert.equal(after, before, 'the lock owner changed inside a critical section');
        });
      } catch (error) {
        if (error.code !== 'lock_busy' && error.code !== 'lock_guard_busy') unexpected.push(error);
      }
    }
  })();

  await new Promise((resolve) => setTimeout(resolve, 200));
  await holder.finish();
  const outcomes = await Promise.all(recoveries);
  await new Promise((resolve) => setTimeout(resolve, 50));
  sampling = false;
  await sampler;

  assert.deepEqual(unexpected, []);
  assert.ok(
    outcomes.filter((outcome) => outcome === 'released').length <= 1,
    `more than one recovery released the lock: ${outcomes.join(', ')}`,
  );
  const rejected = outcomes.filter((outcome) => outcome !== 'released');
  assert.ok(
    rejected.every((code) => code === 'lock_owner_mismatch' || code === 'lock_guard_busy'),
    `unexpected recovery failures: ${rejected.join(', ')}`,
  );

  await assert.rejects(access(space.lockPath), { code: 'ENOENT' });
  await assert.rejects(access(space.guardPath), { code: 'ENOENT' });
  let entered = false;
  await withVaultLock(space.vaultRoot, { lockRoot: space.lockRoot }, async () => { entered = true; });
  assert.equal(entered, true);
});
