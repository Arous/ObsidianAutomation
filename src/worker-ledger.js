import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  entryKeyFor,
  publicInputRecordPath,
  readPublicInput,
  vaultIdFor,
  writePublicInputUnlocked,
} from './public-input.js';
import { withQueueLedgerLock } from './vault-lock.js';

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const VALID_STATUSES = new Set(['retrying', 'quarantined', 'drift_orphan']);

const PERMANENT_SOURCE_ERRORS = new Set([
  'public_source_unverifiable',
  'public_source_too_large',
  'invalid_yaml',
  'note_too_large',
  'empty_body',
  'manual_or_existing_classification',
  'protected_note',
]);

const TRANSIENT_EXACT_ERRORS = new Set([
  'public_source_unavailable',
  'command_timeout',
]);

const BACKOFF_MS = {
  permanent_source: [60 * 60_000],
  transient: [
    15 * 60_000,
    60 * 60_000,
    4 * 60 * 60_000,
    12 * 60 * 60_000,
    24 * 60 * 60_000,
  ],
  unknown: [
    60 * 60_000,
    6 * 60 * 60_000,
  ],
};

function codedError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function classifyError(errorCode) {
  if (typeof errorCode !== 'string' || !errorCode) return 'unknown';
  if (PERMANENT_SOURCE_ERRORS.has(errorCode)) return 'permanent_source';
  if (TRANSIENT_EXACT_ERRORS.has(errorCode) || errorCode.startsWith('provider_')) return 'transient';
  return 'unknown';
}

export function ledgerDirectory(stateRoot) {
  return path.join(stateRoot, 'worker-ledger');
}

export function corruptArchiveDirectory(stateRoot) {
  return path.join(stateRoot, 'worker-ledger-corrupt');
}

export function ledgerEntryPath(stateRoot, entryKey) {
  return path.join(ledgerDirectory(stateRoot), `${entryKey}.json`);
}

export function corruptQuarantinePath(stateRoot, vaultId) {
  return path.join(ledgerDirectory(stateRoot), `${vaultId}.corrupt-quarantine.json`);
}

async function atomicWritePrivateJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, filePath);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateCorruptStore(raw, vaultId) {
  if (!isPlainObject(raw) || raw.version !== 1 || raw.vault_id !== vaultId || !isPlainObject(raw.entries)) {
    return false;
  }
  for (const [key, item] of Object.entries(raw.entries)) {
    if (!SHA256_HEX.test(key) || !isPlainObject(item)) return false;
    if (typeof item.path !== 'string' || !item.path) return false;
    if (typeof item.quarantined_at !== 'string' || !Number.isFinite(Date.parse(item.quarantined_at))) return false;
    if (item.corrupt_archive_path != null && typeof item.corrupt_archive_path !== 'string') return false;
    if (item.reason !== 'ledger_corrupt') return false;
  }
  return true;
}

export async function readCorruptQuarantineStore(stateRoot, vaultId) {
  const filePath = corruptQuarantinePath(stateRoot, vaultId);
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { exists: false, filePath, data: { version: 1, vault_id: vaultId, entries: {} } };
    }
    throw codedError('ledger_quarantine_store_corrupt');
  }
  if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0) {
    throw codedError('ledger_quarantine_store_corrupt');
  }
  let raw;
  try {
    raw = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    throw codedError('ledger_quarantine_store_corrupt');
  }
  if (!validateCorruptStore(raw, vaultId)) {
    throw codedError('ledger_quarantine_store_corrupt');
  }
  return { exists: true, filePath, data: raw };
}

export async function assertCorruptQuarantineStoreHealthy({ config, stateRoot }) {
  const vaultId = await vaultIdFor(config.vault_path);
  return readCorruptQuarantineStore(stateRoot, vaultId);
}

