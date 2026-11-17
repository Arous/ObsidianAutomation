import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { withVaultLock } from './vault-lock.js';

const ALLOWED = [
  'path', 'status', 'provider', 'model', 'error', 'transaction_id',
  'attempts', 'action', 'dry_run', 'duration_ms',
];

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
    sweep,
  );
}
