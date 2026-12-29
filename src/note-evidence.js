import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseNote } from './note.js';
import { validateFolderPath } from './paths.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const idPattern = /^[a-z0-9-]{1,160}$/iu;
const MAX_CHAIN_LINKS = 64;
const JOURNAL_LIMIT = 1024 * 1024;
const JOURNALS_LIMIT = 32 * 1024 * 1024;
const LISTING_LIMIT = 4 * 1024 * 1024;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validHash = (value) => typeof value === 'string' && hashPattern.test(value);
function validExpectedSource(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value !== value.trim() || /[\s\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}
// The note is already held in the native reader's same-snapshot bytes; parse only that buffer and never expose it.
function noteSource(bytes) {
  if (!isUtf8(bytes)) throw failure('source_mismatch');
  let note;
  try { note = parseNote(bytes.toString('utf8')); } catch { throw failure('source_mismatch'); }
  if (typeof note.data.source !== 'string') throw failure('source_mismatch');
  return note.data.source;
}

function noteLocalOnly(bytes) {
  if (!isUtf8(bytes)) return false;
  let note;
  try { note = parseNote(bytes.toString('utf8')); } catch { return false; }
  return note.data.local_only === true && !Object.hasOwn(note.data, 'source');
}
const helperPath = fileURLToPath(new URL('../native/evidence-reader', import.meta.url));

async function verifyHelper(expected) {
  const handle = await open(helperPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw failure('evidence_unavailable');
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size || digest(buffer.subarray(0, length)) !== expected) throw failure('evidence_unavailable');
    const current = await lstat(helperPath);
    if (current.isSymbolicLink() || info.dev !== current.dev || info.ino !== current.ino || info.size !== current.size || info.mtimeMs !== current.mtimeMs || info.ctimeMs !== current.ctimeMs) throw failure('evidence_unavailable');
  } finally {
    await handle.close();
  }
}

async function nativeRead(root, operation, relative, limit) {
  if (Date.now() > root.deadline) throw failure('evidence_unavailable');
  await verifyHelper(root.helperHash);
  const child = spawnSync(helperPath, [operation, relative, String(limit)], {
    stdio: ['ignore', 'pipe', 'pipe', root.handle.fd],
    maxBuffer: { read: limit + 1, list: LISTING_LIMIT, scan: JOURNALS_LIMIT + LISTING_LIMIT }[operation],
    timeout: Math.max(1, Math.min(5000, root.deadline - Date.now())),
    env: {},
  });
  await verifyHelper(root.helperHash);
  if (child.error || child.status === null) throw failure('evidence_unavailable');
  if (child.status !== 0) throw failure(({ 3: 'ENOENT', 4: 'unsafe_path', 5: 'stale_snapshot' })[child.status] ?? 'evidence_unavailable');
  return child.stdout;
}

function failure(code) {
  return Object.assign(new Error(code), { code });
}
function validRoutingPath(value) {
  if (typeof value !== 'string' || path.isAbsolute(value) || Buffer.byteLength(value) > 1024) return false;
  const segments = value.split('/');
  if (segments.some((segment) => Buffer.byteLength(segment) > 255)) return false;
  try {
    validateFolderPath(segments, { maxDepth: segments.length });
    return true;
  } catch {
    return false;
  }
}

export function validateJournalRouting(journal) {
  if (!journal || typeof journal !== 'object' || !Array.isArray(journal.entries)
    || journal.entries.some((entry) => !entry || typeof entry !== 'object' || !validRoutingPath(entry.path))
    || (journal.move !== null && (!journal.move || typeof journal.move !== 'object'
      || !validRoutingPath(journal.move.from) || !validRoutingPath(journal.move.to)))) throw failure('evidence_unavailable');
}


async function bindRoot(input, expected) {
  const canonical = await realpath(input);
  if (canonical !== await realpath(expected)) throw failure('evidence_unavailable');
  const handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    const root = { canonical, input, expected, handle, dev: info.dev, ino: info.ino };
    await verifyRoot(root);
    return root;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function verifyRoot(root) {
  try {
    const info = await lstat(root.canonical);
    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== root.dev || info.ino !== root.ino
      || await realpath(root.input) !== root.canonical || await realpath(root.expected) !== root.canonical) throw failure('stale_snapshot');
  } catch {
    throw failure('stale_snapshot');
  }
}

async function snapshot(root, relative, limit) {
  await verifyRoot(root);
  const bytes = await nativeRead(root, 'read', relative, limit);
  await verifyRoot(root);
  return bytes;
}

// Frames are `name NUL size NUL bytes`. One launch reads every journal; a launch per journal cannot meet the deadline.
function parseScan(output) {
  const journals = new Map();
  let offset = 0;
  const field = () => {
    const end = output.indexOf(0, offset);
    if (end < 0) throw failure('evidence_unavailable');
    const text = output.toString('utf8', offset, end);
    offset = end + 1;
    return text;
  };
  while (offset < output.length) {
    const name = field();
    const size = Number(field());
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length || journals.has(name)) throw failure('evidence_unavailable');
    journals.set(name, output.subarray(offset, offset + size));
    offset += size;
  }
  return journals;
}

