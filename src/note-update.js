import { constants } from 'node:fs';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { configPath, runCommand } from './config.js';
import { contentHash, parseNote, updateFrontmatter, validateNote } from './note.js';
import { addHeadline } from './note-headline.js';
import { planFrontmatterRepair } from './note-repair.js';
import { resolveSafeVaultPath } from './paths.js';
import { assertNoOrphanWorkers, SERVICE_LABEL, workerServiceLabel } from './service.js';
import { applyTransaction } from './vault.js';
import { isQueueablePublicSource, readPublicInput } from './public-input.js';
import { defaultLockRoot, withQueueLedgerLock, withVaultLock } from './vault-lock.js';
import { loadTaxonomy } from './taxonomy.js';
import { normalizeClassification } from './classifier.js';
import { canonicalSourceIdentity } from './url-normalize.js';
import {
  enqueueAndSyncLedger,
  finalizeClassifiedInput,
  readLedgerEntry,
} from './worker-ledger.js';
import { writeLog } from './log.js';

// Protocol 2 requires a live per-pid endpoint next to the stamp. A protocol 1 stamp
// proves nothing about the process that owns the pid now, so it fails closed.
export const PARTICIPANT_PROTOCOL = 2;

const PROOF_TIMEOUT_MS = 5_000;
const PROOF_TIMEOUT_RETRIES = 2;
const PROOF_RETRY_DELAY_MS = 250;
const PROOF_TOKEN = /^[0-9a-f]{64}$/u;
const CHALLENGE = /^[0-9a-f]{32,128}$/u;

const RETRY_REASON = 'AI 분류를 완료하지 못함';
const RETRY_ERROR = /^provider_(?:unreachable|http_429|http_5\d\d)$/u;
// Author-owned research metadata that a note update may change. Every other
// non-automation field is frozen once published, so a typo or a stale value
// cannot be silently rewritten by an update.
const AROUS_RESEARCH_FIELDS = new Set([
  'source_title', 'source_author', 'published', 'accessed', 'diagrams',
  'github_stars', 'github_stars_checked',
  'github_latest_release', 'github_release_checked',
  'read_state', 'evidence_strength', 'reproducible', 'claims_checked', 'source_access',
]);
const AUTOMATION_FIELDS = new Set([
  'title', 'summary', 'note_type', 'primary_domain', 'domains', 'topics', 'tags', 'entities',
  'primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version',
  'platforms', 'deployment', 'license', 'maturity', 'verdict', 'related_notes',
  'synapse_links', 'synapse_fusions', 'synapse_checked', 'updated',
  'classified_at', 'content_hash',
]);

export class NoteCommandError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'NoteCommandError';
    this.code = code;
    if (detail) this.detail = detail;
  }
}

const fail = (code, detail) => {
  throw new NoteCommandError(code, detail);
};

const automationField = (key) => AUTOMATION_FIELDS.has(key) || key.startsWith('classification_');
const allowLocalOnlyAuthorFrontmatter = (config) => config?.local_only_author_frontmatter === true;
const has = (data, key) => Object.hasOwn(data, key);
const within = (relativePath, root) => relativePath === root || relativePath.startsWith(`${root}/`);

export async function canonicalVaultRoot(vaultRoot) {
  return realpath(path.resolve(vaultRoot));
}

const vaultKey = (canonicalRoot) => createHash('sha256').update(canonicalRoot).digest('hex');

// One record per pid so a foreground process cannot replace or delete the launchd worker's stamp.
export function participantPath(canonicalRoot, { lockRoot, pid = process.pid } = {}) {
  return path.join(lockRoot ?? defaultLockRoot(), 'participants', vaultKey(canonicalRoot), `${pid}.json`);
}

// Darwin caps UNIX socket paths near 104 bytes, which the stamp directory can exceed.
// The endpoint therefore lives in a fixed per-uid directory, independent of $HOME and
// $TMPDIR, and is named after the vault hash plus the pid.
function participantRuntimeRoot() {
  const uid = process.getuid?.();
  if (process.platform === 'win32' || !Number.isInteger(uid)) return null;
  return path.join('/tmp', `obsidian-automation-${uid}`);
}

export function participantSocketPath(canonicalRoot, { pid = process.pid, socketRoot } = {}) {
  const root = socketRoot ?? participantRuntimeRoot();
  if (!root) fail('participant_proof_unsupported', `no local socket endpoint on ${process.platform}`);
  return path.join(root, `v-${vaultKey(canonicalRoot).slice(0, 16)}-${pid}.sock`);
}

async function ensureRuntimeDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await lstat(directory);
  if (!stats.isDirectory()) fail('participant_proof_unsafe', `${directory} is not a real directory`);
  if (stats.uid !== process.getuid()) fail('participant_proof_unsafe', `${directory} belongs to uid ${stats.uid}`);
  if ((stats.mode & 0o077) !== 0) fail('participant_proof_unsafe', `${directory} is reachable by other users`);
}

// A listener started here answers a random challenge with an HMAC of the in-memory
// token. The token never leaves this process except inside its own 0600 stamp, so a
// stamp that outlives its process cannot answer and fails closed.
function proofServer(token, stamp) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.setTimeout(PROOF_TIMEOUT_MS, () => socket.destroy());
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline === -1) {
        if (buffered.length > 256) socket.destroy();
        return;
      }
      const challenge = buffered.slice(0, newline).trim();
      if (!CHALLENGE.test(challenge)) {
        socket.destroy();
        return;
      }
      socket.end(`${JSON.stringify({
        pid: stamp.pid,
        started_at: stamp.started_at,
        proof: createHmac('sha256', token).update(challenge).digest('hex'),
      })}\n`);
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });
  return { server, sockets };
}

function listenServer(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.removeListener('error', onError);
      // The endpoint must not by itself keep a foreground CLI alive.
      server.unref();
      resolve(server);
    });
  });
}

const participantServers = new Map();

async function bindProofServer(socketPath, token, stamp, depth = 0) {
  const entry = proofServer(token, stamp);
  try {
    await listenServer(entry.server, socketPath);
  } catch (error) {
    if (entry.server.listening) entry.server.close();
    if (error.code !== 'EADDRINUSE') throw error;
    if (depth >= 1) fail('participant_proof_busy', socketPath);
    return replaceStaleSocket(socketPath, token, stamp, depth + 1);
  }
  participantServers.set(socketPath, entry);
  return entry;
}

async function replaceStaleSocket(socketPath, token, stamp, depth) {
  const probe = await probeParticipantSocket(socketPath);
  // Anything already accepting connections owns the path, whether or not it speaks
  // the proof protocol, so it is never deleted.
  if (probe.connected) fail('participant_proof_busy', socketPath);
  let stats;
  try {
    stats = await lstat(socketPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return bindProofServer(socketPath, token, stamp, depth);
  }
  if (!stats.isSocket()) fail('participant_proof_unsafe', `${socketPath} is not a socket`);
  await rm(socketPath, { force: true });
  return bindProofServer(socketPath, token, stamp, depth);
}

export async function stopParticipantServer(socketPath) {
  const entry = participantServers.get(socketPath);
  if (!entry) return false;
  participantServers.delete(socketPath);
  for (const socket of entry.sockets) socket.destroy();
  await new Promise((resolve) => entry.server.close(resolve));
  await rm(socketPath, { force: true });
  return true;
}

function probeParticipantSocket(socketPath, { challenge = randomBytes(32).toString('hex'), timeoutMs = PROOF_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    let buffered = '';
    let connected = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ connected, ...result });
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish({ ok: false, reason: 'timeout' }));
    socket.once('connect', () => {
      connected = true;
      socket.write(`${challenge}\n`);
    });
    socket.on('data', (chunk) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline === -1) {
        if (buffered.length > 4096) finish({ ok: false, reason: 'oversized_proof' });
        return;
      }
      let reply;
      try {
        reply = JSON.parse(buffered.slice(0, newline));
      } catch {
        finish({ ok: false, reason: 'invalid_proof' });
        return;
      }
      finish({ ok: true, reply });
    });
    socket.once('error', (error) => finish({ ok: false, reason: error.code ?? 'socket_error' }));
    socket.once('close', () => finish({ ok: false, reason: 'closed' }));
  });
}

