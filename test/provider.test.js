import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { completeJson } from '../src/provider.js';
import { fetchVerifiedPublicInput, publicClassificationMessages } from '../src/public-input.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('unapproved, private and public-source-only inputs never reach a provider', async () => {
  let calls = 0;
  for (const inputPolicy of [undefined, 'private', 'public', 'public_source_only', 'verified_public_source']) {
    await assert.rejects(completeJson({ inputPolicy, providers: { primary: 'openai', openai: { base_url: 'https://example.com', model: 'test', api_key: 'key' } }, messages: [{ role: 'user', content: 'sensitive' }], fetchImpl: async () => { calls += 1; } }), { code: 'input_not_authorized' });
  }
  assert.equal(calls, 0);
});

test('the fixed diagnostic reaches a real local HTTP provider with the configured effort', async () => {
  let observed;
  await withServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { observed = JSON.parse(body); response.setHeader('content-type', 'application/json'); response.end('{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}'); });
  }, async (baseUrl) => {
    const result = await completeJson({ inputPolicy: 'local_diagnostic', localOnly: true, providers: { local: { base_url: baseUrl, model: 'test', reasoning_effort: 'high' } }, messages: [{ role: 'user', content: 'Return only an empty JSON object.' }] });
    assert.equal(result.value.ok, true);
  });
  assert.equal(observed.reasoning_effort, 'high');
});

test('local endpoint refuses non-loopback destinations for authorized input', async () => {
  let calls = 0;
  await assert.rejects(completeJson({ inputPolicy: 'local_diagnostic', providers: { local: { base_url: 'https://example.com', model: 'test' } }, localOnly: true, messages: [{ role: 'user', content: 'Return only an empty JSON object.' }], fetchImpl: async () => { calls += 1; } }), { code: 'unsafe_local_endpoint' });
  assert.equal(calls, 0);
});

async function verifiedMessages(t) {
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).endsWith('/readme')
    ? { ok: true, text: async () => JSON.stringify({ encoding: 'base64', content: Buffer.from('# Fixture\n').toString('base64'), sha: 'a'.repeat(40) }) }
    : { ok: true, text: async () => JSON.stringify({ private: false, visibility: 'public', full_name: 'Owner/Repo' }) });
  t.after(() => { globalThis.fetch = saved; });
  const evidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo');
  return publicClassificationMessages(evidence, []);
}

function fakeSpawn({ stdout = '', code = 0, spawnError = null } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => {
      if (spawnError) { child.emit('error', spawnError); return; }
      if (stdout) child.stdout.write(stdout);
      child.stdout.end();
      child.emit('close', code);
    });
    return child;
  };
  return { calls, spawnImpl };
}

const ompProviders = (overrides = {}) => ({
  primary: 'omp',
  fallback: null,
  omp: { command: '/opt/homebrew/bin/omp', model: 'openai-codex/gpt-6.1-terra', reasoning_effort: 'high', ...overrides },
});

test('an authorized omp provider runs the configured CLI with fixed flags and parses its answer', async (t) => {
  const messages = await verifiedMessages(t);
  const { calls, spawnImpl } = fakeSpawn({ stdout: 'Working...\n```json\n{"primary_topic":"도구","claims":2}\n```\n' });
  const result = await completeJson({ providers: ompProviders(), messages, inputPolicy: 'verified_public_source', spawnImpl });
  assert.deepEqual(result.value, { primary_topic: '도구', claims: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, '/opt/homebrew/bin/omp');
  assert.deepEqual(calls[0].args.slice(0, 6), ['-p', '--no-tools', '--no-skills', '--no-rules', '--no-context-files', '--no-session']);
  assert.deepEqual(calls[0].args.slice(6, 10), ['--model', 'openai-codex/gpt-6.1-terra', '--thinking', 'high']);
  assert.match(calls[0].args.at(-1), /^@\/.*\.md$/u);
  assert.equal(calls[0].options.shell, false);
});

test('the omp command must be an absolute path to omp and use an approved effort', async (t) => {
  const messages = await verifiedMessages(t);
  for (const overrides of [{ command: 'omp' }, { command: '/usr/local/bin/node' }, { reasoning_effort: 'maximal' }, { model: 'gpt-6.1-terra' }, { model: 'a/b//c' }]) {
    const { calls, spawnImpl } = fakeSpawn({ stdout: '{}' });
    await assert.rejects(
      completeJson({ providers: ompProviders(overrides), messages, inputPolicy: 'verified_public_source', spawnImpl }),
      { code: 'provider_not_authorized' },
    );
    assert.equal(calls.length, 0);
  }
});

test('a failing omp process is reported as unreachable and never leaks the prompt to the result', async (t) => {
  const messages = await verifiedMessages(t);
  const failed = fakeSpawn({ code: 1 });
  await assert.rejects(
    completeJson({ providers: ompProviders(), messages, inputPolicy: 'verified_public_source', spawnImpl: failed.spawnImpl }),
    { code: 'provider_unreachable' },
  );
  const crashed = fakeSpawn({ spawnError: new Error('EAGAIN') });
  await assert.rejects(
    completeJson({ providers: ompProviders(), messages, inputPolicy: 'verified_public_source', spawnImpl: crashed.spawnImpl }),
    { code: 'provider_unreachable' },
  );
  const garbage = fakeSpawn({ stdout: 'no json here' });
  await assert.rejects(
    completeJson({ providers: ompProviders(), messages, inputPolicy: 'verified_public_source', spawnImpl: garbage.spawnImpl }),
    { code: 'malformed_ai_response' },
  );
});

test('a multi-segment model id is an authorized omp destination', async (t) => {
  const messages = await verifiedMessages(t);
  const { calls, spawnImpl } = fakeSpawn({ stdout: '{"ok":true}' });
  const result = await completeJson({
    providers: ompProviders({ model: 'opengateway/deepseek/deepseek-v4.1-flash-eco' }),
    messages, inputPolicy: 'verified_public_source', spawnImpl,
  });
  assert.equal(result.value.ok, true);
  assert.equal(calls[0].args[7], 'opengateway/deepseek/deepseek-v4.1-flash-eco');
});
