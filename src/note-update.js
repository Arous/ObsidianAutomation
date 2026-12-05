import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { runCommand } from './config.js';
import { contentHash, parseNote, updateFrontmatter, validateNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { SERVICE_LABEL } from './service.js';
import { applyTransaction } from './vault.js';
import { queuePublicInput, readPublicInput } from './public-input.js';
import { defaultLockRoot } from './vault-lock.js';
import { loadTaxonomy } from './taxonomy.js';
import { normalizeClassification } from './classifier.js';
import { canonicalSourceIdentity } from './url-normalize.js';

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
  'platforms', 'deployment', 'license', 'maturity', 'verdict', 'related_notes', 'updated',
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

export async function readWorkerService({ uid = process.getuid?.(), run = runCommand } = {}) {
  try {
    const { stdout } = await run('launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`], { timeoutMs: 10_000 });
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
  service = readWorkerService,
  participant = readWorkerParticipant,
  now = Date.now(),
  socketRoot,
  probeTimeoutMs = PROOF_TIMEOUT_MS,
  retryDelayMs = PROOF_RETRY_DELAY_MS,
  maxTimeoutRetries = PROOF_TIMEOUT_RETRIES,
}) {
  const canonical = await canonicalVaultRoot(vaultRoot);
  const state = await service();
  if (!state.loaded) return { active: false, canonical, pid: null };
  if (!Number.isInteger(state.pid) || state.pid <= 0) {
    fail('worker_state_unknown', 'launchd runs the worker without a readable pid');
  }
  const stamp = await participant(canonical, { pid: state.pid });
  if (!stamp) fail('unprotected_writer', `worker pid ${state.pid} has no participation stamp`);
  if (stamp.protocol !== PARTICIPANT_PROTOCOL) fail('unprotected_writer', `worker pid ${state.pid} uses protocol ${stamp.protocol}`);
  if (stamp.pid !== state.pid) fail('unprotected_writer', `participation stamp names pid ${stamp.pid}, launchd runs ${state.pid}`);
  if (stamp.vault !== canonical) fail('unprotected_writer', `participation stamp names ${stamp.vault}, not ${canonical}`);
  const started = Date.parse(stamp.started_at);
  if (!Number.isFinite(started)) fail('unprotected_writer', 'participation stamp has no valid start time');
  if (started > now + 300_000) fail('unprotected_writer', 'participation stamp is in the future');
  const proof = await verifyParticipationProof(canonical, stamp, state.pid, socketRoot, {
    probeTimeoutMs,
    retryDelayMs,
    maxTimeoutRetries,
  });
  return { active: true, canonical, pid: state.pid, proof };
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
}) {
  if (localOnly) {
    if (source !== undefined) fail('source_local_only_conflict');
    assertManagedPath(config, relativePath, { roots: [config.paths.inbox, config.paths.notes, config.paths.review, 'LORE'] });
    const planned = planUpdate({ originalText: expectedText, replacementText, relativePath, source, config, localOnly: true });
    await activation({ vaultRoot: config.vault_path });
    const validate = async () => {
      const current = (await noteText(config.vault_path, relativePath)).text;
      if (current !== expectedText) fail('stale_transaction', relativePath);
      planUpdate({ originalText: current, replacementText, relativePath, source, config, localOnly: true });
    };
    const transactionId = await apply({ vaultRoot: config.vault_path, stateRoot, writes: new Map([[relativePath, planned]]), expected: new Map([[relativePath, expectedText]]), validate });
    return { status: 'updated', path: relativePath, local_only: true, transaction_id: transactionId, classification_input: 'local_only' };
  }
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath);
  const planned = planUpdate({ originalText: expectedText, replacementText, relativePath, source, config });
  await activation({ vaultRoot: config.vault_path });

  const text = await currentNoteText({ config, relativePath, source, walk });
  const priorCandidate = await readPublicInput({ config, stateRoot, relativePath });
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
  const transactionId = await apply({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[relativePath, planned]]),
    expected: new Map([[relativePath, expectedText]]),
    validate,
  });
  let classificationInput = 'held';
  try {
    if (continuesPublishedInput && await queuePublicInput({ config, stateRoot, relativePath, source: priorCandidate.source, text: planned })) classificationInput = 'queued';
  } catch { classificationInput = 'queue_failed'; }
  return { status: 'updated', path: relativePath, source, transaction_id: transactionId, classification_input: classificationInput };
}