export async function writeWorkerParticipant({
  vaultRoot,
  pid = process.pid,
  now = Date.now(),
  uptime = process.uptime(),
  lockRoot,
  socketRoot,
}) {
  const canonical = await canonicalVaultRoot(vaultRoot);
  const file = participantPath(canonical, { lockRoot, pid });
  const socketPath = participantSocketPath(canonical, { pid, socketRoot });
  const token = randomBytes(32).toString('hex');
  const stamp = {
    protocol: PARTICIPANT_PROTOCOL,
    pid,
    host: hostname(),
    vault: canonical,
    started_at: new Date(now - uptime * 1_000).toISOString(),
    socket: socketPath,
    proof_token: token,
  };
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await ensureRuntimeDirectory(path.dirname(socketPath));
  await stopParticipantServer(socketPath);
  await bindProofServer(socketPath, token, stamp);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    // The stamp becomes visible only once the endpoint answers, so a readable stamp
    // is never mistaken for a live participant.
    await writeFile(temporary, `${JSON.stringify(stamp)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await stopParticipantServer(socketPath).catch(() => {});
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}

export async function readWorkerParticipant(vaultRoot, { lockRoot, pid = process.pid } = {}) {
  const canonical = await canonicalVaultRoot(vaultRoot);
  try {
    const value = JSON.parse(await readFile(participantPath(canonical, { lockRoot, pid }), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export async function clearWorkerParticipant({
  vaultRoot,
  pid = process.pid,
  lockRoot,
  socketRoot,
}) {
  const canonical = await canonicalVaultRoot(vaultRoot);
  const file = participantPath(canonical, { lockRoot, pid });
  const stamp = await readWorkerParticipant(canonical, { lockRoot, pid });
  if (stamp?.pid !== pid) return false;
  // Close the endpoint first so no stamp is accepted while its proof is gone.
  await stopParticipantServer(participantSocketPath(canonical, { pid, socketRoot }));
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function readWorkerService({ uid = process.getuid?.(), run = runCommand, serviceLabel = SERVICE_LABEL } = {}) {
  try {
    const { stdout } = await run('launchctl', ['print', `gui/${uid}/${serviceLabel}`], { timeoutMs: 10_000 });
    const pid = /^\s*pid = (\d+)\s*$/mu.exec(stdout)?.[1];
    return { loaded: true, pid: pid ? Number(pid) : null };
  } catch (error) {
    if (/could not find service|service not found|no such process/iu.test(error?.stderr ?? '')) {
      return { loaded: false, pid: null };
    }
    fail('worker_state_unknown', error?.code ?? 'launchctl_print_failed');
  }
}

export async function checkWorkerActivation({
  vaultRoot,
  config,
  stateRoot,
  home = homedir(),
  serviceLabel,
  service = readWorkerService,
  run = runCommand,
  participant = readWorkerParticipant,
  now = Date.now(),
  socketRoot,
  probeTimeoutMs = PROOF_TIMEOUT_MS,
  retryDelayMs = PROOF_RETRY_DELAY_MS,
  maxTimeoutRetries = PROOF_TIMEOUT_RETRIES,
}) {
  const canonical = await canonicalVaultRoot(vaultRoot);
  const label = serviceLabel ?? await workerServiceLabel({ config, stateRoot, home });
  await assertNoOrphanWorkers({ config, home, run });
  const labels = label === SERVICE_LABEL ? [label] : [label, SERVICE_LABEL];
  let active = null;
  for (const candidate of labels) {
    const state = await service({ serviceLabel: candidate, run });
    if (!state.loaded) continue;
    let workerVault = canonical;
    if (candidate === SERVICE_LABEL && label !== SERVICE_LABEL) {
      try {
        const saved = JSON.parse(await readFile(path.join(home, 'Library', 'Application Support', 'ObsidianAutomation', 'config.json'), 'utf8'));
        if (typeof saved.vault_path === 'string' && path.isAbsolute(saved.vault_path)) workerVault = await realpath(saved.vault_path);
      } catch { /* Unknown default identity must still pass proof for this vault. */ }
    }
    if (!Number.isInteger(state.pid) || state.pid <= 0) {
      fail('worker_state_unknown', 'launchd runs the worker without a readable pid');
    }
    const stamp = await participant(workerVault, { pid: state.pid });
    if (!stamp) fail('unprotected_writer', `worker pid ${state.pid} has no participation stamp`);
    if (stamp.protocol !== PARTICIPANT_PROTOCOL) fail('unprotected_writer', `worker pid ${state.pid} uses protocol ${stamp.protocol}`);
    if (stamp.pid !== state.pid) fail('unprotected_writer', `participation stamp names pid ${stamp.pid}, launchd runs ${state.pid}`);
    if (stamp.vault !== workerVault) fail('unprotected_writer', `participation stamp names ${stamp.vault}, not ${workerVault}`);
    const started = Date.parse(stamp.started_at);
    if (!Number.isFinite(started)) fail('unprotected_writer', 'participation stamp has no valid start time');
    if (started > now + 300_000) fail('unprotected_writer', 'participation stamp is in the future');
    const proof = await verifyParticipationProof(workerVault, stamp, state.pid, socketRoot, {
      probeTimeoutMs,
      retryDelayMs,
      maxTimeoutRetries,
    });
    if (workerVault === canonical) active = { active: true, canonical, pid: state.pid, proof };
  }
  return active ?? { active: false, canonical, pid: null };
}

// A stamp alone cannot prove the pid still runs the worker, because pids are reused.
// Only an endpoint answering a fresh challenge with the stamp's token does.
async function verifyParticipationProof(
  canonical,
  stamp,
  pid,
  socketRoot,
  {
    probeTimeoutMs = PROOF_TIMEOUT_MS,
    retryDelayMs = PROOF_RETRY_DELAY_MS,
    maxTimeoutRetries = PROOF_TIMEOUT_RETRIES,
  } = {},
) {
  const socketPath = participantSocketPath(canonical, { pid, socketRoot });
  if (stamp.socket !== socketPath) {
    fail('unprotected_writer', `participation stamp names endpoint ${stamp.socket}, not ${socketPath}`);
  }
  if (typeof stamp.proof_token !== 'string' || !PROOF_TOKEN.test(stamp.proof_token)) {
    fail('unprotected_writer', `worker pid ${pid} has no participation proof token`);
  }
  let probe = null;
  let challenge = '';
  for (let attempt = 0; attempt <= maxTimeoutRetries; attempt += 1) {
    challenge = randomBytes(32).toString('hex');
    probe = await probeParticipantSocket(socketPath, { challenge, timeoutMs: probeTimeoutMs });
    if (probe.ok || probe.reason !== 'timeout' || attempt === maxTimeoutRetries) break;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
  }
  if (!probe.ok) {
    fail('unprotected_writer', `worker pid ${pid} has no live participation endpoint (${probe.reason})`);
  }
  const reply = probe.reply;
  if (!reply || typeof reply !== 'object') fail('unprotected_writer', `worker pid ${pid} sent an unreadable proof`);
  if (reply.pid !== pid) fail('unprotected_writer', `proof names pid ${reply.pid}, launchd runs ${pid}`);
  if (reply.started_at !== stamp.started_at) {
    fail('unprotected_writer', `proof start time ${reply.started_at} is not ${stamp.started_at}`);
  }
  const expected = Buffer.from(createHmac('sha256', stamp.proof_token).update(challenge).digest('hex'), 'hex');
  const supplied = typeof reply.proof === 'string' && /^[0-9a-f]{64}$/u.test(reply.proof)
    ? Buffer.from(reply.proof, 'hex')
    : null;
  if (!supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    fail('unprotected_writer', `worker pid ${pid} failed the participation challenge`);
  }
  return 'live';
}

export function assertCanonicalSource(source) {
  if (typeof source !== 'string' || !source || source !== source.trim()) fail('invalid_source');
  let url;
  try {
    url = new URL(source);
  } catch {
    fail('invalid_source', source);
  }
  if (!['http:', 'https:'].includes(url.protocol)) fail('invalid_source', url.protocol);
  if (url.username || url.password) fail('invalid_source', 'credentials in source URL');
  if (url.hash) fail('invalid_source', 'fragment in source URL');
  return source;
}

function sourceIdentity(source) {
  if (typeof source !== 'string') return null;
  try {
    const url = new URL(source);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return canonicalSourceIdentity(source);
  } catch {
    return null;
  }
}

export function assertManagedPath(config, relativePath, { roots } = {}) {
  const allowed = roots ?? [config.paths.inbox, config.paths.notes, config.paths.review];
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) {
    fail('invalid_path', String(relativePath));
  }
  if (relativePath.includes('\\') || relativePath.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    fail('invalid_path', relativePath);
  }
  if (!relativePath.toLocaleLowerCase().endsWith('.md')) fail('invalid_path', 'note path must end in .md');
  if (!allowed.some((root) => within(relativePath, root))) fail('path_outside_managed_roots', relativePath);
  return relativePath;
}

export async function readNoteFile(filePath) {
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') fail('file_missing', filePath);
    throw error;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail('invalid_encoding', filePath);
  }
}

const toPosix = (value) => value.split(path.sep).join('/');

async function assertNoSymlinkPath(vaultRoot, relativePath) {
  const root = await realpath(path.resolve(vaultRoot));
  let current = root;
  for (const segment of relativePath.split('/')) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      fail('symlink_not_supported', `${relativePath} traverses the symbolic link ${current}`);
    }
  }
}

// Scanning reads whatever names the vault already holds, including names the mutation
// path rejects, for example `Research [2026].md`. It still refuses traversal and every
// symbolic link, so a scan cannot leave the vault or follow an alias. Writes keep using
// resolveSafeVaultPath.
async function scanPath(vaultRoot, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) {
    fail('invalid_path', relativePath);
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\0'))) {
    fail('invalid_path', relativePath);
  }
  await assertNoSymlinkPath(vaultRoot, relativePath);
  const root = await realpath(path.resolve(vaultRoot));
  const candidate = path.resolve(root, ...segments);
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('invalid_path', relativePath);
  }
  return candidate;
}

async function walkNotes(vaultRoot, roots) {
  const root = await realpath(path.resolve(vaultRoot));
  const found = [];
  for (const relativeRoot of roots) {
    await assertNoSymlinkPath(vaultRoot, relativeRoot);
    const start = await scanPath(vaultRoot, relativeRoot);
    const stack = [start];
    while (stack.length) {
      const directory = stack.pop();
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          // A skipped symlink can hide a note with the same source, so the scan cannot claim uniqueness.
          fail('symlink_not_supported', `managed roots cannot contain the symbolic link ${toPosix(path.relative(root, absolute))}`);
        }
        if (entry.isDirectory()) stack.push(absolute);
        else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
          found.push(toPosix(path.relative(root, absolute)));
        }
      }
    }
  }
  return [...new Set(found)];
}

// Local-only duplicate detection is scoped to the configured root that contains
// the target, so bytes in another managed root remain outside this contract.
async function rejectDuplicateLocalOnlyContent({ config, relativePath, content, roots }) {
  const scopeRoot = roots.find((root) => within(relativePath, root));
  if (!scopeRoot) fail('invalid_path', relativePath);
  const expected = Buffer.from(content, 'utf8');
  const vaultRoot = await realpath(path.resolve(config.vault_path));
  const root = await scanPath(config.vault_path, scopeRoot);
  let targetIdentity = null;
  try {
    const target = await lstat(path.resolve(vaultRoot, ...relativePath.split('/')));
    if (target.isFile() && target.nlink === 1) targetIdentity = { dev: target.dev, ino: target.ino };
  } catch (error) {
    if (error.code !== 'ENOENT') fail('duplicate_scan_unreadable');
  }
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    fail('duplicate_scan_unreadable');
  }
  if (rootInfo.isSymbolicLink()) fail('symlink_not_supported');
  if (!rootInfo.isDirectory()) fail('duplicate_scan_unsafe');
  const stack = [root];
  while (stack.length) {
    const directory = stack.pop();
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      fail('duplicate_scan_unreadable');
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = toPosix(path.relative(vaultRoot, absolute));
      let info;
      try {
        info = await lstat(absolute);
      } catch {
        fail('duplicate_scan_unreadable');
      }
      if (info.isSymbolicLink()) fail('symlink_not_supported');
      if (info.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!info.isFile()) fail('duplicate_scan_unsafe');
      const isTarget = targetIdentity !== null && info.dev === targetIdentity.dev && info.ino === targetIdentity.ino;
      if (!entry.name.toLocaleLowerCase().endsWith('.md') || isTarget || relative === relativePath || info.size !== expected.length) continue;
      let handle;
      try {
        handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = await handle.stat();
        if (!opened.isFile()) fail('duplicate_scan_unsafe');
        if (opened.size !== expected.length) continue;
        const bytes = await handle.readFile();
        if (bytes.length !== opened.size) fail('duplicate_scan_unreadable');
        if (bytes.equals(expected)) fail('duplicate_content');
      } catch (error) {
        if (error instanceof NoteCommandError) throw error;
        if (error?.code === 'ELOOP') fail('symlink_not_supported');
        fail('duplicate_scan_unreadable');
      } finally {
        if (handle) await handle.close().catch(() => {});
      }
    }
  }
}

// A few vault notes hold a colon inside an unrelated scalar, usually
// `source_title: 기사: 부제`, so YAML rejects the whole block and the source scan
// stalls on every note. This recognizer reads `source` only when the block is
// provably a flat one-line mapping: zero indentation, unique keys, every value closed
// on its own line, and one bare http(s) literal. Anything it cannot bound returns null,
// which the caller reports as source_unverifiable instead of guessing.
const FLAT_FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const FLAT_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/u;
const OPEN_SCALAR = /^(?:[|>!&*?]|#)/u;
const LITERAL_SOURCE = /^https?:\/\/[^\s"'<>\\^`{}|]+$/u;

function closedValue(value) {
  let single = false;
  let double = false;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (single) {
      if (char === "'") single = false;
      continue;
    }
    if (double) {
      if (char === '\\') index += 1;
      else if (char === '"') double = false;
      continue;
    }
    if (char === "'") single = true;
    else if (char === '"') double = true;
    else if (char === '[') square += 1;
    else if (char === ']') square -= 1;
    else if (char === '{') curly += 1;
    else if (char === '}') curly -= 1;
    if (square < 0 || curly < 0) return false;
  }
  return !single && !double && square === 0 && curly === 0;
}

