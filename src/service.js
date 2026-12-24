import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, runCommand, stateRoot } from './config.js';
import { runDoctor } from './doctor.js';

export const SERVICE_LABEL = 'com.obsidianautomation.worker';

class ServiceError extends Error {
  constructor(code, details) {
    super(details ? `${code}: ${details}` : code);
    this.code = code;
    this.details = details;
  }
}

async function canonicalRoot(value) {
  return realpath(path.resolve(value)).catch((error) => {
    if (error.code === 'ENOENT') return path.resolve(value);
    throw error;
  });
}

async function agentFiles(home) {
  const dir = path.dirname(launchAgentPath({ home }));
  const names = await readdir(dir).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter((name) => /^com\.obsidianautomation\.worker(?:\..+)?\.plist$/u.test(name));
}

function unxml(value) {
  return value.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

async function plistRoot(content) {
  const match = /<string>--config-root<\/string>\s*<string>([^<]*)<\/string>/u.exec(content);
  return match && path.isAbsolute(unxml(match[1])) ? canonicalRoot(unxml(match[1])) : null;
}

export async function workerServiceLabel({ config, stateRoot: root, home = homedir() } = {}) {
  const isDefault = !root || await canonicalRoot(root) === await canonicalRoot(stateRoot({ home }));
  if (isDefault && !config?.vault_path) return SERVICE_LABEL;
  const vault = await realpath(path.resolve(config.vault_path));
  const hash = createHash('sha256').update(vault).digest('hex');
  const canonical = isDefault ? await canonicalRoot(stateRoot({ home })) : await canonicalRoot(root);
  const matches = [];
  for (const name of await agentFiles(home)) {
    if (name === `${SERVICE_LABEL}.plist`) continue;
    const content = await readFile(path.join(home, 'Library', 'LaunchAgents', name), 'utf8');
    const installedRoot = await plistRoot(content);
    const labelHash = /-([a-f0-9]{8})\.plist$/u.exec(name)?.[1];
    if (!labelHash || !/^com\.obsidianautomation\.worker\.[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{8}\.plist$/u.test(name)) continue;
    const metadata = /<!-- vault-sha256:([a-f0-9]{64}) -->/u.exec(content)?.[1];
    const declaredLabel = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/u.exec(content)?.[1];
    if (!installedRoot || !metadata || !metadata.startsWith(labelHash) || declaredLabel !== name.slice(0, -6)) throw new ServiceError('worker_identity_unknown', `invalid managed plist ${name}`);
    let installedHash;
    try {
      const saved = JSON.parse(await readFile(path.join(installedRoot, 'config.json'), 'utf8'));
      if (typeof saved.vault_name !== 'string' || !saved.vault_name.trim()
        || typeof saved.vault_path !== 'string' || !path.isAbsolute(saved.vault_path)) throw new Error('missing vault identity');
      installedHash = createHash('sha256').update(await realpath(saved.vault_path)).digest('hex');
    } catch (error) {
      throw new ServiceError('worker_identity_unknown', `invalid managed plist ${name}: ${error.message}`);
    }
    if (metadata !== installedHash) throw new ServiceError('worker_identity_unknown', `invalid managed plist ${name}: vault hash mismatch`);
    const matchesVault = installedHash === hash;
    if (!isDefault && installedRoot === canonical) {
      if (!matchesVault) throw new ServiceError('worker_identity_unknown');
      matches.push(name.slice(0, -6));
    } else if (matchesVault) {
      throw new ServiceError('duplicate_vault_worker');
    }
  }
  if (isDefault) return SERVICE_LABEL;
  if (matches.length > 1) throw new ServiceError('worker_identity_unknown');
  if (matches.length === 1) return matches[0];
  const slug = (config.vault_name ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 24).replace(/-+$/u, '') || 'vault';
  return `${SERVICE_LABEL}.${slug}-${hash.slice(0, 8)}`;
}

export async function assertNoOrphanWorkers({ config, home = homedir(), uid = process.getuid(), run = runCommand } = {}) {
  if (!config?.vault_path) return;
  const vault = await realpath(path.resolve(config.vault_path));
  const files = new Set((await agentFiles(home)).map((name) => name.slice(0, -6)));
  const { stdout } = await run('launchctl', ['print', `gui/${uid}`], { timeoutMs: 10_000 });
  const table = typeof stdout === 'string' && /^[ \t]*services = \{[ \t]*\r?\n([\s\S]*?)^[ \t]*\}[ \t]*$/mu.exec(stdout);
  if (!table) throw new ServiceError('worker_identity_unknown', 'cannot parse launchctl services table');
  const labels = new Set();
  for (const line of table[1].split('\n')) {
    if (!line.trim()) continue;
    const row = /^\s*\d+\s+(?:-?\d+|-|\([a-z]+\))\s+([^\s]+)\s*$/u.exec(line);
    if (!row) throw new ServiceError('worker_identity_unknown', 'cannot parse launchctl services table row');
    if (/^com\.obsidianautomation\.worker\.[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{8}$/u.test(row[1])) labels.add(row[1]);
  }
  for (const label of labels) {
    if (files.has(label)) continue;
    const recovery = `restore ${launchAgentPath({ home, serviceLabel: label })} or, after verifying the job, run launchctl bootout gui/${uid}/${label}`;
    const unknown = (reason) => new ServiceError('worker_identity_unknown', `${label}: ${reason}; ${recovery}`);
    let root;
    try {
      const job = await run('launchctl', ['print', `gui/${uid}/${label}`], { timeoutMs: 10_000 });
      root = /^\s*--config-root\s*\n\s*(.+?)\s*$/mu.exec(job.stdout ?? '')?.[1];
      if (!root || !path.isAbsolute(root)) throw new Error('missing --config-root');
      const saved = JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'));
      if (typeof saved.vault_path !== 'string' || !path.isAbsolute(saved.vault_path)) throw new Error('missing vault_path');
      const jobVault = await realpath(saved.vault_path);
      const hash = createHash('sha256').update(jobVault).digest('hex');
      if (!label.endsWith(`-${hash.slice(0, 8)}`)) throw new Error('vault hash mismatch');
      if (jobVault !== vault) continue;
    } catch (error) {
      throw unknown(`cannot resolve --config-root and vault identity (${error.message})`);
    }
    throw unknown(`loaded job has no plist for this vault`);
  }
}

export function launchAgentPath({ home = homedir(), serviceLabel = SERVICE_LABEL } = {}) {
  return path.join(home, 'Library', 'LaunchAgents', `${serviceLabel}.plist`);
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function serviceNotLoaded(error) {
  return /could not find service|service not found|no such process/iu.test(error?.stderr ?? '');
}

async function assertAgentRoot({ home, serviceLabel, root }) {
  if (serviceLabel === SERVICE_LABEL) return;
  let content;
  try {
    content = await readFile(launchAgentPath({ home, serviceLabel }), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (await plistRoot(content) !== await canonicalRoot(root)) throw new ServiceError('duplicate_vault_worker');
}

export function launchAgentPlist({ nodePath, cliPath, projectRoot, home = homedir(), serviceLabel = SERVICE_LABEL, stateRoot: root, vaultHash }) {
  // projectRoot doubles as the job's working directory; a runtime snapshot passes its own copy.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${serviceLabel}</string>${vaultHash ? `\n  <!-- vault-sha256:${vaultHash} -->` : ''}
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(cliPath)}</string>${root ? `\n    <string>--config-root</string>\n    <string>${xml(root)}</string>` : ''}
    <string>worker</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`;
}

async function atomicWrite(filePath, content) {
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o644 });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

const RUNTIME_ENTRIES = ['bin', 'src', 'config', 'package.json', 'package-lock.json', 'node_modules'];
const EVIDENCE_SOURCE = 'native/evidence-reader.c';
const EVIDENCE_HELPER = 'native/evidence-reader';
const RUNTIME_MANIFEST = '.runtime-manifest.json';
const RUNTIME_MANIFEST_LIMIT = 4096;
const EVIDENCE_SOURCE_LIMIT = 1024 * 1024;
const EVIDENCE_HELPER_LIMIT = 4 * 1024 * 1024;
const EVIDENCE_BUILD_FLAGS = ['-std=c11', '-D_POSIX_C_SOURCE=200809L', '-O2', '-Wall', '-Wextra', '-Werror'];
const HASH_PATTERN = /^[a-f0-9]{64}$/u;

async function readStableFile(filePath, limit, code) {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new ServiceError(code, error.code ?? 'unreadable');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > limit) throw new ServiceError(code, 'invalid_file');
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new ServiceError(code, 'size_changed');
    const current = await lstat(filePath);
    if (current.isSymbolicLink() || info.dev !== current.dev || info.ino !== current.ino || info.size !== current.size || info.mtimeMs !== current.mtimeMs || info.ctimeMs !== current.ctimeMs) throw new ServiceError(code, 'unstable_file');
    return { bytes: buffer.subarray(0, length), info };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(code, error.code ?? 'unreadable');
  } finally {
    await handle.close();
  }
}

async function readEvidenceSource(projectRoot) {
  const code = 'evidence_helper_source_invalid';
  let nativeInfo;
  try {
    nativeInfo = await lstat(path.join(projectRoot, 'native'));
  } catch (error) {
    throw new ServiceError(code, error.code ?? 'unreadable');
  }
  if (nativeInfo.isSymbolicLink() || !nativeInfo.isDirectory()) throw new ServiceError(code, 'invalid_directory');
  return (await readStableFile(path.join(projectRoot, EVIDENCE_SOURCE), EVIDENCE_SOURCE_LIMIT, code)).bytes;
}

async function verifyEvidenceHelper(helperPath, expectedSha256 = null) {
  const { bytes, info } = await readStableFile(helperPath, EVIDENCE_HELPER_LIMIT, 'evidence_helper_verify_failed');
  if ((info.mode & 0o111) === 0) throw new ServiceError('evidence_helper_verify_failed', 'not_executable');
  const helperSha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedSha256 !== null && helperSha256 !== expectedSha256) throw new ServiceError('evidence_helper_verify_failed', 'digest_mismatch');
  return helperSha256;
}

async function readRuntimeManifest(dir) {
  const code = 'runtime_snapshot_invalid';
  const { bytes } = await readStableFile(path.join(dir, RUNTIME_MANIFEST), RUNTIME_MANIFEST_LIMIT, code);
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); } catch { throw new ServiceError(code, 'invalid_manifest'); }
  if (manifest?.version !== 1 || typeof manifest.helperSha256 !== 'string' || !HASH_PATTERN.test(manifest.helperSha256)) throw new ServiceError(code, 'invalid_manifest');
  return manifest;
}

async function buildEvidenceHelper(staging, source) {
  const nativeDir = path.join(staging, 'native');
  const sourcePath = path.join(nativeDir, 'evidence-reader.c');
  const helperPath = path.join(nativeDir, 'evidence-reader');
  await mkdir(nativeDir, { mode: 0o700 });
  await writeFile(sourcePath, source, { flag: 'wx', mode: 0o600 });
  try {
    await runCommand('cc', [...EVIDENCE_BUILD_FLAGS, '-o', helperPath, sourcePath], { timeoutMs: 60_000 });
  } catch (error) {
    const detail = typeof error?.stderr === 'string' && error.stderr.trim()
      ? error.stderr.trim().slice(0, 1000)
      : error?.code ?? 'compile_failed';
    throw new ServiceError('evidence_helper_build_failed', detail);
  }
  const helperSha256 = await verifyEvidenceHelper(helperPath);
  await writeFile(path.join(staging, RUNTIME_MANIFEST), `${JSON.stringify({ version: 1, helperSha256 })}\n`, { flag: 'wx', mode: 0o600 });
}

async function runtimeDigest(projectRoot, evidenceSource) {
  const hash = createHash('sha256');
  const walk = async (relative) => {
    const full = path.join(projectRoot, relative);
    const info = await stat(full);
    if (info.isDirectory()) {
      for (const name of (await readdir(full)).sort()) await walk(path.join(relative, name));
    } else if (info.isFile()) {
      hash.update(relative);
      hash.update(await readFile(full));
    }
  };
  for (const entry of RUNTIME_ENTRIES) await walk(entry).catch(() => {});
  hash.update(EVIDENCE_SOURCE);
  hash.update(evidenceSource);
  return hash.digest('hex').slice(0, 16);
}

async function verifyRuntimeSnapshot(dir) {
  const dirInfo = await lstat(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new ServiceError('runtime_snapshot_invalid', 'invalid_directory');
  const cliPath = path.join(dir, 'bin', 'obsidian-automation.js');
  await stat(cliPath);
  const nativeDir = path.join(dir, 'native');
  const nativeInfo = await lstat(nativeDir).catch((error) => {
    throw new ServiceError('evidence_helper_verify_failed', error.code ?? 'unreadable');
  });
  if (nativeInfo.isSymbolicLink() || !nativeInfo.isDirectory()) throw new ServiceError('evidence_helper_verify_failed', 'invalid_directory');
  const manifest = await readRuntimeManifest(dir);
  await verifyEvidenceHelper(path.join(nativeDir, 'evidence-reader'), manifest.helperSha256);
  return cliPath;
}

// launchd cannot reliably exec a program that lives on an external volume, so the agent gets a
// content-addressed copy under Application Support. Same sources reuse the same snapshot.
export async function snapshotRuntime({ projectRoot, home = homedir() }) {
  const evidenceSource = await readEvidenceSource(projectRoot);
  const digest = await runtimeDigest(projectRoot, evidenceSource);
  const dir = path.join(stateRoot({ home }), 'runtimes', `repo-${digest}`);
  const cliPath = path.join(dir, 'bin', 'obsidian-automation.js');
  try {
    await verifyRuntimeSnapshot(dir);
    return { cliPath, projectRoot: dir };
  } catch (error) {
    if (error instanceof ServiceError || error.code !== 'ENOENT') throw error;
    /* build a fresh snapshot below */
  }
  const staging = `${dir}.${randomUUID()}.tmp`;
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    for (const entry of RUNTIME_ENTRIES) {
      await cp(path.join(projectRoot, entry), path.join(staging, entry), { recursive: true, verbatimSymlinks: true }).catch(() => {});
    }
    await buildEvidenceHelper(staging, evidenceSource);
    await verifyRuntimeSnapshot(staging);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  try { await rename(staging, dir); }
  catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
  }
  await verifyRuntimeSnapshot(dir);
  return { cliPath, projectRoot: dir };
}


const RUNTIME_KEEP = 3;

// Snapshots accumulate on every code change; keep the active one plus the newest others.
export async function pruneRuntimes({ home = homedir(), keep = RUNTIME_KEEP, active = null } = {}) {
  const root = path.join(stateRoot({ home }), 'runtimes');
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch { return []; }
  const snapshots = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('repo-')) continue;
    const full = path.join(root, entry.name);
    const info = await stat(full).catch(() => null);
    if (info) snapshots.push({ name: entry.name, path: full, mtimeMs: info.mtimeMs });
  }
  snapshots.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keepPaths = new Set(snapshots.slice(0, Math.max(keep, 1)).map((entry) => entry.path));
  if (active) keepPaths.add(active);
  const removed = [];
  for (const entry of snapshots) {
    if (keepPaths.has(entry.path)) continue;
    await rm(entry.path, { recursive: true, force: true });
    removed.push(entry.path);
  }
  return removed;
}

export async function installService({
  config,
  home = homedir(),
  stateRoot: root,
  nodePath = process.execPath,
  cliPath = null,
  projectRoot = fileURLToPath(new URL('..', import.meta.url)),
  snapshot = snapshotRuntime,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  uid = process.getuid(),
  doctor = runDoctor,
  run = runCommand,
}) {
  const diagnosis = await doctor(config);
  if (!diagnosis.ok) throw new ServiceError('doctor_failed', diagnosis);
  if (!config.activation_approved_at) throw new ServiceError('activation_not_approved');

  const agentsDir = path.dirname(launchAgentPath({ home }));
  await mkdir(agentsDir, { recursive: true });
  const lock = path.join(agentsDir, '.obsidianautomation-install.lock');
  let locked = false;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try { await mkdir(lock); locked = true; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  if (!locked) throw new ServiceError('service_install_locked');
  try {
  const serviceLabel = await workerServiceLabel({ config, stateRoot: root, home });
  const override = serviceLabel !== SERVICE_LABEL;
  const plistPath = launchAgentPath({ home, serviceLabel });
  const otherAgents = (await agentFiles(home)).filter((name) => name !== path.basename(plistPath));
  const vault = config.vault_path ? await realpath(path.resolve(config.vault_path)) : null;
  const vaultHash = vault ? createHash('sha256').update(vault).digest('hex') : undefined;
  if (override) await assertAgentRoot({ home, serviceLabel, root });
  for (const name of otherAgents) {
    const content = await readFile(path.join(agentsDir, name), 'utf8');
    if (vaultHash && (content.includes(`<!-- vault-sha256:${vaultHash} -->`) || name.endsWith(`-${vaultHash.slice(0, 8)}.plist`))) throw new ServiceError('duplicate_vault_worker');
    if (override && name === `${SERVICE_LABEL}.plist`) {
      const defaultConfig = await loadConfig({ home });
      const defaultVault = await realpath(path.resolve(defaultConfig.vault_path)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (defaultVault === vault) throw new ServiceError('duplicate_vault_worker');
    }
  }
  const runtime = cliPath ? { cliPath, projectRoot } : await snapshot({ projectRoot, home });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(path.join(stateRoot({ home, stateRoot: root }), 'logs'), { recursive: true, mode: 0o700 });
  await atomicWrite(plistPath, launchAgentPlist({ nodePath, cliPath: runtime.cliPath, projectRoot: runtime.projectRoot, home, serviceLabel, stateRoot: override ? await canonicalRoot(root) : undefined, vaultHash }));
  const target = `gui/${uid}`;
  // bootout can fail for reasons other than "not loaded" (macOS returns odd errno values),
  // and a half-torn-down job then refuses the first bootstrap. Retry the pair once so the
  // freshly written plist is what actually gets loaded.
  const load = async () => {
    // Keep going on any bootout failure: bootstrap below either replaces the job or
    // reports the real reason the new plist could not be loaded.
    try { await run('launchctl', ['bootout', `${target}/${serviceLabel}`]); } catch { /* see above */ }
    await run('launchctl', ['bootstrap', target, plistPath]);
  };
  // launchd reports "Bootstrap failed: 5" both when the job failed to load and when it already
  // started, so confirm the registration points at the plist we just wrote instead of trusting
  // the exit status alone.
  const registered = async () => {
    try {
      const { stdout } = await run('launchctl', ['print', `gui/${uid}/${serviceLabel}`]);
      // A teardown can still report the previous job, so require the new program path as well.
      return typeof stdout === 'string' && stdout.includes(plistPath) && stdout.includes(runtime.cliPath);
    } catch { return false; }
  };
  // launchd occasionally refuses the first bootstrap right after a bootout; give each retry
  // a longer settle window before concluding that the job did not load.
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try { await load(); } catch (error) { lastError = error; }
    await sleep(300 * 2 ** attempt);
    if (await registered()) {
      if (!otherAgents.length) await pruneRuntimes({ home, active: runtime.projectRoot }).catch(() => {});
      return plistPath;
    }
  }
  throw lastError ?? new ServiceError('service_not_registered');
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function uninstallService({
  home = homedir(),
  config,
  stateRoot: root,
  uid = process.getuid(),
  run = runCommand,
} = {}) {
  const serviceLabel = await workerServiceLabel({ config, stateRoot: root, home });
  await assertNoOrphanWorkers({ config, home, uid, run });
  await assertAgentRoot({ home, serviceLabel, root });
  try {
    await run('launchctl', ['bootout', `gui/${uid}/${serviceLabel}`]);
  } catch (error) {
    if (!serviceNotLoaded(error)) throw error;
  }
  await rm(launchAgentPath({ home, serviceLabel }), { force: true });
}

export async function serviceStatus({ config, stateRoot: root, home = homedir(), uid = process.getuid(), run = runCommand } = {}) {
  const serviceLabel = await workerServiceLabel({ config, stateRoot: root, home });
  await assertNoOrphanWorkers({ config, home, uid, run });
  await assertAgentRoot({ home, serviceLabel, root });
  try {
    await run('launchctl', ['print', `gui/${uid}/${serviceLabel}`]);
    return { running: true, label: serviceLabel };
  } catch (error) {
    if (!serviceNotLoaded(error)) throw error;
    return { running: false, label: serviceLabel };
  }
}