function validateLedgerEntry(raw, { vaultId, relativePath = null }) {
  if (!isPlainObject(raw)) return false;
  if (raw.version !== 1 || raw.vault_id !== vaultId) return false;
  if (typeof raw.path !== 'string' || !raw.path) return false;
  if (relativePath !== null && raw.path !== relativePath) return false;
  if (!VALID_STATUSES.has(raw.status)) return false;
  if (raw.sha256 !== null && !SHA256_HEX.test(raw.sha256 ?? '')) return false;
  if (raw.publish_id !== null && typeof raw.publish_id !== 'string') return false;
  if (raw.error_class !== null && typeof raw.error_class !== 'string') return false;
  if (raw.last_error !== null && raw.last_error !== undefined && typeof raw.last_error !== 'string') return false;
  if (raw.attempts !== null && (!Number.isInteger(raw.attempts) || raw.attempts < 0)) return false;
  if (raw.status === 'retrying') {
    if (typeof raw.next_eligible_at !== 'string' || !Number.isFinite(Date.parse(raw.next_eligible_at))) return false;
  } else if (raw.next_eligible_at !== null && raw.next_eligible_at !== undefined) {
    return false;
  }
  if (raw.status === 'quarantined') {
    if (typeof raw.quarantined_at !== 'string' || !Number.isFinite(Date.parse(raw.quarantined_at))) return false;
  } else if (raw.quarantined_at !== null && raw.quarantined_at !== undefined) {
    return false;
  }
  if (raw.updated_at != null && (typeof raw.updated_at !== 'string' || !Number.isFinite(Date.parse(raw.updated_at)))) {
    return false;
  }
  if (raw.drift !== null && raw.drift !== undefined && !isPlainObject(raw.drift)) return false;
  return true;
}

function corruptQuarantineEntryView(vaultId, relativePath, record) {
  return {
    version: 1,
    vault_id: vaultId,
    path: record.path ?? relativePath,
    sha256: null,
    publish_id: null,
    status: 'quarantined',
    error_class: 'ledger_corrupt',
    last_error: 'ledger_corrupt',
    attempts: null,
    next_eligible_at: null,
    updated_at: record.quarantined_at,
    quarantined_at: record.quarantined_at,
    drift: null,
    corrupt_archive_path: record.corrupt_archive_path ?? null,
  };
}