function flatFrontmatterSource(text) {
  const match = FLAT_FRONTMATTER.exec(text);
  if (!match) return null;
  const keys = new Set();
  let found = null;
  for (const line of match[1].split('\n')) {
    const content = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!content.trim() || /^[ \t]*#/u.test(content)) continue;
    if (/^[ \t]/u.test(content)) return null;
    const pair = FLAT_KEY.exec(content);
    if (!pair) return null;
    const key = pair[1];
    const value = (pair[2] ?? '').trim();
    if (keys.has(key)) return null;
    keys.add(key);
    if (OPEN_SCALAR.test(value) || !closedValue(value)) return null;
    if (key !== 'source') continue;
    if (!LITERAL_SOURCE.test(value)) return null;
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null;
    found = value;
  }
  // A bounded block without a source line provably declares no source; null stays
  // reserved for structures this recognizer refuses to read.
  return found ?? undefined;
}

function declaredSource(text, relativePath) {
  try {
    return parseNote(text).data.source;
  } catch (error) {
    if (error?.code !== 'invalid_yaml') throw error;
    const salvaged = flatFrontmatterSource(text);
    if (salvaged === null) fail('source_unverifiable', `${relativePath}: ${error.message}`);
    return salvaged;
  }
}

export async function findSourceMatches({ config, source, walk = walkNotes }) {
  const matches = [];
  const identity = sourceIdentity(source);
  for (const relativePath of await walk(config.vault_path, [
    config.paths.inbox, config.paths.notes, config.paths.review,
  ])) {
    let text;
    try {
      text = await readNoteFile(await scanPath(config.vault_path, relativePath));
    } catch (error) {
      if (error.code === 'file_missing') continue;
      throw error;
    }
    if (identity !== null && sourceIdentity(declaredSource(text, relativePath)) === identity) matches.push(relativePath);
  }
  return matches.sort();
}

function requireSingleMatch(matches, relativePath) {
  if (matches.length === 0) fail('source_missing', relativePath);
  if (matches.length > 1) fail('source_ambiguous', matches.join(', '));
  if (matches[0] !== relativePath) fail('source_moved', matches[0]);
}

const HTML_IMAGE = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;

const isEscaped = (text, index) => {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
};

const unescapeMarkdown = (value) => value.replace(/\\([^\n])/gu, '$1');
const normalizeLabel = (value) => value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();

function commentMask(text) {
  const mask = new Uint8Array(text.length);
  for (const [open, close] of [['<!--', '-->'], ['%%', '%%']]) {
    let index = 0;
    while (index < text.length) {
      const start = text.indexOf(open, index);
      if (start === -1) break;
      if (isEscaped(text, start)) {
        index = start + open.length;
        continue;
      }
      const end = text.indexOf(close, start + open.length);
      if (end === -1) break;
      mask.fill(1, start, end + close.length);
      index = end + close.length;
    }
  }
  return mask;
}

function contentMask(text) {
  const mask = commentMask(text);
  let offset = 0;
  let fence = null;
  for (const line of text.split('\n')) {
    const lineEnd = offset + line.length;
    const opener = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      mask.fill(1, offset, lineEnd);
      if (opener && opener[1][0] === fence[0] && opener[1].length >= fence.length) fence = null;
      offset = lineEnd + 1;
      continue;
    }
    if (!mask[offset] && opener) {
      fence = opener[1];
      mask.fill(1, offset, lineEnd);
      offset = lineEnd + 1;
      continue;
    }
    let index = 0;
    while (index < line.length) {
      if (line[index] !== '`' || mask[offset + index]) {
        index += 1;
        continue;
      }
      let run = 0;
      while (line[index + run] === '`') run += 1;
      let scan = index + run;
      let close = -1;
      while (scan < line.length) {
        if (line[scan] !== '`') {
          scan += 1;
          continue;
        }
        let closing = 0;
        while (line[scan + closing] === '`') closing += 1;
        if (closing === run) {
          close = scan;
          break;
        }
        scan += closing;
      }
      if (close === -1) {
        index += run;
        continue;
      }
      mask.fill(1, offset + index, offset + close + run);
      index = close + run;
    }
    offset = lineEnd + 1;
  }
  return mask;
}

