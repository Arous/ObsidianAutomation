import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { resolveSafeVaultPath } from './paths.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const idPattern = /^[a-z0-9-]{1,160}$/iu;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function failure(code) {
  return Object.assign(new Error(code), { code });
}

async function snapshot(root, relative, limit) {
  const canonicalRoot = await realpath(root);
  const parts = relative.split('/');
  const paths = [];
  let current = canonicalRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw failure('unsafe_path');
    paths.push({ path: current, dev: info.dev, ino: info.ino });
  }
  const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > limit) throw failure('evidence_unavailable');
    const buffer = Buffer.allocUnsafe(Math.min(before.size + 1, limit + 1));
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    if (size > limit) throw failure('evidence_unavailable');
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || size !== after.size) throw failure('stale_snapshot');
    for (const entry of paths) {
      const info = await lstat(entry.path);
      if (info.isSymbolicLink() || info.dev !== entry.dev || info.ino !== entry.ino) throw failure('stale_snapshot');
    }
    if (after.dev !== paths.at(-1).dev || after.ino !== paths.at(-1).ino) throw failure('stale_snapshot');
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

export async function readNoteEvidence({ vaultRoot, stateRoot, expectedVaultRoot, expectedStateRoot, publishTransaction, relativePath, expectedCurrentSha256 }) {
  const result = {
    version: 1, relation: 'unlinked', savedRevision: null, currentRevision: null,
    transactionIds: [], backupSha256: null, observedAt: new Date().toISOString(), reason: 'evidence_unavailable',
  };
  try {
    if (!idPattern.test(publishTransaction ?? '') || (expectedCurrentSha256 !== undefined && !hashPattern.test(expectedCurrentSha256)) || !expectedVaultRoot || !expectedStateRoot) throw failure('invalid_input');
    if (await realpath(vaultRoot) !== await realpath(expectedVaultRoot) || await realpath(stateRoot) !== await realpath(expectedStateRoot)) throw failure('evidence_unavailable');
    if (typeof relativePath !== 'string' || relativePath.split('/').some((part) => part !== part.trim())) throw failure('unsafe_path');
    await resolveSafeVaultPath(vaultRoot, relativePath);
    const journalPath = `transactions/${publishTransaction}.json`;
    const firstJournal = await snapshot(stateRoot, journalPath, 1024 * 1024);
    let journal;
    try { journal = JSON.parse(firstJournal.toString('utf8')); } catch { throw failure('broken_chain'); }
    if (journal.move !== null) throw failure('unsupported_move');
    if (journal.id !== publishTransaction || journal.status !== 'committed' || !Array.isArray(journal.entries)) throw failure('broken_chain');
    const entries = journal.entries.filter((entry) => entry?.path === relativePath);
    const entry = entries[0];
    if (entries.length !== 1 || entry.before_exists !== false || entry.before_hash !== null || entry.after_exists !== true || !hashPattern.test(entry.after_hash ?? '')) throw failure('broken_chain');
    const firstNote = await snapshot(vaultRoot, relativePath, 16 * 1024 * 1024);
    const currentHash = digest(firstNote);
    const secondJournal = await snapshot(stateRoot, journalPath, 1024 * 1024);
    const secondNote = await snapshot(vaultRoot, relativePath, 16 * 1024 * 1024);
    if (!firstJournal.equals(secondJournal) || !firstNote.equals(secondNote)) throw failure('stale_snapshot');
    result.savedRevision = entry.after_hash;
    result.currentRevision = currentHash;
    if (expectedCurrentSha256 !== undefined && expectedCurrentSha256 !== currentHash) throw failure('stale_snapshot');
    if (entry.after_hash !== currentHash) throw failure('incomplete_history');
    result.relation = 'same_revision';
    result.reason = null;
    result.observedAt = new Date().toISOString();
  } catch (error) {
    result.reason = ['invalid_input', 'unsafe_path', 'missing_chain', 'broken_chain', 'missing_backup', 'stale_snapshot', 'incomplete_history', 'unsupported_move', 'evidence_unavailable'].includes(error?.code) ? error.code : 'evidence_unavailable';
  }
  return result;
}
