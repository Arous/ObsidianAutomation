import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';

const KEYCHAIN_SERVICE = 'ObsidianAutomation.OpenAI';

export function stateRoot({ home = homedir() } = {}) {
  return path.join(home, 'Library', 'Application Support', 'ObsidianAutomation');
}

export function configPath(options = {}) {
  return path.join(stateRoot(options), 'config.json');
}

export function defaultConfig({ home = homedir() } = {}) {
  return {
    vault_name: 'dev',
    vault_path: path.join(home, 'Library', 'Mobile Documents', 'iCloud~md~obsidian', 'Documents', 'dev'),
    paths: {
      inbox: '00 수집함',
      notes: '10 노트',
      review: '90 검토',
      bases: '95 베이스',
    },
    scan_interval_minutes: 15,
    stability_seconds: 2,
    max_note_bytes: 102_400,
    max_folder_depth: 4,
    confidence: { existing: 0.60, new_category: 0.80 },
    backup_retention_days: 7,
    log_retention_days: 7,
    local_only_folders: [],
    providers: {
      primary: 'openai',
      fallback: 'local',
      openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-5.4-mini' },
      local: { base_url: 'http://127.0.0.1:1234/v1', model: 'local-model' },
    },
  };
}

function merge(base, override) {
  const output = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    output[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? merge(base[key] && typeof base[key] === 'object' ? base[key] : {}, value)
      : value;
  }
  return output;
}

function withoutKeys(value) {
  if (Array.isArray(value)) return value.map(withoutKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'api_key')
    .map(([key, child]) => [key, withoutKeys(child)]));
}

export async function saveConfig(config, { home = homedir() } = {}) {
  const filePath = configPath({ home });
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(filePath), `.config-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(withoutKeys(config), null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function loadConfig({ home = homedir() } = {}) {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(configPath({ home }), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return merge(defaultConfig({ home }), saved);
}

export function runCommand(command, args, { input, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      if (code === 0 && !timedOut) finish(resolve, { stdout, stderr });
      else {
        const error = new Error(timedOut ? `${command} timed out` : `${command} exited with code ${code}`);
        error.code = timedOut ? 'command_timeout' : 'command_failed';
        error.exitCode = code;
        error.stdout = stdout;
        error.stderr = stderr;
        finish(reject, error);
      }
    });
    child.stdin.end(input);
  });
}

export async function setOpenAIKey(key, {
  run = runCommand,
  account = userInfo().username,
} = {}) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('OpenAI key is required');
  await run('security', [
    'add-generic-password', '-U', '-a', account, '-s', KEYCHAIN_SERVICE, '-w',
  ], { input: `${key.trim()}\n` });
}

export async function getOpenAIKey({
  run = runCommand,
  account = userInfo().username,
} = {}) {
  const { stdout } = await run('security', [
    'find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w',
  ]);
  return stdout.trim();
}

function interactiveCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

export async function promptOpenAIKey({
  runInteractive = interactiveCommand,
  account = userInfo().username,
} = {}) {
  await runInteractive('security', [
    'add-generic-password', '-U', '-a', account, '-s', KEYCHAIN_SERVICE, '-w',
  ]);
}

export async function configWithSecrets(config, options = {}) {
  const copy = structuredClone(config);
  if (copy.providers.primary === 'openai') copy.providers.openai.api_key = await getOpenAIKey(options);
  if (copy.providers.local.api_key_from_keychain) copy.providers.local.api_key = await getOpenAIKey(options);
  return copy;
}
