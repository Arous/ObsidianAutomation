import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../src/config.js';
import * as doctorModule from '../src/doctor.js';

async function doctorFixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-doctor-'));
  const vault = path.join(home, 'vault');
  await mkdir(path.join(vault, '.obsidian'), { recursive: true });
  await writeFile(path.join(vault, '.obsidian/core-plugins.json'), JSON.stringify(['bases']));
  await writeFile(path.join(vault, '.obsidian/app.json'), JSON.stringify({ alwaysUpdateLinks: true }));
  const config = defaultConfig({ home });
  config.vault_path = vault;
  config.vault_name = path.basename(vault);
  config.providers.openai.api_key = 'key-from-keychain';
  const registry = path.join(home, 'obsidian.json');
  await writeFile(registry, JSON.stringify({ vaults: { id: { path: vault } } }));
  return { config, vault, registry };
}

test('doctor verifies Node, Obsidian CLI/version, Bases, links, Keychain, and local AI', async () => {
  const { config, registry } = await doctorFixture();
  const commands = [];
  const result = await doctorModule.runDoctor(config, {
    nodeVersion: '24.18.0',
    vaultRegistryPath: registry,
    run: async (command, args) => {
      commands.push([command, args]);
      if (command === 'defaults') return { stdout: '1.13.7\n' };
      if (command === 'obsidian') return { stdout: 'Obsidian 1.13.7\n' };
      throw new Error(`unexpected ${command}`);
    },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:1234/v1/chat/completions');
      assert.equal(options.method, 'POST');
      assert.equal(JSON.parse(options.body).model, 'local-model');
      return new Response('{"choices":[{"message":{"content":"{}"}}]}', { status: 200 });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.every((check) => check.ok), true);
  assert.equal(commands.some(([command]) => command === 'obsidian'), true);
});

test('doctor reports every failed prerequisite instead of stopping at the first', async () => {
  const { config, vault, registry } = await doctorFixture();
  config.providers.openai.api_key = '';
  config.providers.fallback = 'local';
  await writeFile(path.join(vault, '.obsidian/core-plugins.json'), JSON.stringify([]));
  await writeFile(path.join(vault, '.obsidian/app.json'), JSON.stringify({ alwaysUpdateLinks: false }));
  const result = await doctorModule.runDoctor(config, {
    nodeVersion: '20.0.0',
    vaultRegistryPath: registry,
    run: async () => { throw new Error('not installed'); },
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(result.ok, false);
  const failed = new Set(result.checks.filter((check) => !check.ok).map((check) => check.name));
  assert.deepEqual(failed, new Set([
    'node', 'obsidian', 'obsidian_cli', 'bases', 'always_update_links', 'openai_key', 'local_ai',
  ]));
});

test('doctor rejects a CLI vault name that resolves to a different path', async () => {
  const { config, registry } = await doctorFixture();
  config.vault_name = 'other';
  const other = path.join(path.dirname(config.vault_path), 'other');
  await mkdir(other);
  await writeFile(registry, JSON.stringify({ vaults: { id: { path: other } } }));
  const result = await doctorModule.runDoctor(config, {
    nodeVersion: '24.18.0',
    vaultRegistryPath: registry,
    run: async (command) => ({ stdout: command === 'defaults' ? '1.13.7' : 'Obsidian 1.13.7' }),
    fetchImpl: async () => new Response('{"choices":[{"message":{"content":"{}"}}]}'),
  });
  assert.equal(result.checks.find(({ name }) => name === 'vault_binding').ok, false);
  assert.equal(result.ok, false);
});

test('doctor rejects configured folders that escape the vault', async () => {
  const { config, registry } = await doctorFixture();
  config.paths.inbox = '../outside';
  const result = await doctorModule.runDoctor(config, {
    nodeVersion: '24.18.0',
    vaultRegistryPath: registry,
    run: async (command) => ({ stdout: command === 'defaults' ? '1.13.7' : 'Obsidian 1.13.7' }),
    fetchImpl: async () => new Response('{"choices":[{"message":{"content":"{}"}}]}'),
  });
  assert.equal(result.checks.find(({ name }) => name === 'vault_paths').ok, false);
});