async function quarantineCorruptLedgerUnlocked({ stateRoot, vaultId, entryKey, relativePath, filePath, now }) {
  const store = await readCorruptQuarantineStore(stateRoot, vaultId);
  const existingRecord = store.data.entries[entryKey];
  if (existingRecord) {
    return corruptQuarantineEntryView(vaultId, relativePath, existingRecord);
  }

  // Re-inspect the ledger file under the queue-ledger lock to avoid quarantining
  // a valid replacement or cleaned-up entry that occurred before lock acquisition.
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    stats = null;
  }
  if (stats && stats.isFile() && !stats.isSymbolicLink() && (stats.mode & 0o077) === 0) {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8'));
      if (validateLedgerEntry(parsed, { vaultId, relativePath })) {
        return parsed;
      }
    } catch {
      // Still corrupt; proceed to persistent quarantine.
    }
  }

  const quarantinedAt = now().toISOString();
  const archiveDir = corruptArchiveDirectory(stateRoot);
  const archivePath = path.join(archiveDir, `${entryKey}-${randomUUID()}.corrupt`);

  // Step 1: persist the vault-level corrupt-quarantine entry FIRST before moving the corrupt file.
  const nextStore = {
    version: 1,
    vault_id: vaultId,
    entries: {
      ...store.data.entries,
      [entryKey]: {
        path: relativePath,
        quarantined_at: quarantinedAt,
        corrupt_archive_path: archivePath,
        reason: 'ledger_corrupt',
      },
    },
  };
  await atomicWritePrivateJson(store.filePath, nextStore);

  // Step 2: move the corrupt file into worker-ledger-corrupt/ with 0600 permissions.
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  try {
    const info = await lstat(filePath);
    await rename(filePath, archivePath);
    if (info.isFile() && !info.isSymbolicLink()) {
      await chmod(archivePath, 0o600).catch(() => {});
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Step 3: write the quarantined tombstone atomically in <entryKey>.json.
  const tombstone = {
    version: 1,
    vault_id: vaultId,
    path: relativePath,
    sha256: null,
    publish_id: null,
    status: 'quarantined',
    error_class: 'ledger_corrupt',
    last_error: 'ledger_corrupt',
    attempts: null,
    next_eligible_at: null,
    updated_at: quarantinedAt,
    quarantined_at: quarantinedAt,
    drift: null,
  };
  await atomicWritePrivateJson(filePath, tombstone);
  return { ...tombstone, corrupt_archive_path: archivePath };
}

export async function readLedgerEntry({
  config,
  stateRoot,
  relativePath,
  now = () => new Date(),
  lockHeld = false,
  readOnly = false,
}) {
  const vaultId = await vaultIdFor(config.vault_path);
  const entryKey = await entryKeyFor(config.vault_path, relativePath);

  // Always check the persistent vault corrupt-quarantine ledger first.
  const store = await readCorruptQuarantineStore(stateRoot, vaultId);
  if (store.data.entries[entryKey]) {
    return corruptQuarantineEntryView(vaultId, relativePath, store.data.entries[entryKey]);
  }

  const filePath = ledgerEntryPath(stateRoot, entryKey);
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (readOnly) {
      return {
        version: 1,
        vault_id: vaultId,
        path: relativePath,
        sha256: null,
        publish_id: null,
        status: 'quarantined',
        error_class: 'ledger_corrupt',
        last_error: 'ledger_corrupt',
        attempts: null,
        next_eligible_at: null,
        updated_at: null,
        quarantined_at: null,
        drift: null,
        unpersisted_corrupt: true,
      };
    }
    const run = () => quarantineCorruptLedgerUnlocked({ stateRoot, vaultId, entryKey, relativePath, filePath, now });
    return lockHeld ? run() : withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'quarantineCorruptLedger' }, run);
  }

  let corrupt = !stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0;
  let parsed = null;
  if (!corrupt) {
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8'));
      if (!validateLedgerEntry(parsed, { vaultId, relativePath })) corrupt = true;
    } catch {
      corrupt = true;
    }
  }

  if (!corrupt) return parsed;

  if (readOnly) {
    return {
      version: 1,
      vault_id: vaultId,
      path: relativePath,
      sha256: null,
      publish_id: null,
      status: 'quarantined',
      error_class: 'ledger_corrupt',
      last_error: 'ledger_corrupt',
      attempts: null,
      next_eligible_at: null,
      updated_at: null,
      quarantined_at: null,
      drift: null,
      unpersisted_corrupt: true,
    };
  }

  const run = () => quarantineCorruptLedgerUnlocked({ stateRoot, vaultId, entryKey, relativePath, filePath, now });
  return lockHeld ? run() : withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'quarantineCorruptLedger' }, run);
}

export async function isEligibleNow({
  config,
  stateRoot,
  relativePath,
  sha256,
  publishId = null,
  now = () => new Date(),
  readOnly = false,
}) {
  const entry = await readLedgerEntry({ config, stateRoot, relativePath, now, readOnly });
  if (!entry) return { eligible: true, retry_ready: false, prior_attempts: 0, entry: null };
  if (entry.error_class === 'ledger_corrupt') {
    return { eligible: false, reason: 'ledger_corrupt', retry_ready: false, prior_attempts: null, entry };
  }
  const sameAttempt = entry.sha256 === sha256
    && (publishId === null || entry.publish_id === null || entry.publish_id === publishId);
  if (entry.status === 'quarantined') {
    if (sameAttempt) {
      return { eligible: false, reason: 'quarantined', retry_ready: false, prior_attempts: entry.attempts, entry };
    }
    return { eligible: true, retry_ready: false, prior_attempts: 0, entry };
  }
  if (entry.status === 'retrying') {
    if (sameAttempt) {
      const nextMs = Date.parse(entry.next_eligible_at);
      if (Number.isFinite(nextMs) && now().getTime() < nextMs) {
        return { eligible: false, reason: 'retrying_backoff', retry_ready: false, prior_attempts: entry.attempts, entry };
      }
      return { eligible: true, retry_ready: true, prior_attempts: entry.attempts ?? 0, entry };
    }
    return { eligible: true, retry_ready: false, prior_attempts: 0, entry };
  }
  return { eligible: true, retry_ready: false, prior_attempts: 0, entry };
}

