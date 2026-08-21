import { appendFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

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

export async function pruneRetention(stateRoot, {
  logRetentionDays = 7,
  backupRetentionDays = 7,
  now = () => new Date(),
} = {}) {
  if (![logRetentionDays, backupRetentionDays].every((days) => Number.isFinite(days) && days >= 0)) {
    const error = new Error('invalid retention');
    error.code = 'invalid_retention';
    throw error;
  }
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
    if (!['committed', 'restored'].includes(journal.status)) continue;
    const createdAt = Date.parse(journal.created_at);
    if (!Number.isFinite(createdAt) || createdAt >= backupCutoff) continue;
    await rm(path.join(stateRoot, 'backups', journal.id), { recursive: true, force: true });
    await rm(journalPath, { force: true });
  }
}