function readDestination(text, start) {
  let index = start;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1;
  if (text[index] === '<') {
    const begin = index + 1;
    index = begin;
    while (index < text.length && (text[index] !== '>' || isEscaped(text, index))) {
      if (text[index] === '\n' || text[index] === '\r') return null;
      index += 1;
    }
    if (index >= text.length) return null;
    const dest = unescapeMarkdown(text.slice(begin, index)).trim();
    return dest ? { dest, end: index + 1, terminated: true } : null;
  }
  const begin = index;
  let depth = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (char === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ')') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (char === '\n' || char === '\r') break;
    index += 1;
  }
  const raw = text.slice(begin, index).trim();
  const titled = /^(.*?)[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\([^()]*\))$/u.exec(raw);
  const dest = unescapeMarkdown(titled ? titled[1] : raw).trim();
  if (!dest) return null;
  return { dest, end: index, terminated: index < text.length && text[index] === ')' };
}

function readBracketed(text, openIndex) {
  let index = openIndex + 1;
  let depth = 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (char === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ']') {
      depth -= 1;
      if (depth === 0) return { content: text.slice(openIndex + 1, index), end: index + 1 };
    }
    index += 1;
  }
  return null;
}

function referenceDefinitions(text, mask) {
  const definitions = new Map();
  let offset = 0;
  for (const line of text.split('\n')) {
    const match = mask[offset] ? null : /^ {0,3}\[([^\]\n]+)\]:[ \t]*(.*)$/u.exec(line);
    if (match) {
      const destination = readDestination(match[2], 0);
      const label = normalizeLabel(match[1]);
      // Markdown resolves a label to its first definition, so a later line cannot be
      // assumed to change what an image points at.
      if (destination && !definitions.has(label)) definitions.set(label, destination.dest);
    }
    offset += line.length + 1;
  }
  return definitions;
}

function readImage(text, bangIndex, definitions) {
  let index = bangIndex + 1;
  if (text[index + 1] === '[') {
    const close = text.indexOf(']]', index + 2);
    if (close === -1) return { error: 'unterminated wiki embed' };
    const inner = text.slice(index + 2, close);
    if (/[\[\n\r]/u.test(inner)) return { error: 'malformed wiki embed' };
    const target = inner.split('|')[0].trim();
    return target ? { target, end: close + 2 } : { error: 'empty wiki embed target' };
  }
  const alt = readBracketed(text, index);
  if (!alt) return { error: 'unterminated image description' };
  index = alt.end;
  if (text[index] === '(') {
    const destination = readDestination(text, index + 1);
    if (!destination) return { error: 'unreadable image destination' };
    if (!destination.terminated) return { error: 'unterminated image destination' };
    return { target: destination.dest, end: destination.end + 1 };
  }
  let label = alt.content.trim();
  if (text[index] === '[') {
    const reference = readBracketed(text, index);
    if (!reference) return { error: 'unterminated image reference' };
    label = reference.content.trim() || label;
    index = reference.end;
  }
  if (!label) return { error: 'image reference without a label' };
  const resolved = definitions.get(normalizeLabel(label));
  if (!resolved) return { error: `unresolved image reference [${label}]` };
  return { target: resolved, end: index };
}

function imageReferences(body) {
  const mask = contentMask(body);
  const definitions = referenceDefinitions(body, mask);
  const targets = new Map();
  const unverifiable = [];
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] !== '!' || body[index + 1] !== '[' || mask[index] || isEscaped(body, index)) continue;
    const image = readImage(body, index, definitions);
    if (!image || image.error) {
      unverifiable.push(image?.error ?? 'unreadable image syntax');
      continue;
    }
    targets.set(image.target, (targets.get(image.target) ?? 0) + 1);
    index = image.end - 1;
  }
  for (const match of body.matchAll(HTML_IMAGE)) {
    if (mask[match.index]) continue;
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (target) targets.set(target, (targets.get(target) ?? 0) + 1);
  }
  return { targets, unverifiable };
}

function checkAttachments(originalBody, replacementBody) {
  const original = imageReferences(originalBody);
  const replacement = imageReferences(replacementBody);
  if (original.unverifiable.length) fail('attachment_unverifiable', original.unverifiable[0]);
  if (replacement.unverifiable.length) fail('attachment_unverifiable', replacement.unverifiable[0]);
  for (const [target, count] of original.targets) {
    if ((replacement.targets.get(target) ?? 0) < count) fail('attachment_removed', target);
  }
}

function checkDiagramSubset(original, replacement) {
  if (!Array.isArray(original)) return;
  if (!Array.isArray(replacement)) fail('attachment_removed', 'diagrams');
  const retained = new Set(replacement);
  for (const entry of original) {
    if (!retained.has(entry)) fail('attachment_removed', String(entry));
  }
}

export function planUpdate({ originalText, replacementText, relativePath, source, config, localOnly = false }) {
  const original = validateNote(originalText, { maxBytes: config.max_note_bytes });
  const replacement = validateNote(replacementText, { maxBytes: config.max_note_bytes });

  // The file on disk must receive exactly the bytes the pipeline prepared and validated.
  // Adding a BOM the replacement does not carry would write bytes nobody approved, and
  // dropping the original BOM would rewrite the note's encoding, so a mismatch stops here.
  if (original.bom !== replacement.bom) fail('bom_mismatch', relativePath);
  if (localOnly && replacement.data.local_only !== true) fail('local_only_required', relativePath);
  if (!localOnly && sourceIdentity(original.data.source) !== sourceIdentity(source)) {
    fail('source_mismatch', relativePath);
  }
  if (replacement.data.source !== original.data.source) fail('source_changed', relativePath);
  if (has(original.data, 'created') !== has(replacement.data, 'created')) fail('created_changed', relativePath);
  if (has(original.data, 'created') && !isDeepStrictEqual(original.data.created, replacement.data.created)) {
    fail('created_changed', relativePath);
  }

  if (!(localOnly && allowLocalOnlyAuthorFrontmatter(config))) {
    for (const [key, value] of Object.entries(original.data)) {
      if (AROUS_RESEARCH_FIELDS.has(key)) continue;
      if (!has(replacement.data, key)) fail(automationField(key) ? 'automation_field_removed' : 'field_removed', key);
      if (!isDeepStrictEqual(replacement.data[key], value)) {
        fail(automationField(key) ? 'automation_field_changed' : 'field_changed', key);
      }
    }
    for (const key of Object.keys(replacement.data)) {
      if (!has(original.data, key) && automationField(key)) fail('automation_field_added', key);
    }
  }

  checkDiagramSubset(original.data.diagrams, replacement.data.diagrams);
  checkAttachments(original.body, replacement.body);
  if (Buffer.byteLength(replacementText) > config.max_note_bytes) fail('note_too_large', relativePath);
  return replacementText;
}

export function planPublish({ replacementText, relativePath, source, config }) {
  const note = validateNote(replacementText, { maxBytes: config.max_note_bytes });
  if (!has(note.data, 'source')) fail('source_missing', relativePath);
  if (note.data.source !== source) fail('source_mismatch', relativePath);
  if (!has(note.data, 'created')) fail('created_missing', relativePath);
  for (const key of Object.keys(note.data)) {
    if (automationField(key)) fail('automation_field_added', key);
  }
  if (has(note.data, 'diagrams') && !Array.isArray(note.data.diagrams)) fail('invalid_diagrams', relativePath);
  return replacementText;
}

export function planReviewRetry({ text, relativePath, source, config }) {
  if (!within(relativePath, config.paths.review)) fail('retry_not_in_review', relativePath);
  const note = validateNote(text, { maxBytes: config.max_note_bytes });
  const data = note.data;
  const ineligible = (reason) => fail('retry_not_eligible', reason);

  if (data.generated_by !== 'arous-obsidian') ineligible('generated_by');
  if (sourceIdentity(data.source) !== sourceIdentity(source)) ineligible('source');
  if (data.classification_status !== 'review') ineligible('classification_status');
  if (data.classification_locked === true) ineligible('classification_locked');
  if (data.classification_attempts !== 3) ineligible('classification_attempts');
  if (has(data, 'arous_retry_count')) ineligible('arous_retry_count');
  if (data.classification_reason !== RETRY_REASON) ineligible('classification_reason');
  if (typeof data.classification_error !== 'string' || !RETRY_ERROR.test(data.classification_error)) {
    ineligible('classification_error');
  }
  if (typeof data.content_hash !== 'string' || data.content_hash !== contentHash(text)) ineligible('content_hash');

  return text;
}