export async function recordFailureAttempt({
  config,
  stateRoot,
  relativePath,
  sha256,
  publishId = null,
  errorCode,
  now = () => new Date(),
}) {
  const vaultId = await vaultIdFor(config.vault_path);
  const entryKey = await entryKeyFor(config.vault_path, relativePath);
  const filePath = ledgerEntryPath(stateRoot, entryKey);

  return withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'recordFailureAttempt' }, async () => {
    await readCorruptQuarantineStore(stateRoot, vaultId);
    const current = await readPublicInput({ config, stateRoot, relativePath });
    if (
      !current
      || current.vault_id !== vaultId
      || current.path !== relativePath
      || current.sha256 !== sha256
      || (publishId !== null && current.publish_id !== publishId)
    ) {
      return {
        recorded: false,
        stale: true,
        reason: 'superseded_by_newer_publish_id',
        current_publish_id: current?.publish_id ?? null,
      };
    }

    const existing = await readLedgerEntry({ config, stateRoot, relativePath, now, lockHeld: true });
    if (existing?.error_class === 'ledger_corrupt') return existing;

    const errorClass = classifyError(errorCode);
    const schedule = BACKOFF_MS[errorClass] ?? BACKOFF_MS.unknown;
    const sameRevision = existing
      && existing.sha256 === sha256
      && (publishId === null || existing.publish_id === null || existing.publish_id === publishId)
      && (existing.status === 'retrying' || existing.status === 'quarantined');
    const attempts = (sameRevision ? (existing.attempts ?? 0) : 0) + 1;
    const nowDate = now();
    const nowIso = nowDate.toISOString();

    const quarantined = attempts > schedule.length;
    const nextEntry = {
      version: 1,
      vault_id: vaultId,
      path: relativePath,
      sha256,
      publish_id: publishId ?? null,
      status: quarantined ? 'quarantined' : 'retrying',
      error_class: errorClass,
      last_error: typeof errorCode === 'string' ? errorCode : 'classification_failed',
      attempts,
      next_eligible_at: quarantined ? null : new Date(nowDate.getTime() + schedule[attempts - 1]).toISOString(),
      updated_at: nowIso,
      quarantined_at: quarantined ? nowIso : null,
      drift: null,
    };
    await atomicWritePrivateJson(filePath, nextEntry);
    return nextEntry;
  });
}