export async function runNotePublish({
  config,
  stateRoot,
  relativePath,
  source,
  replacementText,
  localOnly = false,
  walk = walkNotes,
  apply = applyTransaction,
  activation = checkWorkerActivation,
}) {
  if (localOnly) {
    if (source !== undefined) fail('source_local_only_conflict');
    assertManagedPath(config, relativePath, { roots: [config.paths.inbox, 'LORE'] });
    const note = validateNote(replacementText, { maxBytes: config.max_note_bytes });
    if (note.data.local_only !== true) fail('local_only_required', relativePath);
    for (const key of Object.keys(note.data)) if (automationField(key)) fail('automation_field_added', key);
    await activation({ vaultRoot: config.vault_path });
    const { filePath } = await noteText(config.vault_path, relativePath).catch((error) => {
      if (error.code === 'target_missing') return { filePath: null };
      throw error;
    });
    if (filePath) fail('destination_exists', relativePath);
    const validate = async () => { await managedNotePath(config.vault_path, relativePath); };
    const transactionId = await apply({ vaultRoot: config.vault_path, stateRoot, writes: new Map([[relativePath, replacementText]]), expected: new Map([[relativePath, null]]), validate });
    return { status: 'published', path: relativePath, local_only: true, transaction_id: transactionId, classification_input: 'local_only' };
  }
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath, { roots: [config.paths.inbox] });
  planPublish({ replacementText, relativePath, source, config });
  await activation({ vaultRoot: config.vault_path });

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
  const transactionId = await apply({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[relativePath, replacementText]]),
    expected: new Map([[relativePath, null]]),
    validate,
  });
  let classificationInput = 'held';
  try {
    if (await queuePublicInput({ config, stateRoot, relativePath, source, text: replacementText })) classificationInput = 'queued';
  } catch { classificationInput = 'queue_failed'; }
  return { status: 'published', path: relativePath, source, transaction_id: transactionId, classification_input: classificationInput };
}

export async function runNoteClassify({ config, stateRoot, relativePath, primaryTopic, secondaryTopics = [], resourceForm = null, apply = applyTransaction }) {
  assertManagedPath(config, relativePath);
  const taxonomy = await loadTaxonomy();
  const { summary, ...classification } = normalizeClassification({
    primary_topic: primaryTopic, secondary_topics: secondaryTopics, resource_form: resourceForm,
    taxonomy_version: taxonomy.taxonomy_revision, summary: 'manual',
  }, { taxonomy });
  const { text } = await noteText(config.vault_path, relativePath);
  if (validateNote(text, { maxBytes: config.max_note_bytes }).data.classification_locked === true) fail('protected_note', relativePath);
  const patched = updateFrontmatter(text, classification);
  const validate = async () => {
    const current = (await noteText(config.vault_path, relativePath)).text;
    if (current !== text) fail('stale_transaction', relativePath);
    if (validateNote(current, { maxBytes: config.max_note_bytes }).data.classification_locked === true) fail('protected_note', relativePath);
  };
  const transactionId = await apply({ vaultRoot: config.vault_path, stateRoot, writes: new Map([[relativePath, patched]]), expected: new Map([[relativePath, text]]), validate });
  return { status: 'classified', path: relativePath, transaction_id: transactionId, classification };
}

// Older pipeline versions wrote candidates without the policy fields the classifier now requires,
// so those notes silently drop out of the scan. Re-queue the note as it stands.
export async function runNoteRequeue({ config, stateRoot, relativePath, readText = (filePath) => readFile(filePath, 'utf8') }) {
  if (typeof relativePath !== 'string' || !relativePath.endsWith('.md')) fail('invalid_path', String(relativePath));
  const absolute = await resolveSafeVaultPath(config.vault_path, relativePath);
  const text = await readText(absolute);
  const note = parseNote(text);
  const source = note.data.source;
  if (typeof source !== 'string' || !source) fail('source_missing', relativePath);
  const queued = await queuePublicInput({ config, stateRoot, relativePath, source, text });
  return { status: queued ? 'queued' : 'held', path: relativePath, source };
}

export async function runNoteReviewRetry({
  config,
  relativePath,
  source,
  expectedText,
  walk = walkNotes,
}) {
  assertCanonicalSource(source);
  assertManagedPath(config, relativePath);
  planReviewRetry({ text: expectedText, relativePath, source, config });
  const text = await currentNoteText({ config, relativePath, source, walk });
  if (text !== expectedText) fail('stale_transaction', 'expected file does not match the note on disk');
  return { status: 'held', reason: 'review_retry_not_authorized', path: relativePath, source };
}
