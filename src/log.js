import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { parseNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { entryKeyFor, listVaultPublicInputs } from './public-input.js';
import { loadTaxonomy, validateSubjectFields } from './taxonomy.js';
import { withQueueLedgerLock, withVaultLock } from './vault-lock.js';
import { ledgerEntryPath, readLedgerEntry } from './worker-ledger.js';

const ALLOWED = [
  'path', 'status', 'provider', 'model', 'error', 'transaction_id',
  'attempts', 'action', 'dry_run', 'duration_ms',
  'quarantined', 'error_class', 'next_eligible_at', 'publish_id', 'authorization_mode',
  'approval_note', 'tag_suggestion',
];
const ARCHIVE_RETENTION_DAYS = 30;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export async function writeLog(stateRoot, event, details = {}, { now = () => new Date() } = {}) {
  const timestamp = now();
  const directory = path.join(stateRoot, 'logs');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = path.join(directory, `${timestamp.toISOString().slice(0, 10)}.jsonl`);
  const record = { timestamp: timestamp.toISOString(), event };
  for (const key of ALLOWED) {
    if (details[key] !== undefined) record[key] = details[key];
  }
  await appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return filePath;
}

async function names(directory) {
  try {
    return await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function manifestRetention(stateRoot) {
  const root = path.join(stateRoot, 'subject-manifest');
  const referenced = new Set();
  let uncertain = false;
  for (const digest of await names(root)) {
    if (!/^[a-f0-9]{64}$/u.test(digest)) { uncertain = true; continue; }
    const directory = path.join(root, digest);
    let entries;
    try { entries = await readdir(directory); } catch { uncertain = true; continue; }
    for (const name of entries) {
      if (name === 'run.lock') { uncertain = true; continue; }
      if (!name.endsWith('.jsonl')) { uncertain = true; continue; }
      let records;
      try { records = (await readFile(path.join(directory, name), 'utf8')).trim().split('\n').map(JSON.parse); }
      catch { uncertain = true; continue; }
      const pending = new Set();
      for (const record of records) {
        if (record.event === 'started') pending.add(record.id);
        else if (record.event === 'result') {
          if (!pending.delete(record.id)) uncertain = true;
          if (record.transaction_id) referenced.add(record.transaction_id);
        }
      }
      if (pending.size) uncertain = true;
    }
  }
  return { referenced, uncertain };
}

async function sweepRetention(stateRoot, { logRetentionDays, backupRetentionDays, now }) {
  const current = now().getTime();
  const logCutoff = current - logRetentionDays * 86_400_000;
  const logDirectory = path.join(stateRoot, 'logs');
  for (const name of await names(logDirectory)) {
    if (!name.endsWith('.jsonl')) continue;
    const filePath = path.join(logDirectory, name);
    if ((await stat(filePath)).mtimeMs < logCutoff) await rm(filePath);
  }

  const transactionDirectory = path.join(stateRoot, 'transactions');
  const backupCutoff = current - backupRetentionDays * 86_400_000;
  const manifest = await manifestRetention(stateRoot);
  for (const name of await names(transactionDirectory)) {
    if (!name.endsWith('.json')) continue;
    const journalPath = path.join(transactionDirectory, name);
    let journal;
    try {
      journal = JSON.parse(await readFile(journalPath, 'utf8'));
    } catch {
      continue;
    }
    const fileId = name.slice(0, -5);
    if (journal.id !== fileId || !/^[a-z0-9-]{1,160}$/iu.test(fileId)) continue;
    if (manifest.uncertain || manifest.referenced.has(fileId) || journal.retain_evidence === true || journal.subject_move === true) continue;
    if (!['committed', 'restored'].includes(journal.status)) continue;
    const createdAt = Date.parse(journal.created_at);
    if (!Number.isFinite(createdAt) || createdAt >= backupCutoff) continue;
    await rm(path.join(stateRoot, 'backups', journal.id), { recursive: true, force: true });
    await rm(journalPath, { force: true });
  }
}

function hasCompleteSubjectFields(data, taxonomy) {
  if (!data || typeof data !== 'object') return false;
  if (!['primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version'].every((key) => Object.hasOwn(data, key))) {
    return false;
  }
  try {
    validateSubjectFields({
      ...data,
      summary: typeof data.summary === 'string' && data.summary.trim() && !/[\r\n]/u.test(data.summary) ? data.summary : 'ok',
    }, taxonomy);
    return true;
  } catch {
    return false;
  }
}

async function pruneVerifiedConsumedPublicInputs(stateRoot, vaultRoot, now) {
  const config = { vault_path: vaultRoot };
  let publicInputs;
  try {
    publicInputs = await listVaultPublicInputs({ config, stateRoot });
  } catch {
    return;
  }
  if (publicInputs.length > 0) {
    let taxonomy;
    try {
      taxonomy = await loadTaxonomy();
    } catch {
      taxonomy = null;
    }
    if (taxonomy) {
      const txDir = path.join(stateRoot, 'transactions');
      const committedByPathBefore = new Map();
      for (const name of await names(txDir)) {
        if (!name.endsWith('.json')) continue;
        let journal;
        try {
          journal = JSON.parse(await readFile(path.join(txDir, name), 'utf8'));
        } catch {
          continue;
        }
        if (journal?.status !== 'committed' || !Array.isArray(journal.entries)) continue;
        for (const entry of journal.entries) {
          if (
            entry?.after_exists === true
            && typeof entry.path === 'string'
            && SHA256_HEX.test(entry.before_hash ?? '')
            && SHA256_HEX.test(entry.after_hash ?? '')
          ) {
            const key = `${entry.path}\0${entry.before_hash}`;
            if (!committedByPathBefore.has(key)) committedByPathBefore.set(key, new Set());
            committedByPathBefore.get(key).add(entry.after_hash);
          }
        }
      }

      for (const item of publicInputs) {
        const record = item.record;
        const afterHashes = committedByPathBefore.get(`${record.path}\0${record.sha256}`);
        if (!afterHashes || afterHashes.size === 0) continue;
        let currentText;
        try {
          const safePath = await resolveSafeVaultPath(vaultRoot, record.path);
          currentText = await readFile(safePath, 'utf8');
        } catch {
          // Conservative: never remove on ENOENT or read error.
          continue;
        }
        const currentHash = sha256(currentText);
        if (!afterHashes.has(currentHash)) continue;
        let note;
        try {
          note = parseNote(currentText);
        } catch {
          continue;
        }
        if (!hasCompleteSubjectFields(note.data, taxonomy)) continue;

        await unlink(item.filePath).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        try {
          const ledger = await readLedgerEntry({ config, stateRoot, relativePath: record.path, now, lockHeld: true, readOnly: true });
          if (
            ledger
            && ledger.error_class !== 'ledger_corrupt'
            && ledger.sha256 === record.sha256
            && (ledger.publish_id === null || ledger.publish_id === record.publish_id)
          ) {
            const key = await entryKeyFor(vaultRoot, record.path);
            await unlink(ledgerEntryPath(stateRoot, key)).catch(() => {});
          }
        } catch {
          // Never fail retention sweep on ledger inspection issues.
        }
      }
    }
  }

  const archiveRoot = path.join(stateRoot, 'public-inputs-archive');
  const archiveCutoff = now().getTime() - ARCHIVE_RETENTION_DAYS * 86_400_000;
  for (const name of await names(archiveRoot)) {
    const full = path.join(archiveRoot, name);
    try {
      const info = await stat(full);
      if (info.isDirectory() && info.mtimeMs < archiveCutoff) {
        await rm(full, { recursive: true, force: true });
      }
    } catch {
      continue;
    }
  }
}

export async function pruneRetention(stateRoot, {
  logRetentionDays = 7,
  backupRetentionDays = 7,
  now = () => new Date(),
  vaultRoot = null,
  lockRoot,
  lockTimeout,
} = {}) {
  if (![logRetentionDays, backupRetentionDays].every((days) => Number.isFinite(days) && days >= 0)) {
    const error = new Error('invalid retention');
    error.code = 'invalid_retention';
    throw error;
  }
  const sweep = () => sweepRetention(stateRoot, { logRetentionDays, backupRetentionDays, now });
  if (vaultRoot === null) return sweep();
  return withVaultLock(
    vaultRoot,
    { lockRoot, timeout: lockTimeout, purpose: 'pruneRetention' },
    () => withQueueLedgerLock(
      stateRoot,
      vaultRoot,
      { timeout: lockTimeout ?? 15_000, purpose: 'pruneRetention' },
      async () => {
        await pruneVerifiedConsumedPublicInputs(stateRoot, vaultRoot, now);
        return sweep();
      },
    ),
  );
}
