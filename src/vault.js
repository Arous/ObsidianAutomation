import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readFile,
  realpath,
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
import { withVaultLock } from './vault-lock.js';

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
  if (await appRunning()) return run('obsidian', args, { timeout: 30_000, killSignal: 'SIGKILL' });

  await run('open', ['-a', 'Obsidian'], { timeout: 10_000, killSignal: 'SIGKILL' });
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run('obsidian', args, { timeout: 30_000, killSignal: 'SIGKILL' });
    } catch (error) {
      if (error.killed || error.code === 'ETIMEDOUT' || attempt === 9) throw error;
      await delay(500);
    }
  }
}

export function buildSubjectBases({ taxonomy, basesPath, indexPath }) {
  if (!taxonomy?.subjectNames || !Array.isArray(taxonomy.subjects)) throw codedError('invalid_taxonomy');
  validateFolderPath(basesPath);
  validateFolderPath(indexPath.split('/'));
  const files = new Map();
  const navigation = ['# 주제별 찾아보기', ''];
  for (const { name } of taxonomy.subjects) {
    validateFolderPath([name], { maxDepth: 1 });
    const basePath = `${basesPath}/${name}.base`;
    const base = {
      filters: { or: [`primary_topic == ${JSON.stringify(name)}`, `secondary_topics.contains(${JSON.stringify(name)})`] },
      formulas: { role: `if(primary_topic == ${JSON.stringify(name)}, \"대표\", \"연관\")` },
      properties: {
        'file.name': { displayName: '노트' },
        'note.summary': { displayName: '한줄 요약' },
        'note.resource_form': { displayName: '자료형태' },
        'formula.role': { displayName: '구분' },
        'note.secondary_topics': { displayName: '연관 주제' },
      },
      views: [{
        type: 'table',
        name,
        order: ['file.name', 'note.summary', 'note.resource_form', 'formula.role', 'note.secondary_topics'],
      }],
    };
    if (files.has(basePath)) throw codedError('destination_exists');
    files.set(basePath, YAML.stringify(base, { lineWidth: 0 }));
    navigation.push(`- [[${basePath}|${name}]]`);
  }
  if (files.has(indexPath)) throw codedError('destination_exists');
  files.set(indexPath, `${navigation.join('\n')}\n`);
  return files;
}

export async function stageSubjectBases({ taxonomy, vaultRoot, stagingRoot, basesPath, indexPath }) {
  const vault = await realpath(vaultRoot);
  const staging = await realpath(stagingRoot);
  const relative = path.relative(vault, staging);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw codedError('unsafe_staging_root');
  const files = buildSubjectBases({ taxonomy, basesPath, indexPath });
  for (const name of files.keys()) {
    const target = await resolveSafeVaultPath(staging, name);
    if (await exists(target)) throw codedError('destination_exists');
  }
  for (const [name, contents] of files) {
    const target = await resolveSafeVaultPath(staging, name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, contents, { flag: 'wx', mode: 0o600 });
  }
  return { count: files.size };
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
  validate,
  postApply,
  rollbackOnFailure = true,
  subjectMove = false,
  retainEvidence = false,
  deferMoveVerification = false,
  moveVerifyDelay = wait,
  metadata = null,
  afterCommit = null,
  lockRoot,
  lockTimeout,
}) {
  return withVaultLock(vaultRoot, { lockRoot, timeout: lockTimeout, purpose: 'applyTransaction' }, async () => {
    if (validate) await validate({ vaultRoot, stateRoot, writes, expected, move });
    const transactionId = await commitTransaction({ vaultRoot, stateRoot, writes, expected, move, moveFile, rollbackOnFailure, postApply, subjectMove, retainEvidence, deferMoveVerification, moveVerifyDelay, metadata });
    if (typeof afterCommit === 'function') {
      await afterCommit({ transactionId, vaultRoot, stateRoot });
    }
    return transactionId;
  });
}