async function noteText(vaultRoot, relativePath) {
  const filePath = await managedNotePath(vaultRoot, relativePath);
  try {
    return { filePath, text: await readNoteFile(filePath) };
  } catch (error) {
    if (error.code === 'file_missing') fail('target_missing', relativePath);
    throw error;
  }
}

async function managedNotePath(vaultRoot, relativePath) {
  let filePath;
  try {
    filePath = await resolveSafeVaultPath(vaultRoot, relativePath);
  } catch (error) {
    if (error.code === 'unsafe_path') fail('invalid_path', relativePath);
    throw error;
  }
  await assertNoSymlinkPath(vaultRoot, relativePath);
  return filePath;
}

async function currentNoteText({ config, relativePath, source, walk }) {
  let located = null;
  try {
    located = await noteText(config.vault_path, relativePath);
  } catch (error) {
    if (error.code !== 'target_missing') throw error;
  }
  if (!located) {
    requireSingleMatch(await findSourceMatches({ config, source, walk }), relativePath);
    fail('target_missing', relativePath);
  }
  return located.text;
}

export async function runNoteRepairFrontmatter({
  config, stateRoot, relativePath, expectedSha256, quoteField, dryRun = true,
  apply = applyTransaction, activation = checkWorkerActivation, home, lockRoot,
}) {
  assertManagedPath(config, relativePath);
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedSha256)) fail('invalid_expected_sha256');
  const original = (await noteText(config.vault_path, relativePath)).text;
  if (createHash('sha256').update(original).digest('hex') !== expectedSha256) fail('stale_transaction', relativePath);
  const repaired = planFrontmatterRepair(original, { field: quoteField, maxBytes: config.max_note_bytes });
  const result = {
    status: 'dry-run', path: relativePath, field: quoteField,
    before_sha256: expectedSha256,
    after_sha256: createHash('sha256').update(repaired).digest('hex'),
    classification_input: 'held',
  };
  if (dryRun) return result;
  await activation({ vaultRoot: config.vault_path, config, stateRoot, home });
  const validate = async () => {
    assertManagedPath(config, relativePath);
    const current = (await noteText(config.vault_path, relativePath)).text;
    if (current !== original) fail('stale_transaction', relativePath);
    planFrontmatterRepair(current, { field: quoteField, maxBytes: config.max_note_bytes });
  };
  const transactionId = await apply({
    vaultRoot: config.vault_path, stateRoot, lockRoot,
    writes: new Map([[relativePath, repaired]]),
    expected: new Map([[relativePath, original]]), validate,
  });
  return { ...result, status: 'repaired', transaction_id: transactionId };
}

async function assertPinnedConfigState({
  stateRoot,
  home,
  config,
  expectedConfigSha256,
  expectedVaultRoot,
}) {
  if (expectedVaultRoot === undefined && expectedConfigSha256 === undefined) return;
  let actualVault;
  try {
    actualVault = await canonicalVaultRoot(config.vault_path);
  } catch {
    fail('config_mismatch');
  }
  if (expectedVaultRoot !== undefined) {
    let wantedVault;
    try {
      wantedVault = await canonicalVaultRoot(expectedVaultRoot);
    } catch {
      fail('config_mismatch');
    }
    if (actualVault !== wantedVault) fail('config_mismatch');
  }
  if (expectedConfigSha256 !== undefined) {
    const file = configPath({ home, stateRoot });
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile()) fail('config_mismatch');
      const bytes = await handle.readFile();
      if (bytes.length !== info.size) fail('config_mismatch');
      if (createHash('sha256').update(bytes).digest('hex') !== expectedConfigSha256) fail('config_mismatch');
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (typeof parsed?.vault_path !== 'string' || !path.isAbsolute(parsed.vault_path)) fail('config_mismatch');
      if (await canonicalVaultRoot(parsed.vault_path) !== actualVault) fail('config_mismatch');
    } catch (error) {
      if (error instanceof NoteCommandError) throw error;
      fail('config_mismatch');
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
}

export async function runNoteUpdate({
  config,
  stateRoot,
  relativePath,
  source,
  expectedText,
  replacementText,
  localOnly = false,
  walk = walkNotes,
  apply = applyTransaction,
  activation = checkWorkerActivation,
  home,
  lockRoot,
}) {
  if (localOnly) {
    if (source !== undefined) fail('source_local_only_conflict');
    const localOnlyRoots = [config.paths.inbox, config.paths.notes, config.paths.review, 'LORE'];
    assertManagedPath(config, relativePath, { roots: localOnlyRoots });
    const planned = planUpdate({ originalText: expectedText, replacementText, relativePath, source, config, localOnly: true });
    await activation({ vaultRoot: config.vault_path, config, stateRoot, home });
    const validate = async ({ writes } = {}) => {
      const current = (await noteText(config.vault_path, relativePath)).text;
      if (current !== expectedText) fail('stale_transaction', relativePath);
      const content = writes instanceof Map && writes.has(relativePath) ? writes.get(relativePath) : planned;
      planUpdate({ originalText: current, replacementText: content, relativePath, source, config, localOnly: true });
      await rejectDuplicateLocalOnlyContent({ config, relativePath, content, roots: localOnlyRoots });
    };
    const transactionId = await apply({
      vaultRoot: config.vault_path,
      stateRoot,
      writes: new Map([[relativePath, planned]]),
      expected: new Map([[relativePath, expectedText]]),
      validate,
      ...(lockRoot !== undefined ? { lockRoot } : {}),
    });
    return { status: 'updated', path: relativePath, local_only: true, transaction_id: transactionId, classification_input: 'local_only' };
  }
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath);
  const planned = planUpdate({ originalText: expectedText, replacementText, relativePath, source, config });
  await activation({ vaultRoot: config.vault_path, config, stateRoot, home });

  const text = await currentNoteText({ config, relativePath, source, walk });
  const priorCandidate = await readPublicInput({ config, stateRoot, relativePath });
  const priorQueuePublishId = priorCandidate?.publish_id ?? null;
  const continuesPublishedInput = priorCandidate && sourceIdentity(priorCandidate.source) === sourceIdentity(source)
    && priorCandidate.sha256 === createHash('sha256').update(expectedText).digest('hex');
  if (text !== expectedText) fail('stale_transaction', 'expected file does not match the note on disk');

  const validate = async () => {
    const current = await currentNoteText({ config, relativePath, source, walk });
    if (current !== expectedText) fail('stale_transaction', 'note changed while waiting for the vault lock');
    if (planUpdate({ originalText: current, replacementText, relativePath, source, config }) !== planned) {
      fail('stale_transaction', 'planned replacement changed while waiting for the vault lock');
    }
    requireSingleMatch(await findSourceMatches({ config, source, walk }), relativePath);
  };
  const canonical = await canonicalVaultRoot(config.vault_path);
  const vaultId = vaultKey(canonical);
  const metadata = continuesPublishedInput && isQueueablePublicSource(priorCandidate.source) ? {
    classification_authorized: {
      vault_id: vaultId,
      path: relativePath,
      source: priorCandidate.source,
      sha256: createHash('sha256').update(planned).digest('hex'),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    },
  } : null;

  let classificationInput = 'held';
  let queuedRecord = null;
  let afterCommitCalled = false;
  const enqueueAfterCommit = async (txId, { fallback = false } = {}) => {
    if (!continuesPublishedInput) return;
    try {
      queuedRecord = await enqueueAndSyncLedger({
        config,
        stateRoot,
        relativePath,
        source: priorCandidate.source,
        text: planned,
        publishTransactionId: txId,
        ...(fallback ? { expectedPreviousPublishId: priorQueuePublishId } : {}),
        verifyDiskBytes: true,
      });
      if (queuedRecord) classificationInput = 'queued';
    } catch {
      classificationInput = 'queue_failed';
    }
  };

  const transactionId = await apply({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[relativePath, planned]]),
    expected: new Map([[relativePath, expectedText]]),
    validate,
    metadata,
    ...(lockRoot !== undefined ? { lockRoot } : {}),
    afterCommit: async ({ transactionId: txId }) => {
      afterCommitCalled = true;
      await enqueueAfterCommit(txId, { fallback: false });
    },
  });
  if (continuesPublishedInput && !afterCommitCalled) {
    try {
      await withVaultLock(
        config.vault_path,
        { lockRoot, purpose: 'enqueueFallback' },
        () => enqueueAfterCommit(transactionId, { fallback: true }),
      );
    } catch {
      classificationInput = 'queue_failed';
    }
  }
  return {
    status: 'updated',
    path: relativePath,
    source,
    transaction_id: transactionId,
    classification_input: classificationInput,
    ...(queuedRecord?.publish_id ? { publish_id: queuedRecord.publish_id } : {}),
  };
}

