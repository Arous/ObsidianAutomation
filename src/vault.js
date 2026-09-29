import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';

import { parseNote, updateFrontmatter } from './note.js';
import { resolveSafeVaultPath, validateFolderPath } from './paths.js';

const execFileAsync = promisify(execFile);
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function defaultAppRunning() {
  try {
    await execFileAsync('pgrep', ['-x', 'Obsidian'], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function moveWithObsidian({
  vaultName,
  from,
  to,
  appRunning = defaultAppRunning,
  run = execFileAsync,
  delay = wait,
}) {
  const args = [`vault=${vaultName}`, 'move', `path=${from}`, `to=${to}`];
  if (await appRunning()) return run('obsidian', args, { timeout: 30_000 });

  await run('open', ['-a', 'Obsidian'], { timeout: 10_000 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run('obsidian', args, { timeout: 30_000 });
    } catch (error) {
      if (error.killed || error.code === 'ETIMEDOUT' || attempt === 9) throw error;
      await delay(500);
    }
  }
}

async function createOnly(filePath, value) {
  try {
    await writeFile(filePath, YAML.stringify(value), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function baseDefinition(name, filter) {
  return {
    filters: { and: [filter] },
    formulas: { folder: 'file.folder' },
    properties: { 'formula.folder': { displayName: '폴더' }, 'note.verdict': { displayName: '판정' } },
    views: [{ type: 'table', name }],
  };
}

export async function ensureBases({ vaultRoot, basesPath, domains, reviewPath = '90 검토' }) {
  const directory = await resolveSafeVaultPath(vaultRoot, basesPath);
  await mkdir(directory, { recursive: true });
  for (const domain of new Set(domains)) {
    validateFolderPath([domain], { maxDepth: 1 });
    validateFolderPath([`${domain}.base`], { maxDepth: 1 });
    await createOnly(
      path.join(directory, `${domain}.base`),
      baseDefinition(domain, `domains.contains(${JSON.stringify(domain)})`),
    );
  }
  await createOnly(
    path.join(directory, '검토.base'),
    baseDefinition('검토', `file.inFolder(${JSON.stringify(reviewPath)})`),
  );
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function atomicWrite(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = path.join(path.dirname(filePath), `.obsidian-automation-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: 'wx' });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function atomicCopy(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = path.join(path.dirname(destination), `.obsidian-automation-${randomUUID()}.tmp`);
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeJournal(journalPath, journal) {
  await atomicWrite(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
}

function newTransactionId(now = new Date()) {
  return `${now.toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}`;
}

function validateTransactionId(id) {
  if (typeof id !== 'string' || id.length > 160 || !/^[a-z0-9-]+$/iu.test(id)) {
    const error = new Error('unsafe transaction ID');
    error.code = 'unsafe_transaction_id';
    throw error;
  }
  return id;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

const digest = (value) => createHash('sha256').update(value).digest('hex');

function fileHash(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function fileState(filePath) {
  try {
    return { exists: true, hash: await fileHash(filePath) };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, hash: null };
    throw error;
  }
}

function stateMatches(state, existsExpected, hashExpected) {
  return state.exists === existsExpected && (!existsExpected || state.hash === hashExpected);
}

async function requireExpected(vaultRoot, expected) {
  for (const [relativePath, content] of expected) {
    const actual = await fileState(await resolveSafeVaultPath(vaultRoot, relativePath));
    if (!stateMatches(actual, content !== null, content === null ? null : digest(content))) {
      throw codedError('stale_transaction');
    }
  }
}

export async function applyTransaction({
  vaultRoot,
  stateRoot,
  writes = new Map(),
  expected = new Map(),
  move,
  moveFile,
}) {
  await requireExpected(vaultRoot, expected);
  if (move) {
    if (writes.has(move.to)) throw codedError('invalid_transaction');
    const source = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
    const destination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
    if (!source.exists) throw codedError('source_missing');
    if (destination.exists) throw codedError('destination_exists');
  }

  const id = newTransactionId();
  const backupRoot = path.join(stateRoot, 'backups', id);
  const journalPath = path.join(stateRoot, 'transactions', `${id}.json`);
  await mkdir(backupRoot, { recursive: true });
  await mkdir(path.dirname(journalPath), { recursive: true });

  const relativePaths = [...new Set([...writes.keys(), ...(move ? [move.from] : [])])];
  const entries = [];
  const preservedTimes = new Map();
  for (const relativePath of relativePaths) {
    const source = await resolveSafeVaultPath(vaultRoot, relativePath);
    const present = await exists(source);
    const backup = path.join(backupRoot, relativePath);
    let before = { exists: false, hash: null };
    if (present) {
      await mkdir(path.dirname(backup), { recursive: true });
      await copyFile(source, backup, constants.COPYFILE_EXCL);
      before = await fileState(backup);
      if (!stateMatches(await fileState(source), true, before.hash)) throw codedError('stale_transaction');
      if (writes.has(relativePath)) {
        const times = await stat(source);
        preservedTimes.set(relativePath, { atime: times.atime, mtime: times.mtime });
      }
    }
    if (expected.has(relativePath)) {
      const content = expected.get(relativePath);
      if (!stateMatches(before, content !== null, content === null ? null : digest(content))) {
        throw codedError('stale_transaction');
      }
    }
    const writeHash = writes.has(relativePath) ? digest(writes.get(relativePath)) : before.hash;
    entries.push({
      path: relativePath,
      before_exists: before.exists,
      before_hash: before.hash,
      write_hash: writeHash,
      after_exists: move?.from === relativePath ? false : true,
      after_hash: move?.from === relativePath ? null : writeHash,
    });
  }

  const moveEntry = move ? entries.find((entry) => entry.path === move.from) : null;

  const journal = {
    id,
    created_at: new Date().toISOString(),
    status: 'pending',
    entries,
    move: move ? { ...move, after_hash: moveEntry.write_hash } : null,
  };
  await writeJournal(journalPath, journal);

  try {
    for (const [relativePath, content] of writes) {
      if (expected.has(relativePath)) {
        await requireExpected(vaultRoot, new Map([[relativePath, expected.get(relativePath)]]));
      }
      const destination = await resolveSafeVaultPath(vaultRoot, relativePath);
      await atomicWrite(destination, content);
      const times = preservedTimes.get(relativePath);
      if (times) await utimes(destination, times.atime, times.mtime);
    }
    if (move) {
      const source = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
      const destination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
      if (!stateMatches(source, true, journal.move.after_hash)) throw codedError('stale_transaction');
      if (destination.exists) throw codedError('destination_exists');
      await (moveFile ?? ((from, to) => rename(path.join(vaultRoot, from), path.join(vaultRoot, to))))(move.from, move.to);
      const movedSource = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
      const movedDestination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
      if (movedSource.exists || !stateMatches(movedDestination, true, journal.move.after_hash)) {
        throw codedError('move_verification_failed');
      }
    }

    journal.status = 'committed';
    journal.completed_at = new Date().toISOString();
    await writeJournal(journalPath, journal);
    return id;
  } catch (error) {
    try {
      await restoreTransaction({ vaultRoot, stateRoot, transactionId: id, moveFile });
    } catch (rollbackError) {
      error.rollback_error = rollbackError.code ?? 'rollback_failed';
    }
    throw error;
  }
}

export async function listTransactions(stateRoot) {
  const directory = path.join(stateRoot, 'transactions');
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const journals = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => (
    JSON.parse(await readFile(path.join(directory, name), 'utf8'))
  )));
  return journals.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function restoreTransaction({ vaultRoot, stateRoot, transactionId, moveFile }) {
  validateTransactionId(transactionId);
  const journalPath = path.join(stateRoot, 'transactions', `${transactionId}.json`);
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  if (journal.status === 'restored') return;
  if (!['pending', 'committed', 'restoring'].includes(journal.status)) throw codedError('restore_conflict');

  let moved = false;
  if (journal.move) {
    const from = await resolveSafeVaultPath(vaultRoot, journal.move.from);
    const to = await resolveSafeVaultPath(vaultRoot, journal.move.to);
    const fromState = await fileState(from);
    const toState = await fileState(to);
    const sourceEntry = journal.entries.find((entry) => entry.path === journal.move.from);
    if (!sourceEntry) throw codedError('restore_conflict');
    moved = stateMatches(fromState, false, null) && stateMatches(toState, true, journal.move.after_hash);
    const notMoved = !toState.exists && (
      stateMatches(fromState, sourceEntry.before_exists, sourceEntry.before_hash)
      || stateMatches(fromState, true, sourceEntry.write_hash)
    );
    if (journal.status === 'committed' ? !moved : (!moved && !notMoved)) {
      throw codedError('restore_conflict');
    }
  }

  for (const entry of journal.entries) {
    if (journal.move?.from === entry.path) continue;
    const state = await fileState(await resolveSafeVaultPath(vaultRoot, entry.path));
    const postState = stateMatches(state, entry.after_exists, entry.after_hash);
    const preState = stateMatches(state, entry.before_exists, entry.before_hash);
    if (journal.status === 'committed' ? !postState : (!postState && !preState)) {
      throw codedError('restore_conflict');
    }
  }

  journal.status = 'restoring';
  await writeJournal(journalPath, journal);

  const sourceEntry = journal.move
    ? journal.entries.find((entry) => entry.path === journal.move.from)
    : null;
  const restoreEntry = async (entry) => {
    const destination = await resolveSafeVaultPath(vaultRoot, entry.path);
    const state = await fileState(destination);
    const allowed = stateMatches(state, entry.before_exists, entry.before_hash)
      || stateMatches(state, entry.after_exists, entry.after_hash)
      || stateMatches(state, true, entry.write_hash);
    if (!allowed) throw codedError('restore_conflict');
    if (entry.before_exists) {
      await atomicCopy(path.join(stateRoot, 'backups', transactionId, entry.path), destination);
    } else {
      await rm(destination, { force: true });
    }
  };

  for (const entry of journal.entries) {
    if (entry !== sourceEntry) await restoreEntry(entry);
  }
  if (journal.move && moved) {
    const from = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.from));
    const to = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.to));
    if (from.exists || !stateMatches(to, true, journal.move.after_hash)) throw codedError('restore_conflict');
    await (moveFile ?? ((source, destination) => rename(path.join(vaultRoot, source), path.join(vaultRoot, destination))))(
      journal.move.to,
      journal.move.from,
    );
    const reversedSource = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.from));
    const reversedDestination = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.to));
    if (!stateMatches(reversedSource, true, journal.move.after_hash) || reversedDestination.exists) {
      throw codedError('move_verification_failed');
    }
  }
  if (sourceEntry) await restoreEntry(sourceEntry);

  journal.status = 'restored';
  journal.restored_at = new Date().toISOString();
  await writeJournal(journalPath, journal);
}

export async function syncRelations({
  vaultRoot,
  stateRoot,
  currentPath,
  currentLink,
  previousCurrentLink = currentLink,
  desiredLinks,
  candidatePaths,
}) {
  const currentFile = await resolveSafeVaultPath(vaultRoot, currentPath);
  const currentText = await readFile(currentFile, 'utf8');
  const changes = await buildRelationWrites({
    vaultRoot,
    currentPath,
    currentLink,
    previousCurrentLink,
    desiredLinks,
    candidatePaths,
    currentText,
  });
  if (!changes) return null;
  return applyTransaction({ vaultRoot, stateRoot, ...changes });
}

export async function buildRelationWrites({
  vaultRoot,
  currentPath,
  currentLink,
  previousCurrentLink = currentLink,
  desiredLinks,
  candidatePaths,
  currentText,
  nextCurrentText = currentText,
  allowLockedCurrent = false,
}) {
  const current = parseNote(currentText);
  if (current.data.classification_locked === true && !allowLockedCurrent) return null;

  const desired = [...new Set(desiredLinks)].slice(0, 5);
  const previous = Array.isArray(current.data.related_notes) ? current.data.related_notes : [];
  const writes = new Map();
  const expected = new Map();
  const patchedCurrentText = updateFrontmatter(nextCurrentText, { related_notes: desired });
  if (patchedCurrentText !== currentText) {
    writes.set(currentPath, patchedCurrentText);
    expected.set(currentPath, currentText);
  }
  for (const link of new Set([...previous, ...desired])) {
    const targetPath = candidatePaths.get(link);
    if (!targetPath || targetPath === currentPath) continue;
    const targetFile = await resolveSafeVaultPath(vaultRoot, targetPath);
    if (!(await exists(targetFile))) continue;
    const targetText = await readFile(targetFile, 'utf8');
    const target = parseNote(targetText);
    if (target.data.classification_locked === true) continue;
    const links = new Set(Array.isArray(target.data.related_notes) ? target.data.related_notes : []);
    links.delete(previousCurrentLink);
    if (desired.includes(link)) links.add(currentLink);
    else links.delete(currentLink);
    const patchedTargetText = updateFrontmatter(targetText, { related_notes: [...links] });
    if (patchedTargetText === targetText) continue;
    writes.set(targetPath, patchedTargetText);
    expected.set(targetPath, targetText);
  }
  if (writes.size === 0) return null;
  return { writes, expected };
}
