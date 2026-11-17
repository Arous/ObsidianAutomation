import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { runCommand } from './config.js';
import { completeJson } from './provider.js';
import { resolveSafeVaultPath } from './paths.js';

function atLeast(actual, minimum) {
  const left = String(actual).match(/\d+(?:\.\d+){0,2}/u)?.[0].split('.').map(Number) ?? [];
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < right.length; index += 1) {
    if ((left[index] ?? 0) > right[index]) return true;
    if ((left[index] ?? 0) < right[index]) return false;
  }
  return left.length > 0;
}

async function result(name, check, okDetail = 'ok') {
  try {
    const detail = await check();
    return { name, ok: true, detail: detail ?? okDetail };
  } catch (error) {
    return { name, ok: false, detail: error.code ?? 'failed' };
  }
}

function requireCondition(condition, code) {
  if (!condition) {
    const error = new Error(code);
    error.code = code;
    throw error;
  }
}

export async function verifyVaultBinding(config, {
  vaultRegistryPath = path.join(homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json'),
} = {}) {
  const registry = JSON.parse(await readFile(vaultRegistryPath, 'utf8'));
  const configuredPath = await realpath(config.vault_path);
  const namedVaults = Object.values(registry.vaults ?? {})
    .filter((vault) => typeof vault.path === 'string' && path.basename(vault.path) === config.vault_name);
  const resolved = await Promise.all(namedVaults.map((vault) => realpath(vault.path)));
  requireCondition(resolved.length > 0 && resolved.every((vaultPath) => vaultPath === configuredPath), 'vault_name_path_mismatch');
  return configuredPath;
}

export async function runDoctor(config, {
  nodeVersion = process.versions.node,
  run = runCommand,
  fetchImpl = globalThis.fetch,
  vaultRegistryPath,
} = {}) {
  const checks = [];
  checks.push(await result('node', async () => {
    requireCondition(atLeast(nodeVersion, '22.0.0'), 'requires_node_22');
    return nodeVersion;
  }));
  checks.push(await result('vault', async () => {
    await access(config.vault_path, constants.R_OK | constants.W_OK);
    return config.vault_path;
  }));
  checks.push(await result('vault_binding', () => verifyVaultBinding(config, { vaultRegistryPath })));
  checks.push(await result('vault_paths', async () => {
    await Promise.all([
      ...Object.values(config.paths),
      ...(config.local_only_folders ?? []),
    ].map((relativePath) => resolveSafeVaultPath(config.vault_path, relativePath)));
  }));
  checks.push(await result('obsidian', async () => {
    const { stdout } = await run('defaults', [
      'read', '/Applications/Obsidian.app/Contents/Info', 'CFBundleShortVersionString',
    ]);
    requireCondition(atLeast(stdout, '1.13.7'), 'requires_obsidian_1_13_7');
    return stdout.trim();
  }));
  checks.push(await result('obsidian_cli', async () => {
    const { stdout } = await run('obsidian', ['version']);
    requireCondition(Boolean(stdout.trim()), 'obsidian_cli_disabled');
    return stdout.trim();
  }));
  checks.push(await result('bases', async () => {
    const plugins = JSON.parse(await readFile(path.join(config.vault_path, '.obsidian', 'core-plugins.json'), 'utf8'));
    const enabled = Array.isArray(plugins) ? plugins.includes('bases') : plugins?.bases === true;
    requireCondition(enabled, 'bases_disabled');
  }));
  checks.push(await result('always_update_links', async () => {
    const app = JSON.parse(await readFile(path.join(config.vault_path, '.obsidian', 'app.json'), 'utf8'));
    requireCondition(app.alwaysUpdateLinks === true, 'always_update_links_disabled');
  }));
  checks.push(await result('openai_key', async () => {
    if (config.providers.primary !== 'openai') return 'not required';
    requireCondition(Boolean(config.providers.openai?.api_key), 'openai_key_missing');
  }));
  checks.push(await result('local_ai', async () => {
    if (config.providers.primary !== 'local' && config.providers.fallback !== 'local') return 'not configured';
    requireCondition(Boolean(config.providers.local?.base_url), 'local_ai_not_configured');
    await completeJson({
      providers: config.providers,
      inputPolicy: 'local_diagnostic',
      localOnly: true,
      messages: [{ role: 'user', content: 'Return only an empty JSON object.' }],
      fetchImpl,
      timeoutMs: 5_000,
    });
    return config.providers.local.model;
  }));
  return { ok: checks.every((check) => check.ok), checks };
}

export function formatDoctor({ checks }) {
  return checks.map((check) => `${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`).join('\n');
}