export async function runNotePublish({
  config,
  stateRoot,
  relativePath,
  source,
  replacementText,
  expectedSha256,
  expectedConfigSha256,
  expectedVaultRoot,
  localOnly = false,
  walk = walkNotes,
  apply = applyTransaction,
  activation = checkWorkerActivation,
  home,
  lockRoot,
}) {
  if (expectedSha256 !== undefined) {
    if (!localOnly) fail('invalid_expected_sha256', 'expected sha256 requires local-only publish');
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedSha256)) fail('invalid_expected_sha256');
  }
  if (expectedConfigSha256 !== undefined) {
    if (!localOnly) fail('invalid_expected_config_sha256', 'expected config sha256 requires local-only publish');
    if (typeof expectedConfigSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedConfigSha256)) fail('invalid_expected_config_sha256');
  }
  if (expectedVaultRoot !== undefined) {
    if (!localOnly) fail('invalid_expected_vault_root', 'expected vault root requires local-only publish');
    if (typeof expectedVaultRoot !== 'string' || !path.isAbsolute(expectedVaultRoot)) fail('invalid_expected_vault_root');
  }
  if (localOnly) {
    if (source !== undefined) fail('source_local_only_conflict');
    const localOnlyRoots = [config.paths.inbox, 'LORE'];
    assertManagedPath(config, relativePath, { roots: localOnlyRoots });
    const note = validateNote(replacementText, { maxBytes: config.max_note_bytes });
    if (note.data.local_only !== true) fail('local_only_required', relativePath);
    if (has(note.data, 'source')) fail('source_local_only_conflict', relativePath);
    if (!allowLocalOnlyAuthorFrontmatter(config)) {
      for (const key of Object.keys(note.data)) if (automationField(key)) fail('automation_field_added', key);
    }
    const assertExpectedSha256 = (text) => {
      if (expectedSha256 === undefined) return;
      if (typeof text !== 'string' || createHash('sha256').update(text, 'utf8').digest('hex') !== expectedSha256) {
        fail('expected_sha256_mismatch');
      }
    };
    assertExpectedSha256(replacementText);
    await assertPinnedConfigState({ stateRoot, home, config, expectedConfigSha256, expectedVaultRoot });
    await activation({ vaultRoot: config.vault_path, config, stateRoot, home });
    const { filePath } = await noteText(config.vault_path, relativePath).catch((error) => {
      if (error.code === 'target_missing') return { filePath: null };
      throw error;
    });
    if (filePath) fail('destination_exists', relativePath);
    const validate = async ({ writes } = {}) => {
      const content = writes instanceof Map && writes.has(relativePath) ? writes.get(relativePath) : replacementText;
      assertExpectedSha256(content);
      await managedNotePath(config.vault_path, relativePath);
      await assertPinnedConfigState({ stateRoot, home, config, expectedConfigSha256, expectedVaultRoot });
      await rejectDuplicateLocalOnlyContent({ config, relativePath, content, roots: localOnlyRoots });
    };
    const transactionId = await apply({
      vaultRoot: config.vault_path,
      stateRoot,
      writes: new Map([[relativePath, replacementText]]),
      expected: new Map([[relativePath, null]]),
      validate,
      metadata: { publish_mode: 'local_only' },
      ...(lockRoot !== undefined ? { lockRoot } : {}),
    });
    return { status: 'published', path: relativePath, local_only: true, transaction_id: transactionId, classification_input: 'local_only' };
  }
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath, { roots: [config.paths.inbox] });
  planPublish({ replacementText, relativePath, source, config });
  await activation({ vaultRoot: config.vault_path, config, stateRoot, home });

  const { filePath } = await noteText(config.vault_path, relativePath).catch((error) => {
    if (error.code === 'target_missing') return { filePath: null };
    throw error;
  });
  if (filePath) fail('destination_exists', relativePath);

  const validate = async () => {
    await managedNotePath(config.vault_path, relativePath);
    planPublish({ replacementText, relativePath, source, config });
    const matches = await findSourceMatches({ config, source, walk });
    if (matches.length) fail('duplicate_source', matches.join(', '));
  };
  const canonical = await canonicalVaultRoot(config.vault_path);
  const vaultId = vaultKey(canonical);
  const priorQueuePublishId = (await readPublicInput({ config, stateRoot, relativePath }))?.publish_id ?? null;
  const metadata = isQueueablePublicSource(source) ? {
    classification_authorized: {
      vault_id: vaultId,
      path: relativePath,
      source,
      sha256: createHash('sha256').update(replacementText).digest('hex'),
      expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    },
  } : null;
  let classificationInput = 'held';
  let queuedRecord = null;
  let afterCommitCalled = false;
  const enqueueAfterCommit = async (txId, { fallback = false } = {}) => {
    try {
      queuedRecord = await enqueueAndSyncLedger({
        config,
        stateRoot,
        relativePath,
        source,
        text: replacementText,
        publishTransactionId: txId,
        ...(fallback ? { expectedPreviousPublishId: priorQueuePublishId } : {}),
        verifyDiskBytes: true,
      });
      if (queuedRecord) classificationInput = 'queued';
    } catch {
      classificationInput = 'queue_failed';
    }
  };
  const transactionId = await apply({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[relativePath, replacementText]]),
    expected: new Map([[relativePath, null]]),
    validate,
    metadata,
    ...(lockRoot !== undefined ? { lockRoot } : {}),
    afterCommit: async ({ transactionId: txId }) => {
      afterCommitCalled = true;
      await enqueueAfterCommit(txId, { fallback: false });
    },
  });
  if (!afterCommitCalled) {
    try {
      await withVaultLock(
        config.vault_path,
        { lockRoot, purpose: 'enqueueFallback' },
        () => enqueueAfterCommit(transactionId, { fallback: true }),
      );
    } catch {
      classificationInput = 'queue_failed';
    }
  }
  return {
    status: 'published',
    path: relativePath,
    source,
    transaction_id: transactionId,
    classification_input: classificationInput,
    ...(queuedRecord?.publish_id ? { publish_id: queuedRecord.publish_id } : {}),
  };
}

export async function runNoteClassify({ config, stateRoot, relativePath, primaryTopic, secondaryTopics = [], resourceForm = null, apply = applyTransaction }) {
  assertManagedPath(config, relativePath, { roots: [config.paths.inbox, config.paths.notes, config.paths.review, 'LORE'] });
  const taxonomy = await loadTaxonomy();
  const { summary, ...classification } = normalizeClassification({
    primary_topic: primaryTopic, secondary_topics: secondaryTopics, resource_form: resourceForm,
    taxonomy_version: taxonomy.taxonomy_revision, summary: 'manual',
  }, { taxonomy });
  const { text } = await noteText(config.vault_path, relativePath);
  if (validateNote(text, { maxBytes: config.max_note_bytes }).data.classification_locked === true) fail('protected_note', relativePath);
  const originalSha256 = createHash('sha256').update(text).digest('hex');
  const priorCandidate = await readPublicInput({ config, stateRoot, relativePath });
  const patched = addHeadline(updateFrontmatter(text, classification), { maxBytes: config.max_note_bytes });
  const validate = async () => {
    const current = (await noteText(config.vault_path, relativePath)).text;
    if (current !== text) fail('stale_transaction', relativePath);
    if (validateNote(current, { maxBytes: config.max_note_bytes }).data.classification_locked === true) fail('protected_note', relativePath);
  };
  const transactionId = await apply({ vaultRoot: config.vault_path, stateRoot, writes: new Map([[relativePath, patched]]), expected: new Map([[relativePath, text]]), validate });
  if (priorCandidate && priorCandidate.sha256 === originalSha256) {
    await finalizeClassifiedInput({
      config,
      stateRoot,
      relativePath,
      expectedSha256: originalSha256,
      expectedPublishId: priorCandidate.publish_id,
    }).catch(() => {});
  }
  return { status: 'classified', path: relativePath, transaction_id: transactionId, classification };
}

const REQUEUE_JOURNAL_MAX_AGE_MS = 7 * 86_400_000;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SUBJECT_FIELDS = ['primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version'];