export async function recordDriftOrphan({
  config,
  stateRoot,
  relativePath,
  record,
  diskSize,
  diskSha256 = null,
  reason = 'content_drift',
  now = () => new Date(),
}) {
  const vaultId = await vaultIdFor(config.vault_path);
  const entryKey = await entryKeyFor(config.vault_path, relativePath);
  const filePath = ledgerEntryPath(stateRoot, entryKey);
  const publishId = record?.publish_id ?? null;

  return withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'recordDriftOrphan' }, async () => {
    await readCorruptQuarantineStore(stateRoot, vaultId);
    const current = await readPublicInput({ config, stateRoot, relativePath });
    if (
      !current
      || current.vault_id !== vaultId
      || current.path !== relativePath
      || (record?.sha256 != null && current.sha256 !== record.sha256)
      || (publishId !== null && current.publish_id !== publishId)
    ) {
      return {
        recorded: false,
        stale: true,
        duplicate: false,
        reason: 'superseded_by_newer_publish_id',
        current_publish_id: current?.publish_id ?? null,
      };
    }

    const existing = await readLedgerEntry({ config, stateRoot, relativePath, now, lockHeld: true });
    if (existing?.error_class === 'ledger_corrupt') {
      return { recorded: false, duplicate: false, reason: 'ledger_corrupt', entry: existing };
    }
    if (
      existing
      && existing.status === 'drift_orphan'
      && existing.path === relativePath
      && existing.publish_id === publishId
      && existing.drift?.disk_size === diskSize
      && existing.drift?.disk_sha256 === diskSha256
    ) {
      return { recorded: false, duplicate: true, entry: existing };
    }

    const nowIso = now().toISOString();
    const entry = {
      version: 1,
      vault_id: vaultId,
      path: relativePath,
      sha256: record?.sha256 ?? null,
      publish_id: publishId,
      status: 'drift_orphan',
      error_class: 'content_drift',
      last_error: reason,
      attempts: 0,
      next_eligible_at: null,
      updated_at: nowIso,
      quarantined_at: null,
      drift: {
        queued_size: record?.size ?? null,
        queued_sha256: record?.sha256 ?? null,
        disk_size: diskSize,
        disk_sha256: diskSha256,
        reason,
      },
    };
    await atomicWritePrivateJson(filePath, entry);
    return { recorded: true, duplicate: false, entry };
  });
}

export async function finalizeClassifiedInput({
  config,
  stateRoot,
  relativePath,
  expectedSha256,
  expectedPublishId,
  now = () => new Date(),
}) {
  const vaultId = await vaultIdFor(config.vault_path);
  const entryKey = await entryKeyFor(config.vault_path, relativePath);
  const inputPath = await publicInputRecordPath(config.vault_path, stateRoot, relativePath);
  const ledgerPath = ledgerEntryPath(stateRoot, entryKey);

  return withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'finalizeClassifiedInput' }, async () => {
    const current = await readPublicInput({ config, stateRoot, relativePath });
    if (!current) {
      return { consumed: false, reason: 'no_public_input', ledger_cleared: false };
    }
    if (
      current.vault_id !== vaultId
      || current.path !== relativePath
      || current.sha256 !== expectedSha256
      || current.publish_id !== expectedPublishId
    ) {
      return {
        consumed: false,
        reason: 'preserved_newer_publish_id',
        current_publish_id: current.publish_id,
        ledger_cleared: false,
      };
    }

    try {
      await unlink(inputPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    let ledgerCleared = false;
    let entry = null;
    try {
      entry = await readLedgerEntry({ config, stateRoot, relativePath, now, lockHeld: true, readOnly: true });
    } catch {
      entry = null;
    }
    if (
      entry
      && entry.error_class !== 'ledger_corrupt'
      && entry.sha256 === expectedSha256
      && (entry.publish_id === null || entry.publish_id === expectedPublishId)
    ) {
      try {
        await unlink(ledgerPath);
        ledgerCleared = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }

    return { consumed: true, publish_id: expectedPublishId, ledger_cleared: ledgerCleared };
  });
}

export async function enqueueAndSyncLedger({
  config,
  stateRoot,
  relativePath,
  source,
  text,
  publishTransactionId = null,
  publishId = null,
  expectedPreviousPublishId = undefined,
  verifyDiskBytes = false,
  clearQuarantine = false,
  resetRetrying = false,
  lockHeld = false,
  now = () => new Date(),
  writeFileImpl,
  unlinkImpl = unlink,
}) {
  const vaultId = await vaultIdFor(config.vault_path);
  const entryKey = await entryKeyFor(config.vault_path, relativePath);
  const ledgerPath = ledgerEntryPath(stateRoot, entryKey);

  const run = async () => {
    // Fail closed on a corrupt vault quarantine store BEFORE writing any new public-input file.
    const corruptStore = await readCorruptQuarantineStore(stateRoot, vaultId);

    // Write the new public-input.v3 file FIRST. Any failure preserves existing ledger/quarantine state.
    const record = await writePublicInputUnlocked({
      config,
      stateRoot,
      relativePath,
      source,
      text,
      publishTransactionId,
      publishId,
      expectedPreviousPublishId,
      verifyDiskBytes,
      now,
      ...(writeFileImpl ? { writeFileImpl } : {}),
    });
    if (!record) return null;

    try {
      if (clearQuarantine) {
        if (Object.hasOwn(corruptStore.data.entries, entryKey)) {
          const nextEntries = { ...corruptStore.data.entries };
          delete nextEntries[entryKey];
          await atomicWritePrivateJson(corruptStore.filePath, {
            version: 1,
            vault_id: vaultId,
            entries: nextEntries,
          });
        }
        await unlinkImpl(ledgerPath).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        return record;
      }

      let existing = null;
      try {
        existing = await readLedgerEntry({ config, stateRoot, relativePath, now, lockHeld: true, readOnly: true });
      } catch (error) {
        if (error?.code === 'ledger_quarantine_store_corrupt') throw error;
        existing = null;
      }
      if (
        existing
        && existing.error_class !== 'ledger_corrupt'
        && (
          existing.status === 'drift_orphan'
          || existing.sha256 !== record.sha256
          || (resetRetrying && existing.status === 'retrying')
        )
      ) {
        await unlinkImpl(ledgerPath).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      return record;
    } catch (error) {
      if (error && typeof error === 'object') {
        error.partial_queue_written = true;
        error.publish_id = record.publish_id;
      }
      throw error;
    }
  };

  return lockHeld
    ? run()
    : withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'enqueueAndSyncLedger' }, run);
}

