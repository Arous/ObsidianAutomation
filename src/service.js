import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
  <string>Background</string>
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

export async function installService({
  config,
  home = homedir(),
  nodePath = process.execPath,
  cliPath = fileURLToPath(new URL('../bin/obsidian-automation.js', import.meta.url)),
  projectRoot = fileURLToPath(new URL('..', import.meta.url)),
  uid = process.getuid(),
  doctor = runDoctor,
  run = runCommand,
}) {
  const diagnosis = await doctor(config);
  if (!diagnosis.ok) throw new ServiceError('doctor_failed', diagnosis);
  if (!config.activation_approved_at) throw new ServiceError('activation_not_approved');

  const plistPath = launchAgentPath({ home });
  await mkdir(path.dirname(plistPath), { recursive: true });
  await mkdir(path.join(stateRoot({ home }), 'logs'), { recursive: true, mode: 0o700 });
  await atomicWrite(plistPath, launchAgentPlist({ nodePath, cliPath, projectRoot, home }));
  const target = `gui/${uid}`;
  try {
    await run('launchctl', ['bootout', `${target}/${SERVICE_LABEL}`]);
  } catch (error) {
    if (!serviceNotLoaded(error)) throw error;
  }
  await run('launchctl', ['bootstrap', target, plistPath]);
  return plistPath;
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