export async function verifyPublishJournalAuthorization({
  stateRoot,
  vaultId,
  relativePath,
  source,
  diskSha256,
  now = () => new Date(),
}) {
  const directory = path.join(stateRoot, 'transactions');
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return { verified: false };
    throw error;
  }
  const nowMs = now().getTime();
  for (const name of names.sort().reverse()) {
    if (!name.endsWith('.json')) continue;
    let journal;
    try {
      journal = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
    } catch {
      continue;
    }
    if (journal?.status !== 'committed') continue;
    const auth = journal?.metadata?.classification_authorized;
    if (!auth || typeof auth !== 'object') continue;
    if (
      auth.vault_id !== vaultId
      || auth.path !== relativePath
      || auth.source !== source
      || auth.sha256 !== diskSha256
    ) continue;
    const expiresMs = Date.parse(auth.expires_at);
    const stampedMs = Date.parse(journal.completed_at ?? journal.created_at);
    if (!Number.isFinite(expiresMs) || nowMs > expiresMs) continue;
    if (!Number.isFinite(stampedMs) || nowMs - stampedMs > REQUEUE_JOURNAL_MAX_AGE_MS) continue;
    return {
      verified: true,
      transaction_id: typeof journal.id === 'string' ? journal.id : name.slice(0, -5),
      expires_at: auth.expires_at,
    };
  }
  return { verified: false };
}

async function listInboxMissingPublicInputs({ config, stateRoot }) {
  const inboxRoot = config.paths.inbox;
  const results = [];
  async function visit(relativeDir, depth) {
    if (depth > 8) return;
    let absoluteDir;
    try {
      absoluteDir = await resolveSafeVaultPath(config.vault_path, relativeDir);
    } catch {
      return;
    }
    let entries;
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const child = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(child, depth + 1);
      } else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
        const existing = await readPublicInput({ config, stateRoot, relativePath: child });
        if (!existing) results.push(child);
      }
    }
  }
  await visit(inboxRoot, 0);
  results.sort();
  return results;
}

async function evaluateRequeueCandidate({
  config,
  stateRoot,
  vaultId,
  relativePath,
  recoverVerifiedJournal,
  ownerApproved,
  clearQuarantine,
  expectedSha256,
  dryRun,
  readText,
  now,
}) {
  // 1. invalid_path
  if (typeof relativePath !== 'string' || !relativePath.endsWith('.md')) {
    return { eligible: false, item: { status: 'held', path: String(relativePath), reason: 'invalid_path' } };
  }
  let absolutePath;
  try {
    absolutePath = await managedNotePath(config.vault_path, relativePath);
  } catch {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'invalid_path' } };
  }

  // 2. target_missing
  let text;
  try {
    text = await readText(absolutePath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'file_missing') {
      return { eligible: false, item: { status: 'held', path: relativePath, reason: 'target_missing' } };
    }
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'invalid_note', detail: error.code ?? 'read_error' } };
  }

  // 3. invalid_note
  let note;
  try {
    note = validateNote(text, { maxBytes: config.max_note_bytes });
  } catch (error) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'invalid_note', detail: error.code ?? 'invalid_note' } };
  }

  // 4. unmanaged_scope
  const fold = (value) => value.normalize('NFC').toLowerCase();
  const foldedPath = fold(relativePath);
  const reviewRoot = typeof config.paths.review === 'string' ? fold(config.paths.review) : null;
  if (
    ![config.paths.inbox, config.paths.notes].some((root) => within(relativePath, root))
    || (reviewRoot && within(foldedPath, reviewRoot))
  ) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'unmanaged_scope' } };
  }

  // 5. excluded_by_local_only_config
  if ((config.local_only_folders ?? []).some((root) => within(foldedPath, fold(root)))) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'excluded_by_local_only_config' } };
  }

  // 6. protected_note
  const protectedFlag = (key) => Object.hasOwn(note.data, key) && note.data[key] !== false;
  const policy = note.data.classification_input_policy;
  if (
    protectedFlag('classification_locked')
    || protectedFlag('local_only')
    || (policy != null && !['public', 'public_source_only'].includes(policy))
  ) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'protected_note' } };
  }

  // 7. already_classified
  if (
    note.data.classification_status === 'classified'
    || SUBJECT_FIELDS.some((key) => Object.hasOwn(note.data, key))
  ) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'already_classified' } };
  }

  // 8. unqueueable_source
  const source = note.data.source;
  if (typeof source !== 'string' || !source || !isQueueablePublicSource(source)) {
    return { eligible: false, item: { status: 'held', path: relativePath, reason: 'unqueueable_source' } };
  }

  // 9. sha256_mismatch
  const diskSha256 = createHash('sha256').update(text).digest('hex');
  if (expectedSha256 && diskSha256 !== expectedSha256) {
    return { eligible: false, item: { status: 'held', path: relativePath, source, sha256: diskSha256, reason: 'sha256_mismatch' } };
  }

  // 10. ledger_corrupt_quarantined & quarantined_same_sha256
  // Pre-evaluation MUST ALWAYS be strictly read-only so corrupt ledgers are never
  // mutated/quarantined before locks, authorization, and audit logging succeed.
  let ledger = null;
  try {
    ledger = await readLedgerEntry({ config, stateRoot, relativePath, now, readOnly: true });
  } catch (error) {
    if (error?.code === 'ledger_quarantine_store_corrupt') {
      return { eligible: false, item: { status: 'failed', path: relativePath, source, reason: 'ledger_quarantine_store_corrupt' } };
    }
    throw error;
  }
  if (ledger?.error_class === 'ledger_corrupt' && !clearQuarantine) {
    return { eligible: false, item: { status: 'held', path: relativePath, source, sha256: diskSha256, reason: 'ledger_corrupt_quarantined' } };
  }
  if (ledger?.status === 'quarantined' && ledger.sha256 === diskSha256 && !clearQuarantine) {
    return { eligible: false, item: { status: 'held', path: relativePath, source, sha256: diskSha256, reason: 'quarantined_same_sha256' } };
  }

  // 11. Publish provenance journal vs R2 owner approval gate
  if (ownerApproved) {
    return {
      eligible: true,
      relativePath,
      absolutePath,
      source,
      text,
      diskSha256,
      authorizationMode: 'owner_approved',
      publishTransactionId: null,
    };
  }
  if (recoverVerifiedJournal) {
    if (ledger?.status === 'quarantined') {
      return { eligible: false, item: { status: 'held', path: relativePath, source, sha256: diskSha256, reason: 'quarantined_same_sha256' } };
    }
    const verified = await verifyPublishJournalAuthorization({
      stateRoot,
      vaultId,
      relativePath,
      source,
      diskSha256,
      now,
    });
    if (verified.verified) {
      return {
        eligible: true,
        relativePath,
        absolutePath,
        source,
        text,
        diskSha256,
        authorizationMode: 'verified_journal',
        publishTransactionId: verified.transaction_id,
      };
    }
  }
  return {
    eligible: false,
    item: {
      status: 'held',
      path: relativePath,
      source,
      sha256: diskSha256,
      reason: 'publish_provenance_unverified_requires_owner_approval',
    },
  };
}

