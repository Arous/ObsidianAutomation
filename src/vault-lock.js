import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';

const OWNER_FILE = 'owner.json';
const DEFAULT_TIMEOUT_MS = 60_000;
const QUEUE_LEDGER_TIMEOUT_MS = 15_000;
const RELEASE_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 100;

export function defaultLockRoot() {
  return path.join(userInfo().homedir, 'Library', 'Application Support', 'ObsidianAutomation', 'locks');
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function vaultLockPath(vaultRoot, { lockRoot } = {}) {
  const canonical = await realpath(path.resolve(vaultRoot));
  const key = createHash('sha256').update(canonical).digest('hex');
  return path.join(lockRoot ?? defaultLockRoot(), `vault-${key}.lock`);
}

export async function queueLedgerLockPath(stateRoot, vaultRoot) {
  const canonical = await realpath(path.resolve(vaultRoot));
  const key = createHash('sha256').update(canonical).digest('hex');
  return path.join(stateRoot, 'locks', `queue-ledger-${key}.lock`);
}

const guardPathFor = (lockPath) => `${lockPath}.guard`;

export async function vaultGuardPath(vaultRoot, { lockRoot } = {}) {
  return guardPathFor(await vaultLockPath(vaultRoot, { lockRoot }));
}

async function lockOwner(lockPath) {
  try {
    const owner = JSON.parse(await readFile(path.join(lockPath, OWNER_FILE), 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch {
    return null;
  }
}

function guardBusyError(lockPath, timeout) {
  const guardPath = guardPathFor(lockPath);
  const error = new Error(
    `vault lock guard is held: stop every participating writer, then remove ${guardPath}`,
  );
  error.code = 'lock_guard_busy';
  error.guard = guardPath;
  error.lock = lockPath;
  error.waited_ms = timeout;
  return error;
}

async function acquireGuard(lockPath, budget, timeout) {
  const guardPath = guardPathFor(lockPath);
  await mkdir(path.dirname(guardPath), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await mkdir(guardPath, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= budget.deadline) throw guardBusyError(lockPath, timeout);
      await sleep(POLL_INTERVAL_MS);
    }
  }
  const token = randomUUID();
  const stamp = {
    token,
    pid: process.pid,
    host: hostname(),
    acquired_at: new Date().toISOString(),
  };
  try {
    await writeFile(path.join(guardPath, OWNER_FILE), `${JSON.stringify(stamp)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    await rm(guardPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return token;
}

async function releaseGuard(lockPath, token) {
  const guardPath = guardPathFor(lockPath);
  const tombstone = `${guardPath}.${token}.released`;
  try {
    await rename(guardPath, tombstone);
  } catch (error) {
    if (error.code === 'ENOENT') throw codedError('lock_guard_lost');
    throw error;
  }
  let owner = null;
  try {
    owner = JSON.parse(await readFile(path.join(tombstone, OWNER_FILE), 'utf8'));
  } catch {
    owner = null;
  }
  if (owner?.token !== token) {
    await rename(tombstone, guardPath).catch(() => {});
    throw codedError('lock_guard_conflict');
  }
  await rm(tombstone, { recursive: true, force: true });
}

async function withGuard(lockPath, budget, timeout, work) {
  const token = await acquireGuard(lockPath, budget, timeout);
  let failure = null;
  let result;
  try {
    result = await work();
  } catch (error) {
    failure = error;
  }
  try {
    await releaseGuard(lockPath, token);
  } catch (error) {
    if (failure) failure.lock_guard_release_error = error.code ?? 'lock_guard_release_failed';
    else throw error;
  }
  if (failure) throw failure;
  return result;
}

async function createLock(lockPath, purpose) {
  try {
    await mkdir(lockPath, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  const owner = {
    token: randomUUID(),
    pid: process.pid,
    uid: process.getuid?.() ?? null,
    host: hostname(),
    purpose,
    acquired_at: new Date().toISOString(),
  };
  try {
    await writeFile(path.join(lockPath, OWNER_FILE), `${JSON.stringify(owner)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {});
    if (error.code === 'ENOENT' || error.code === 'EEXIST') return null;
    throw error;
  }
  return owner;
}

async function removeLock(lockPath) {
  try {
    await unlink(path.join(lockPath, OWNER_FILE));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await rmdir(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code === 'ENOTEMPTY') throw codedError('lock_not_empty');
    throw error;
  }
}

async function tryAcquire(lockPath, purpose, budget, timeout) {
  return withGuard(lockPath, budget, timeout, () => createLock(lockPath, purpose));
}

async function release(lockPath, token) {
  return withGuard(
    lockPath,
    { deadline: Date.now() + RELEASE_TIMEOUT_MS },
    RELEASE_TIMEOUT_MS,
    async () => {
      const owner = await lockOwner(lockPath);
      if (!owner || owner.token !== token) return false;
      await removeLock(lockPath);
      return true;
    },
  );
}

function busyError(lockPath, owner, timeout) {
  const holder = owner?.pid ? `pid ${owner.pid}` : 'an unknown owner';
  const error = new Error(`vault lock is busy: ${holder} holds ${lockPath}`);
  error.code = 'lock_busy';
  error.lock = lockPath;
  error.owner = owner;
  error.owner_token = owner?.token ?? null;
  error.waited_ms = timeout;
  return error;
}

async function withGuardedLock(
  lockPath,
  { timeout = DEFAULT_TIMEOUT_MS, purpose = null } = {},
  work,
) {
  const budget = { deadline: Date.now() + timeout };
  let owner = null;
  while (!owner) {
    owner = await tryAcquire(lockPath, purpose, budget, timeout);
    if (owner) break;
    if (Date.now() >= budget.deadline) throw busyError(lockPath, await lockOwner(lockPath), timeout);
    await sleep(POLL_INTERVAL_MS);
  }

  let failure = null;
  let result;
  try {
    result = await work();
  } catch (error) {
    failure = error;
  }
  try {
    await release(lockPath, owner.token);
  } catch (error) {
    if (failure) failure.lock_release_error = error.code ?? 'lock_release_failed';
    else throw error;
  }
  if (failure) throw failure;
  return result;
}

async function releaseAbandonedGuardedLock(
  lockPath,
  { ownerToken = null, timeout = DEFAULT_TIMEOUT_MS } = {},
) {
  return withGuard(lockPath, { deadline: Date.now() + timeout }, timeout, async () => {
    const owner = await lockOwner(lockPath);
    if ((owner?.token ?? null) !== ownerToken) throw codedError('lock_owner_mismatch');
    await removeLock(lockPath);
    return true;
  });
}

export async function withVaultLock(
  vaultRoot,
  { lockRoot, timeout = DEFAULT_TIMEOUT_MS, purpose = null } = {},
  work,
) {
  const lockPath = await vaultLockPath(vaultRoot, { lockRoot });
  return withGuardedLock(lockPath, { timeout, purpose }, work);
}

export async function releaseAbandonedLock({
  vaultRoot,
  lockRoot,
  ownerToken = null,
  timeout = DEFAULT_TIMEOUT_MS,
} = {}) {
  const lockPath = await vaultLockPath(vaultRoot, { lockRoot });
  return releaseAbandonedGuardedLock(lockPath, { ownerToken, timeout });
}

export async function withQueueLedgerLock(
  stateRoot,
  vaultRoot,
  { timeout = QUEUE_LEDGER_TIMEOUT_MS, purpose = null } = {},
  work,
) {
  const lockPath = await queueLedgerLockPath(stateRoot, vaultRoot);
  return withGuardedLock(lockPath, { timeout, purpose }, work);
}

export async function releaseAbandonedQueueLedgerLock({
  stateRoot,
  vaultRoot,
  ownerToken = null,
  timeout = QUEUE_LEDGER_TIMEOUT_MS,
} = {}) {
  const lockPath = await queueLedgerLockPath(stateRoot, vaultRoot);
  return releaseAbandonedGuardedLock(lockPath, { ownerToken, timeout });
}
