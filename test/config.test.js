import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as configModule from '../src/config.js';


test('config is private, merges defaults, and never persists provider keys', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-config-'));
  const saved = configModule.defaultConfig({ home });
  saved.scan_interval_minutes = 30;
  saved.providers.openai.api_key = 'must-not-leak';
  await configModule.saveConfig(saved, { home });

  const configPath = configModule.configPath({ home });
  const raw = await readFile(configPath, 'utf8');
  assert.equal(raw.includes('must-not-leak'), false);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  const loaded = await configModule.loadConfig({ home });
  assert.equal(loaded.scan_interval_minutes, 30);
  assert.equal(loaded.stability_seconds, 2);
  assert.equal(loaded.local_only_author_frontmatter, false);
});

test('long OpenAI keys reach the native Keychain writer whole and never enter argv', async () => {
  const key = `sk-proj-${'x'.repeat(156)}`;
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    return { stdout: calls.length === 2 ? 'key-from-chain\n' : '' };
  };
  await configModule.setOpenAIKey(key, { run, account: 'tester' });
  assert.equal(await configModule.getOpenAIKey({ run, account: 'tester' }), 'key-from-chain');
  assert.equal(calls[0].command, '/usr/bin/osascript');
  assert.equal(calls[0].options.input, key);
  assert.equal(calls[0].args.includes(key), false);
  assert.equal(calls[1].command, '/usr/bin/osascript');
});

test('authenticated local providers can opt into the Keychain credential', async () => {
  const config = configModule.defaultConfig({ home: '/Users/test' });
  config.providers.primary = 'local';
  config.providers.local.api_key_from_keychain = true;

  const runtime = await configModule.configWithSecrets(config, {
    account: 'tester',
    run: async () => ({ stdout: 'local-key-from-chain\n' }),
  });

  assert.equal(runtime.providers.local.api_key, 'local-key-from-chain');
  assert.equal(config.providers.local.api_key, undefined);
});

test('interactive Keychain setup preserves the full hidden input', async () => {
  const key = `sk-proj-${'x'.repeat(156)}`;
  const writes = [];
  await configModule.promptOpenAIKey({
    account: 'tester',
    readSecret: async () => key,
    writeKey: async (value, options) => { writes.push([value, options.account]); },
  });
  assert.deepEqual(writes, [[key, 'tester']]);
});

test('non-interactive commands are killed after their timeout', async () => {
  await assert.rejects(configModule.runCommand(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    { timeoutMs: 20 },
  ), { code: 'command_timeout' });
});