export async function runNoteRequeue({
  config,
  stateRoot,
  relativePath = null,
  allMissingInput = false,
  recoverVerifiedJournal = false,
  ownerApproved = false,
  approvalNote = null,
  clearQuarantine = false,
  expectedSha256 = null,
  dryRun = false,
  readText = (filePath) => readFile(filePath, 'utf8'),
  lockRoot,
  now = () => new Date(),
  writeFileImpl,
  unlinkImpl,
  log = writeLog,
}) {
  if (Boolean(relativePath) === Boolean(allMissingInput)) {
    fail('invalid_requeue_arguments', 'specify exactly one of --path or --all-missing-input');
  }
  if (recoverVerifiedJournal && ownerApproved) {
    fail('conflicting_authorization_flags', '--recover-verified-journal and --owner-approved are mutually exclusive');
  }
  if (clearQuarantine && !ownerApproved) {
    fail('clear_quarantine_requires_owner_approval', '--clear-quarantine requires --owner-approved');
  }
  if (approvalNote !== null && !ownerApproved) {
    fail('approval_note_requires_owner_approval', '--approval-note requires --owner-approved');
  }
  if (expectedSha256 !== null && (allMissingInput || !SHA256_PATTERN.test(expectedSha256))) {
    fail('invalid_sha256', 'expected sha256 must be 64 hex chars and single-path only');
  }

  const canonical = await canonicalVaultRoot(config.vault_path);
  const vaultId = vaultKey(canonical);
  const targets = allMissingInput
    ? await listInboxMissingPublicInputs({ config, stateRoot })
    : [relativePath];

  const evaluated = [];
  for (const targetPath of targets) {
    evaluated.push(await evaluateRequeueCandidate({
      config,
      stateRoot,
      vaultId,
      relativePath: targetPath,
      recoverVerifiedJournal,
      ownerApproved,
      clearQuarantine,
      expectedSha256,
      dryRun,
      readText,
      now,
    }));
  }

  let items;
  if (dryRun) {
    items = evaluated.map((entry) => (
      entry.eligible
        ? {
          status: 'would_queue',
          path: entry.relativePath,
          source: entry.source,
          sha256: entry.diskSha256,
          authorization_mode: entry.authorizationMode,
          ...(clearQuarantine ? { would_clear_quarantine: true } : {}),
        }
        : entry.item
    ));
  } else {
    const normalizedApprovalNote = typeof approvalNote === 'string'
      ? approvalNote.replace(/[\r\n\x00-\x1f\x7f]+/gu, ' ').trim().slice(0, 200)
      : '';
    const eligibleEntries = evaluated.filter((entry) => entry.eligible);
    const executed = new Map();
    if (eligibleEntries.length > 0) {
      await withVaultLock(config.vault_path, { lockRoot, purpose: 'note-requeue' }, () => (
        withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'note-requeue' }, async () => {
          for (const entry of eligibleEntries) {
            let freshText;
            try {
              freshText = await readText(entry.absolutePath);
            } catch {
              executed.set(entry.relativePath, {
                status: 'held',
                path: entry.relativePath,
                source: entry.source,
                reason: 'concurrently_modified',
              });
              continue;
            }
            const freshSha256 = createHash('sha256').update(freshText).digest('hex');
            if (freshSha256 !== entry.diskSha256) {
              executed.set(entry.relativePath, {
                status: 'held',
                path: entry.relativePath,
                source: entry.source,
                reason: 'concurrently_modified',
              });
              continue;
            }

            if (allMissingInput) {
              const existingQueue = await readPublicInput({ config, stateRoot, relativePath: entry.relativePath });
              if (existingQueue !== null) {
                executed.set(entry.relativePath, {
                  status: 'held',
                  path: entry.relativePath,
                  source: entry.source,
                  sha256: freshSha256,
                  reason: 'public_input_already_present',
                });
                continue;
              }
            }

            let freshLedger = null;
            try {
              freshLedger = await readLedgerEntry({
                config,
                stateRoot,
                relativePath: entry.relativePath,
                now,
                lockHeld: true,
                readOnly: true,
              });
            } catch (error) {
              if (error?.code === 'ledger_quarantine_store_corrupt') {
                executed.set(entry.relativePath, {
                  status: 'failed',
                  path: entry.relativePath,
                  source: entry.source,
                  reason: 'ledger_quarantine_store_corrupt',
                });
                continue;
              }
              throw error;
            }
            if (freshLedger?.error_class === 'ledger_corrupt' && !clearQuarantine) {
              executed.set(entry.relativePath, {
                status: 'held',
                path: entry.relativePath,
                source: entry.source,
                sha256: freshSha256,
                reason: 'ledger_corrupt_quarantined',
              });
              continue;
            }
            if (freshLedger?.status === 'quarantined' && freshLedger.sha256 === freshSha256 && !clearQuarantine) {
              executed.set(entry.relativePath, {
                status: 'held',
                path: entry.relativePath,
                source: entry.source,
                sha256: freshSha256,
                reason: 'quarantined_same_sha256',
              });
              continue;
            }
            if (recoverVerifiedJournal && freshLedger?.status === 'quarantined') {
              executed.set(entry.relativePath, {
                status: 'held',
                path: entry.relativePath,
                source: entry.source,
                sha256: freshSha256,
                reason: 'quarantined_same_sha256',
              });
              continue;
            }

            let publishTransactionId = entry.publishTransactionId;
            if (recoverVerifiedJournal) {
              const verified = await verifyPublishJournalAuthorization({
                stateRoot,
                vaultId,
                relativePath: entry.relativePath,
                source: entry.source,
                diskSha256: freshSha256,
                now,
              });
              if (!verified.verified) {
                executed.set(entry.relativePath, {
                  status: 'held',
                  path: entry.relativePath,
                  source: entry.source,
                  sha256: freshSha256,
                  reason: 'publish_provenance_unverified_requires_owner_approval',
                });
                continue;
              }
              publishTransactionId = verified.transaction_id;
            }

            const plannedPublishId = randomUUID();
            const auditBase = {
              path: entry.relativePath,
              publish_id: plannedPublishId,
              authorization_mode: 'owner_approved',
              action: clearQuarantine ? 'requeue_clear_quarantine' : 'requeue',
              ...(normalizedApprovalNote ? { approval_note: normalizedApprovalNote } : {}),
            };
            if (ownerApproved) {
              try {
                await log(stateRoot, 'requeue_owner_approved', {
                  ...auditBase,
                  status: 'attempting',
                }, { now });
              } catch {
                executed.set(entry.relativePath, {
                  status: 'failed',
                  path: entry.relativePath,
                  source: entry.source,
                  reason: 'audit_log_write_failed',
                });
                continue;
              }
            }

            try {
              const record = await enqueueAndSyncLedger({
                config,
                stateRoot,
                relativePath: entry.relativePath,
                source: entry.source,
                text: freshText,
                publishTransactionId,
                publishId: plannedPublishId,
                clearQuarantine,
                resetRetrying: true,
                lockHeld: true,
                now,
                ...(writeFileImpl ? { writeFileImpl } : {}),
                ...(unlinkImpl ? { unlinkImpl } : {}),
              });
              if (!record) {
                let resultAuditFailed = false;
                if (ownerApproved) {
                  try {
                    await log(stateRoot, 'requeue_owner_approved_result', {
                      ...auditBase,
                      status: 'failed',
                      error: 'unqueueable_source',
                    }, { now });
                  } catch {
                    resultAuditFailed = true;
                  }
                }
                executed.set(entry.relativePath, {
                  status: 'held',
                  path: entry.relativePath,
                  source: entry.source,
                  reason: 'unqueueable_source',
                  ...(ownerApproved ? { publish_id: plannedPublishId, partial_queue_written: false } : {}),
                  ...(resultAuditFailed ? { warning: 'result_audit_log_write_failed' } : {}),
                });
                continue;
              }
              let resultAuditFailed = false;
              if (ownerApproved) {
                try {
                  await log(stateRoot, 'requeue_owner_approved_result', {
                    ...auditBase,
                    status: 'queued',
                    publish_id: record.publish_id,
                  }, { now });
                } catch {
                  resultAuditFailed = true;
                }
              }
              executed.set(entry.relativePath, {
                status: 'queued',
                path: entry.relativePath,
                source: entry.source,
                sha256: record.sha256,
                publish_id: record.publish_id,
                authorization_mode: entry.authorizationMode,
                ...(clearQuarantine ? { quarantine_cleared: true } : {}),
                ...(resultAuditFailed ? { warning: 'result_audit_log_write_failed' } : {}),
              });
            } catch (error) {
              const partialQueueWritten = Boolean(error?.partial_queue_written);
              const errorCode = error?.code ?? 'queue_write_failed';
              const effectivePublishId = error?.publish_id ?? plannedPublishId;
              let resultAuditFailed = false;
              if (ownerApproved) {
                try {
                  await log(stateRoot, 'requeue_owner_approved_result', {
                    ...auditBase,
                    status: partialQueueWritten ? 'partial_queue_written' : 'failed',
                    error: errorCode,
                    publish_id: effectivePublishId,
                  }, { now });
                } catch {
                  resultAuditFailed = true;
                }
              }
              executed.set(entry.relativePath, {
                status: 'failed',
                path: entry.relativePath,
                source: entry.source,
                reason: errorCode,
                ...(ownerApproved ? {
                  publish_id: effectivePublishId,
                  partial_queue_written: partialQueueWritten,
                } : (partialQueueWritten ? {
                  publish_id: effectivePublishId,
                  partial_queue_written: true,
                } : {})),
                ...(resultAuditFailed ? { warning: 'result_audit_log_write_failed' } : {}),
              });
            }
          }
        })
      ));
    }
    items = evaluated.map((entry) => (entry.eligible ? executed.get(entry.relativePath) : entry.item));
  }

  if (!allMissingInput) return items[0];

  const queued = items.filter((item) => item.status === 'queued').length;
  const wouldQueue = items.filter((item) => item.status === 'would_queue').length;
  const held = items.filter((item) => item.status === 'held').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  return {
    status: (held > 0 || failed > 0) ? 'partial' : (dryRun ? 'dry-run' : 'queued'),
    dry_run: dryRun,
    scanned: items.length,
    queued,
    would_queue: wouldQueue,
    held,
    failed,
    items,
  };
}

export async function runNoteReviewRetry({
  config,
  stateRoot,
  home,
  relativePath,
  source,
  expectedText,
  walk = walkNotes,
  activation = checkWorkerActivation,
}) {
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath);
  planReviewRetry({ text: expectedText, relativePath, source, config });
  await activation({ vaultRoot: config.vault_path, config, stateRoot, home });
  const text = await currentNoteText({ config, relativePath, source, walk });
  if (text !== expectedText) fail('stale_transaction', 'expected file does not match the note on disk');
  return { status: 'held', reason: 'review_retry_not_authorized', path: relativePath, source };
}
