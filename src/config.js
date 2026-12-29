import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';

const KEYCHAIN_SERVICE = 'ObsidianAutomation.OpenAI';
const KEYCHAIN_GITHUB_SERVICE = 'ObsidianAutomation.GitHub';
const KEYCHAIN_WRITER = `
ObjC.import('Foundation');
ObjC.import('Security');
function run(argv) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey($('genp'), $('class'));
  query.setObjectForKey($(argv[0]), $('acct'));
  query.setObjectForKey($(argv[1]), $('svce'));
  const attributes = $.NSMutableDictionary.alloc.init;
  attributes.setObjectForKey(data, $('v_Data'));
  let status = $.SecItemUpdate(query, attributes);
  if (status === -25300) {
    const item = query.mutableCopy;
    item.setObjectForKey(data, $('v_Data'));
    status = $.SecItemAdd(item, null);
  }
  if (status !== 0) throw new Error('Keychain write failed: ' + status);
}
`;
const KEYCHAIN_READER = `
ObjC.import('Foundation');
ObjC.import('Security');
function run(argv) {
  const query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey($('genp'), $('class'));
  query.setObjectForKey($(argv[0]), $('acct'));
  query.setObjectForKey($(argv[1]), $('svce'));
  query.setObjectForKey($(true), $('r_Data'));
  const result = Ref();
  const status = $.SecItemCopyMatching(query, result);
  if (status !== 0) throw new Error('Keychain read failed: ' + status);
  const data = ObjC.castRefToObject(result[0]);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}
`;

export function stateRoot({ home = homedir(), stateRoot: override } = {}) {
  return override ?? path.join(home, 'Library', 'Application Support', 'ObsidianAutomation');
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
    max_folder_depth: 2,
    confidence: { existing: 0.60, new_category: 0.80 },
    backup_retention_days: 7,
    migration_backup_retention_days: 30,
    log_retention_days: 7,
    taxonomy: { enabled: true },
    local_only_folders: [],
    shadow_jev: {
      enabled: false,
      timeout_ms: 5000,
      max_chars: 28_000,
      model: 'sionic-ai/jev-omni',
    },
    tag_suggestions: { enabled: false },
    local_only_author_frontmatter: false,
    synapse: {
      db_path: null,
      scopes: ['inbox', 'notes', 'lore'],
      embedder: {
        model_path: null,
        runtime_dir: null,
        dim: 768,
        max_chunk_chars: 1200,
        min_chunk_chars: 80,
        max_tokens: 500,
        idle_timeout_ms: 60_000,
        gpu: 'auto',
      },
      external_judge: {
        local_only_tier: 'L0',
        providers: ['opengateway:sionic-ai/jev-omni'],
        deny_paths: ['LORE/', '90 검토/', 'Second Brain/'],
        max_summary_chars: 420,
      },
      links: {
        candidate_pool: 12,
        max_per_note: 5,
        hub_cap: 25,
        daily_write_cap: 50,
        dup_cosine: 0.97,
        hysteresis: 0.03,
        public_score_min: 0.67,
        public_jev_min: 0.03,
        public_jev_weight: 0.15,
        local_cos_min: 0.68,
      },
      ideas: {
        folder: '30 아이디어',
        daily_limit: 20,
        min_bridge_cos: 0.58,
        min_paper_repo_cos: 0.60,
      },
      papers: {
        daily_candidates: 5,
        weekly_triaged_target: 10,
        max_results_per_axis: 10,
        axes: ['harness', 'self_eval', 'memory_context', 'tool_boundary', 'overconfidence_calibration'],
      },
    },
    providers: {
      primary: 'openai',
      fallback: null,
      openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-6.1-terra', reasoning_effort: 'high' },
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

function withoutKeys(value, parentKey = '') {
  if (Array.isArray(value)) return value.map((child) => withoutKeys(child, parentKey));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'api_key' && !(parentKey === 'github' && key === 'token'))
    .map(([key, child]) => [key, withoutKeys(child, key)]));
}

export async function saveConfig(config, { home = homedir(), stateRoot } = {}) {
  const filePath = configPath({ home, stateRoot });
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

export async function loadConfig({ home = homedir(), stateRoot } = {}) {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(configPath({ home, stateRoot }), 'utf8'));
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
  await run('/usr/bin/osascript', [
    '-l', 'JavaScript', '-e', KEYCHAIN_WRITER, '--', account, KEYCHAIN_SERVICE,
  ], { input: key.trim() });
}

export async function getOpenAIKey({
  run = runCommand,
  account = userInfo().username,
} = {}) {
  const { stdout } = await run('/usr/bin/osascript', [
    '-l', 'JavaScript', '-e', KEYCHAIN_READER, '--', account, KEYCHAIN_SERVICE,
  ]);
  return stdout.trim();
}

function hiddenInput(prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/zsh', [
      '-c', 'IFS= read -rs "secret?$1"; status=$?; print -u2; (( status == 0 )) || exit $status; print -rn -- "$secret"',
      'zsh', prompt,
    ], { stdio: ['inherit', 'pipe', 'inherit'] });
    let value = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { value += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(value);
      else reject(new Error(`hidden input exited with code ${code}`));
    });
  });
}

export async function promptOpenAIKey({
  readSecret = hiddenInput,
  writeKey = setOpenAIKey,
  account = userInfo().username,
} = {}) {
  await writeKey(await readSecret('password data for new item: '), { account });
}

export async function setGitHubToken(token, {
  run = runCommand,
  account = userInfo().username,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('GitHub token is required');
  await run('/usr/bin/osascript', [
    '-l', 'JavaScript', '-e', KEYCHAIN_WRITER, '--', account, KEYCHAIN_GITHUB_SERVICE,
  ], { input: token.trim() });
}

export async function getGitHubToken({
  run = runCommand,
  account = userInfo().username,
} = {}) {
  try {
    const { stdout } = await run('/usr/bin/osascript', [
      '-l', 'JavaScript', '-e', KEYCHAIN_READER, '--', account, KEYCHAIN_GITHUB_SERVICE,
    ]);
    return stdout.trim();
  } catch {
    return '';
  }
}

export async function configWithSecrets(config, options = {}) {
  const copy = structuredClone(config);
  if (copy.providers.primary === 'openai') copy.providers.openai.api_key = await getOpenAIKey(options);
  if (copy.providers.local.api_key_from_keychain) copy.providers.local.api_key = await getOpenAIKey(options);
  const githubToken = await getGitHubToken(options);
  if (githubToken) copy.github = { ...(copy.github ?? {}), token: githubToken };
  return copy;
}