async function scanJournals(stateRoot, relativePath, publishTransaction) {
  await verifyRoot(stateRoot);
  const listing = await nativeRead(stateRoot, 'list', 'transactions', LISTING_LIMIT);
  if (listing.length && listing.at(-1) !== 0) throw failure('evidence_unavailable');
  const names = listing.toString('utf8').split('\0').filter((name) => name.endsWith('.json'));
  if (names.some((name) => !idPattern.test(name.slice(0, -5)))) throw failure('evidence_unavailable');
  names.sort();
  const journals = parseScan(await nativeRead(stateRoot, 'scan', 'transactions', JOURNAL_LIMIT));
  if (journals.size !== names.length) throw failure('stale_snapshot');
  const edges = [];
  const fingerprint = createHash('sha256');
  let total = 0;
  for (const name of names) {
    const bytes = journals.get(name);
    if (!bytes) throw failure('stale_snapshot');
    total += bytes.length;
    if (total > JOURNALS_LIMIT) throw failure('evidence_unavailable');
    fingerprint.update(name).update('\\0').update(digest(bytes));
    let journal;
    try { journal = JSON.parse(bytes.toString('utf8')); } catch { throw failure('evidence_unavailable'); }
    validateJournalRouting(journal);
    const matching = journal.entries.filter((entry) => entry?.path === relativePath);
    const touchesMove = journal.move && (journal.move.from === relativePath || journal.move.to === relativePath);
    if (touchesMove) throw failure('unsupported_move');
    if (journal.id !== name.slice(0, -5)) throw failure('evidence_unavailable');
    if (!matching.length || journal.id === publishTransaction) continue;
    if (journal.status !== 'committed' || journal.move !== null || matching.length !== 1) throw failure('broken_chain');
    const entry = matching[0];
    if (entry.before_exists !== true || entry.after_exists !== true || !validHash(entry.before_hash) || !validHash(entry.after_hash)) throw failure('broken_chain');
    edges.push({ id: journal.id, before: entry.before_hash, after: entry.after_hash });
  }
  const after = await nativeRead(stateRoot, 'list', 'transactions', LISTING_LIMIT);
  if (!listing.equals(after)) throw failure('stale_snapshot');
  await verifyRoot(stateRoot);
  return { edges, fingerprint: fingerprint.digest('hex') };
}

async function observeTransition({ stateRoot, relativePath, publishTransaction, savedHash, currentHash }) {
  const first = await scanJournals(stateRoot, relativePath, publishTransaction);
  const visited = new Set([savedHash]);
  const ids = [];
  const usedEdges = [];
  let revision = savedHash;
  let backupSha256 = null;
  while (revision !== currentHash) {
    const next = first.edges.filter((edge) => edge.before === revision);
    if (!next.length) throw failure('missing_chain');
    if (next.length !== 1 || ids.length >= MAX_CHAIN_LINKS || visited.has(next[0].after)) throw failure('broken_chain');
    const edge = next[0];
    let backup;
    try { backup = await snapshot(stateRoot, `backups/${edge.id}/${relativePath}`, 16 * 1024 * 1024); }
    catch (error) {
      if (error.code === 'ENOENT') throw failure('missing_backup');
      throw error;
    }
    if (digest(backup) !== revision) throw failure('broken_chain');
    const rechecked = await snapshot(stateRoot, `backups/${edge.id}/${relativePath}`, 16 * 1024 * 1024);
    if (!backup.equals(rechecked)) throw failure('stale_snapshot');
    if (!ids.length) backupSha256 = revision;
    ids.push(edge.id);
    usedEdges.push(edge);
    revision = edge.after;
    visited.add(revision);
  }
  if (first.edges.some((edge) => edge.before === revision)) throw failure('broken_chain');
  const second = await scanJournals(stateRoot, relativePath, publishTransaction);
  if (first.fingerprint !== second.fingerprint) throw failure('stale_snapshot');
  for (const edge of usedEdges) {
    const backup = await snapshot(stateRoot, `backups/${edge.id}/${relativePath}`, 16 * 1024 * 1024);
    if (digest(backup) !== edge.before) throw failure('stale_snapshot');
  }
  return { ids, backupSha256 };
}