async function commitTransaction({
  vaultRoot,
  stateRoot,
  writes = new Map(),
  expected = new Map(),
  move,
  moveFile,
  postApply,
  rollbackOnFailure,
  subjectMove,
  retainEvidence,
  deferMoveVerification,
  moveVerifyDelay = wait,
  metadata = null,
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
  const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));

  const journal = {
    id,
    created_at: new Date().toISOString(),
    status: 'pending',
    entries,
    move: move ? { ...move, after_hash: moveEntry.write_hash } : null,
    subject_move: subjectMove && Boolean(move),
    retain_evidence: retainEvidence,
    ...(metadata !== null ? { metadata } : {}),
  };
  await writeJournal(journalPath, journal);

  try {
    for (const [relativePath, content] of writes) {
      const destination = await resolveSafeVaultPath(vaultRoot, relativePath);
      const state = await fileState(destination);
      const entry = entriesByPath.get(relativePath);
      if (!stateMatches(state, entry.before_exists, entry.before_hash)) throw codedError('stale_transaction');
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
      let movedSource = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
      let movedDestination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
      if (deferMoveVerification) {
        const maxAttempts = 120;
        for (let attempt = 1; attempt < maxAttempts && (movedSource.exists || !movedDestination.exists); attempt += 1) {
          await moveVerifyDelay(500);
          movedSource = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
          movedDestination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
        }
      }
      if (movedSource.exists || !movedDestination.exists || (!deferMoveVerification && !stateMatches(movedDestination, true, journal.move.after_hash))) {
        throw codedError('move_verification_failed');
      }
    }

    const verifiedSourceHash = postApply ? await postApply() : null;
    if (move && deferMoveVerification) {
      if (!subjectMove || typeof verifiedSourceHash !== 'string' || !/^[a-f0-9]{64}$/u.test(verifiedSourceHash)) throw codedError('move_verification_failed');
      const source = await fileState(await resolveSafeVaultPath(vaultRoot, move.from));
      const destination = await fileState(await resolveSafeVaultPath(vaultRoot, move.to));
      if (source.exists || !stateMatches(destination, true, verifiedSourceHash)) throw codedError('move_verification_failed');
      journal.move.after_hash = verifiedSourceHash;
    }
    journal.status = 'committed';
    journal.completed_at = new Date().toISOString();
    await writeJournal(journalPath, journal);
    return id;
  } catch (error) {
    if (!rollbackOnFailure) {
      error.transaction_id = id;
      throw error;
    }
    try {
      await restoreTransactionLocked({ vaultRoot, stateRoot, transactionId: id, moveFile, rollbackUnmoved: true });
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

export async function restoreTransaction({
  vaultRoot,
  stateRoot,
  transactionId,
  moveFile,
  lockRoot,
  lockTimeout,
}) {
  return withVaultLock(vaultRoot, { lockRoot, timeout: lockTimeout, purpose: 'restoreTransaction' }, () => (
    restoreTransactionLocked({ vaultRoot, stateRoot, transactionId, moveFile })
  ));
}

async function restoreTransactionLocked({ vaultRoot, stateRoot, transactionId, moveFile, rollbackUnmoved = false }) {
  validateTransactionId(transactionId);
  const journalPath = path.join(stateRoot, 'transactions', `${transactionId}.json`);
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  if (journal.move) {
    if (!rollbackUnmoved || journal.status !== 'pending') throw codedError('subject_restore_requires_reconciliation');
    const source = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.from));
    const destination = await fileState(await resolveSafeVaultPath(vaultRoot, journal.move.to));
    const entry = journal.entries.find((item) => item.path === journal.move.from);
    if (destination.exists || !entry || (!stateMatches(source, entry.before_exists, entry.before_hash) && !stateMatches(source, true, entry.write_hash))) throw codedError('subject_restore_requires_reconciliation');
  }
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