export async function listVaultLedgerSummary({ config, stateRoot, now = () => new Date() }) {
  const vaultId = await vaultIdFor(config.vault_path);
  let corruptStoreError = false;
  let corruptEntries = {};
  try {
    const store = await readCorruptQuarantineStore(stateRoot, vaultId);
    corruptEntries = store.data.entries;
  } catch (error) {
    if (error?.code === 'ledger_quarantine_store_corrupt') {
      corruptStoreError = true;
    } else {
      throw error;
    }
  }

  const directory = ledgerDirectory(stateRoot);
  let names = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const nowMs = now().getTime();
  const entries = [];
  let retryingBackoffCount = 0;
  let quarantinedCount = 0;
  const corruptKeys = new Set(Object.keys(corruptEntries));

  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.endsWith('.corrupt-quarantine.json')) continue;
    const key = name.slice(0, -5);
    if (!SHA256_HEX.test(key)) continue;
    const filePath = path.join(directory, name);
    let stats;
    try {
      stats = await lstat(filePath);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0) {
      corruptKeys.add(key);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      corruptKeys.add(key);
      continue;
    }
    if (parsed?.vault_id && parsed.vault_id !== vaultId) continue;
    if (!validateLedgerEntry(parsed, { vaultId })) {
      corruptKeys.add(key);
      continue;
    }
    entries.push({ key, entry: parsed });
    if (parsed.error_class === 'ledger_corrupt') {
      corruptKeys.add(key);
    } else if (parsed.status === 'quarantined') {
      quarantinedCount += 1;
    } else if (parsed.status === 'retrying' && nowMs < Date.parse(parsed.next_eligible_at)) {
      retryingBackoffCount += 1;
    }
  }

  return {
    vault_id: vaultId,
    corrupt_quarantine_store_error: corruptStoreError,
    retrying_backoff_count: retryingBackoffCount,
    quarantined_count: quarantinedCount,
    corrupt_quarantine_count: corruptKeys.size,
    corrupt_entries: corruptEntries,
    entries,
  };
}