export async function readNoteEvidence({ vaultRoot, stateRoot, expectedVaultRoot, expectedStateRoot, expectedHelperSha256, publishTransaction, relativePath, expectedCurrentSha256, expectedSource, expectedLocalOnly }, { afterFirstJournal } = {}) {
  const localOnlyMode = expectedLocalOnly === true;
  const result = {
    version: localOnlyMode ? 2 : 1, relation: 'unlinked', savedRevision: null, currentRevision: null,
    transactionIds: [], backupSha256: null, observedAt: new Date().toISOString(), reason: 'evidence_unavailable',
    ...(localOnlyMode ? { beforeExists: null, localOnly: false, classificationInput: null } : {}),
  };
  let boundVault;
  let boundState;
  try {
    if (typeof publishTransaction !== 'string' || !idPattern.test(publishTransaction) || !validHash(expectedHelperSha256) || (expectedCurrentSha256 !== undefined && !validHash(expectedCurrentSha256)) || (expectedSource !== undefined && !validExpectedSource(expectedSource)) || (expectedLocalOnly !== undefined && typeof expectedLocalOnly !== 'boolean') || (localOnlyMode && expectedSource !== undefined) || !expectedVaultRoot || !expectedStateRoot) throw failure('invalid_input');
    if (!['darwin', 'linux'].includes(process.platform)) throw failure('evidence_unavailable');
    await verifyHelper(expectedHelperSha256);
    boundVault = await bindRoot(vaultRoot, expectedVaultRoot);
    boundState = await bindRoot(stateRoot, expectedStateRoot);
    const deadline = Date.now() + 15000;
    Object.assign(boundVault, { helperHash: expectedHelperSha256, deadline });
    Object.assign(boundState, { helperHash: expectedHelperSha256, deadline });
    if (!validRoutingPath(relativePath) || Buffer.byteLength(path.resolve(boundVault.canonical, ...relativePath.split('/'))) > 1024) throw failure('unsafe_path');
    const journalPath = `transactions/${publishTransaction}.json`;
    const firstJournal = await snapshot(boundState, journalPath, 1024 * 1024);
    if (afterFirstJournal) await afterFirstJournal();
    let journal;
    try { journal = JSON.parse(firstJournal.toString('utf8')); } catch { throw failure('broken_chain'); }
    validateJournalRouting(journal);
    if (journal.move !== null) throw failure('unsupported_move');
    if (journal.id !== publishTransaction || journal.status !== 'committed' || !Array.isArray(journal.entries)) throw failure('broken_chain');
    const entries = journal.entries.filter((entry) => entry?.path === relativePath);
    const entry = entries[0];
    if (localOnlyMode) {
      if (entries.length === 1 && typeof entry?.before_exists === 'boolean') result.beforeExists = entry.before_exists;
      if (entries.length !== 1) throw failure('broken_chain');
      const coherent = typeof entry?.before_exists === 'boolean' && entry.after_exists === true && validHash(entry?.after_hash);
      if (!coherent) throw failure('broken_chain');
      if (entry.before_exists !== false || entry.before_hash !== null) throw failure('local_only_mismatch');
      if (journal.metadata?.publish_mode !== 'local_only') throw failure('local_only_mismatch');
    } else if (entries.length !== 1 || entry.before_exists !== false || entry.before_hash !== null || entry.after_exists !== true || !validHash(entry.after_hash)) {
      throw failure('broken_chain');
    }
    const firstNote = await snapshot(boundVault, relativePath, 16 * 1024 * 1024);
    const currentHash = digest(firstNote);
    const secondJournal = await snapshot(boundState, journalPath, 1024 * 1024);
    const secondNote = await snapshot(boundVault, relativePath, 16 * 1024 * 1024);
    if (!firstJournal.equals(secondJournal) || !firstNote.equals(secondNote)) throw failure('stale_snapshot');
    if (localOnlyMode) {
      if (expectedCurrentSha256 !== undefined && expectedCurrentSha256 !== currentHash) throw failure('stale_snapshot');
      const localOnly = noteLocalOnly(firstNote);
      result.localOnly = localOnly;
      if (!localOnly) throw failure('local_only_mismatch');
    }
    if (expectedSource !== undefined && noteSource(firstNote) !== expectedSource) throw failure('source_mismatch');
    result.savedRevision = entry.after_hash;
    result.currentRevision = currentHash;
    if (!localOnlyMode && expectedCurrentSha256 !== undefined && expectedCurrentSha256 !== currentHash) throw failure('stale_snapshot');
    if (entry.after_hash !== currentHash) {
      const chain = await observeTransition({ stateRoot: boundState, relativePath, publishTransaction, savedHash: entry.after_hash, currentHash });
      const finalJournal = await snapshot(boundState, journalPath, 1024 * 1024);
      const finalNote = await snapshot(boundVault, relativePath, 16 * 1024 * 1024);
      if (!firstJournal.equals(finalJournal) || !firstNote.equals(finalNote)) throw failure('stale_snapshot');
      result.transactionIds = chain.ids;
      result.backupSha256 = chain.backupSha256;
      result.relation = 'observed_transition';
      result.reason = 'incomplete_history';
    } else {
      result.relation = 'same_revision';
      result.reason = null;
    }
    await verifyRoot(boundVault);
    await verifyRoot(boundState);
    if (localOnlyMode) result.classificationInput = 'local_only';
    result.observedAt = new Date().toISOString();
  } catch (error) {
    result.relation = 'unlinked';
    result.transactionIds = [];
    result.backupSha256 = null;
    if (localOnlyMode) result.classificationInput = null;
    result.reason = ['invalid_input', 'unsafe_path', 'missing_chain', 'broken_chain', 'missing_backup', 'stale_snapshot', 'incomplete_history', 'unsupported_move', 'evidence_unavailable', 'source_mismatch', 'local_only_mismatch'].includes(error?.code) ? error.code : 'evidence_unavailable';
  } finally {
    await boundState?.handle.close();
    await boundVault?.handle.close();
  }
  return result;
}
