import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCommand, stateRoot } from './config.js';
import { runDoctor } from './doctor.js';

export const SERVICE_LABEL = 'com.obsidianautomation.worker';

class ServiceError extends Error {
  constructor(code, details) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export function launchAgentPath({ home = homedir() } = {}) {
  return path.join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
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

export function launchAgentPlist({ nodePath, cliPath, projectRoot, home = homedir() }) {
  // projectRoot doubles as the job's working directory; a runtime snapshot passes its own copy.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(cliPath)}</string>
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

async function runtimeDigest(projectRoot) {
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
  return hash.digest('hex').slice(0, 16);
}

// launchd cannot reliably exec a program that lives on an external volume, so the agent gets a
// content-addressed copy under Application Support. Same sources reuse the same snapshot.
export async function snapshotRuntime({ projectRoot, home = homedir() }) {
  const digest = await runtimeDigest(projectRoot);
  const dir = path.join(stateRoot({ home }), 'runtimes', `repo-${digest}`);
  const cliPath = path.join(dir, 'bin', 'obsidian-automation.js');
  try {
    await stat(cliPath);
    return { cliPath, projectRoot: dir };
  } catch { /* build a fresh snapshot below */ }
  const staging = `${dir}.${randomUUID()}.tmp`;
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    for (const entry of RUNTIME_ENTRIES) {
      await cp(path.join(projectRoot, entry), path.join(staging, entry), { recursive: true, verbatimSymlinks: true }).catch(() => {});
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  try { await rename(staging, dir); }
  catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
  }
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

  const runtime = cliPath ? { cliPath, projectRoot } : await snapshot({ projectRoot, home });
  const plistPath = launchAgentPath({ home });
  await mkdir(path.dirname(plistPath), { recursive: true });
  await mkdir(path.join(stateRoot({ home }), 'logs'), { recursive: true, mode: 0o700 });
  await atomicWrite(plistPath, launchAgentPlist({ nodePath, cliPath: runtime.cliPath, projectRoot: runtime.projectRoot, home }));
  const target = `gui/${uid}`;
  // bootout can fail for reasons other than "not loaded" (macOS returns odd errno values),
  // and a half-torn-down job then refuses the first bootstrap. Retry the pair once so the
  // freshly written plist is what actually gets loaded.
  const load = async () => {
    // Keep going on any bootout failure: bootstrap below either replaces the job or
    // reports the real reason the new plist could not be loaded.
    try { await run('launchctl', ['bootout', `${target}/${SERVICE_LABEL}`]); } catch { /* see above */ }
    await run('launchctl', ['bootstrap', target, plistPath]);
  };
  // launchd reports "Bootstrap failed: 5" both when the job failed to load and when it already
  // started, so confirm the registration points at the plist we just wrote instead of trusting
  // the exit status alone.
  const registered = async () => {
    try {
      const { stdout } = await run('launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`]);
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
      await pruneRuntimes({ home, active: runtime.projectRoot }).catch(() => {});
      return plistPath;
    }
  }
  throw lastError ?? new ServiceError('service_not_registered');
}

export async function uninstallService({
  home = homedir(),
  uid = process.getuid(),
  run = runCommand,
} = {}) {
  try {
    await run('launchctl', ['bootout', `gui/${uid}/${SERVICE_LABEL}`]);
  } catch (error) {
    if (!serviceNotLoaded(error)) throw error;
  }
  await rm(launchAgentPath({ home }), { force: true });
}

export async function serviceStatus({ uid = process.getuid(), run = runCommand } = {}) {
  try {
    await run('launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`]);
    return { running: true, label: SERVICE_LABEL };
  } catch (error) {
    if (!serviceNotLoaded(error)) throw error;
    return { running: false, label: SERVICE_LABEL };
  }
}
