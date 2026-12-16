import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultConfig } from '../src/config.js';
import * as cli from '../src/cli.js';

test('service subcommands accept config-root while setup still refuses it', async () => {
  for (const subcommand of ['install', 'status', 'uninstall']) {
    const calls = [];
    const code = await cli.runCli(['service', subcommand, '--config-root', '/tmp/alternate'], {
      home: '/tmp/home', write: () => {}, writeError: () => {},
      deps: {
        loadRuntime: async () => ({}), load: async () => ({}),
        install: async () => { calls.push('install'); return '/plist'; },
        uninstall: async () => { calls.push('uninstall'); },
        status: async () => { calls.push('status'); return {}; },
      },
    });
    assert.equal(code, 0, subcommand);
    assert.deepEqual(calls, [subcommand]);
  }
  assert.equal(await cli.runCli(['setup', '--config-root', '/tmp/alternate'], { writeError: () => {} }), 2);
});


test('setup enforces doctor, selected-note dry-run, approval, then service installation', async () => {
  const home = '/Users/test';
  const config = defaultConfig({ home });
  const events = [];
  const saved = [];
  const answers = { approve_install: 'yes' };
  const exitCode = await cli.runSetup({
    home,
    ask: async ({ id, defaultValue }) => {
      if (id === 'approve_install') events.push('approval');
      return answers[id] ?? defaultValue;
    },
    write: () => {},
    deps: {
      load: async () => config,
      discover: async () => [{ name: 'dev', path: config.vault_path }],
      promptKey: async () => { events.push('keychain'); },
      save: async (value) => { saved.push(structuredClone(value)); },
      withSecrets: async (value) => ({ ...value, providers: {
        ...value.providers,
        openai: { ...value.providers.openai, api_key: 'key' },
      } }),
      doctor: async () => { events.push('doctor'); return { ok: true, checks: [] }; },
      prepareDirectories: async () => {},
      prepareSubjects: async () => {},
      listInbox: async () => ['00 수집함/sample.md'],
      process: async ({ dryRun, relativePath }) => {
        events.push('dry-run');
        assert.equal(dryRun, true);
        assert.equal(relativePath, '00 수집함/sample.md');
        return { status: 'dry-run', proposed_path: '10 노트/개발/sample.md', classification: {} };
      },
      install: async () => { events.push('install'); },
      now: () => new Date('2026-08-21T00:00:00.000Z'),
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(events, ['keychain', 'doctor', 'dry-run', 'approval', 'install']);
  assert.equal(saved.at(-1).activation_approved_at, '2026-08-21T00:00:00.000Z');
});

test('setup refuses an invalid-note preview that never exercised classification', async () => {
  const config = defaultConfig({ home: '/Users/test' });
  let installed = false;
  const exitCode = await cli.runSetup({
    home: '/Users/test',
    ask: async ({ defaultValue }) => defaultValue,
    write: () => {},
    deps: {
      load: async () => config,
      discover: async () => [],
      promptKey: async () => {},
      save: async () => {},
      withSecrets: async (value) => value,
      doctor: async () => ({ ok: true, checks: [] }),
      prepareDirectories: async () => {},
      prepareSubjects: async () => {},
      listInbox: async () => ['00 수집함/invalid.md'],
      process: async () => ({ status: 'dry-run', action: 'review', error: 'invalid_yaml' }),
      install: async () => { installed = true; },
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(installed, false);
});

test('setup stops before dry-run and installation when doctor fails', async () => {
  const config = defaultConfig({ home: '/Users/test' });
  let processCalls = 0;
  let installCalls = 0;
  const exitCode = await cli.runSetup({
    home: '/Users/test',
    ask: async ({ defaultValue }) => defaultValue,
    write: () => {},
    deps: {
      load: async () => config,
      discover: async () => [],
      promptKey: async () => {},
      save: async () => {},
      withSecrets: async (value) => value,
      doctor: async () => ({ ok: false, checks: [{ name: 'bases', ok: false, detail: 'disabled' }] }),
      process: async () => { processCalls += 1; },
      install: async () => { installCalls += 1; },
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(processCalls, 0);
  assert.equal(installCalls, 0);
});

test('a cancelled setup rerun never replaces the approved live configuration', async () => {
  const config = defaultConfig({ home: '/Users/test' });
  config.activation_approved_at = '2026-08-20T00:00:00.000Z';
  let saves = 0;
  const exitCode = await cli.runSetup({
    home: '/Users/test',
    ask: async ({ id, defaultValue }) => (id === 'approve_install' ? 'no' : defaultValue),
    write: () => {},
    deps: {
      load: async () => structuredClone(config),
      discover: async () => [],
      promptKey: async () => {},
      save: async () => { saves += 1; },
      withSecrets: async (value) => value,
      doctor: async () => ({ ok: true, checks: [] }),
      prepareDirectories: async () => {},
      prepareSubjects: async () => {},
      listInbox: async () => ['00 수집함/sample.md'],
      process: async () => ({ status: 'dry-run', classification: {} }),
      install: async () => { throw new Error('must not install'); },
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(saves, 0);
});

test('worker startup rejects an unapproved configuration before processing', async () => {
  const config = defaultConfig({ home: '/Users/test' });
  let created = false;
  const errors = [];
  const exitCode = await cli.runCli(['worker'], {
    writeError: errors.push.bind(errors),
    deps: {
      loadRuntime: async () => config,
      stateRoot: () => '/state',
      prune: async () => {},
      createWorker: () => { created = true; throw new Error('must not create worker'); },
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(created, false);
  assert.deepEqual(errors, ['activation_not_approved']);
});

test('run-once requires dry-run and forwards an optional selected note', async () => {
  const config = defaultConfig({ home: '/Users/test' });
  const calls = [];
  const output = [];
  const deps = {
    loadRuntime: async () => config,
    process: async (request) => { calls.push(request); return { status: 'dry-run' }; },
    stateRoot: () => '/state',
  };
  assert.equal(await cli.runCli(['run-once'], { deps, write: output.push.bind(output) }), 2);
  assert.equal(await cli.runCli(
    ['run-once', '--dry-run', '00 수집함/a.md'],
    { deps, write: output.push.bind(output) },
  ), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dryRun, true);
  assert.equal(calls[0].relativePath, '00 수집함/a.md');
});

test('restore and service subcommands are routed without touching unrelated state', async () => {
  const output = [];
  const events = [];
  const deps = {
    load: async () => ({ vault_path: '/vault', vault_name: 'dev' }),
    stateRoot: () => '/state',
    listTransactions: async () => [{ id: 'tx-1', status: 'committed' }],
    restore: async ({ transactionId }) => { events.push(`restore:${transactionId}`); },
    status: async () => ({ running: true, label: 'worker' }),
  };
  assert.equal(await cli.runCli(['restore', 'list'], { deps, write: output.push.bind(output) }), 0);
  assert.equal(await cli.runCli(['restore', 'tx-1'], { deps, write: output.push.bind(output) }), 0);
  assert.equal(await cli.runCli(['service', 'status'], { deps, write: output.push.bind(output) }), 0);
  assert.deepEqual(events, ['restore:tx-1']);
  assert.match(output.join('\n'), /tx-1/u);
  assert.match(output.join('\n'), /running/u);
});

test('retired legacy migration commands cannot access configuration or modify the vault', async () => {
  let loads = 0;
  for (const argv of [['taxonomy', 'apply'], ['taxonomy', 'consolidate'], ['metadata', 'repair', '--dry-run', '--external-preview']]) {
    const result = await cli.runCli(argv, { deps: { load: async () => { loads++; throw new Error('unexpected config access'); }, loadRuntime: async () => { loads++; throw new Error('unexpected config access'); } }, write: () => {}, writeError: () => {} });
    assert.equal(result, 2);
  }
  assert.equal(loads, 0);
});

test('synapse subcommands route arguments and reject invalid flags', async () => {
  const calls = [];
  const out = [];
  const deps = {
    load: async () => defaultConfig({ home: '/Users/test' }),
    stateRoot: () => '/state',
    synapseIndex: async (req) => {
      calls.push(['index', req.full, req.noEmbed]);
      return { scanned: 3, indexed: 2, skipped: 1, removed: 0, chunks_total: 6, chunks_embedded: 4, embed_mode: 'none', duration_ms: 5, db_bytes: 4096 };
    },
    synapseRelated: (req) => {
      calls.push(['related', req.notePath, req.k, req.explain]);
      return {
        note: { path: req.notePath },
        mode: 'hybrid_vector',
        candidates: [{ path: '10 노트/b.md', score: 0.72, cos: 0.72, external_policy: { tier: 'public', allowed: true, reason: 'both_public' } }],
        duplicates: [],
      };
    },
    synapseSearch: async (req) => {
      calls.push(['search', req.query, req.k, req.noEmbed]);
      return { query: req.query, mode: 'fts5', results: [{ score: 0.016, path: '10 노트/a.md', section: '개요' }] };
    },
    synapseStatus: () => {
      calls.push(['status']);
      return { db_exists: true, counts: { notes_total: 3, chunks_total: 6 }, external_judge: { local_only_tier: 'L0' } };
    },
  };

  assert.equal(await cli.runCli(['synapse', 'index', '--full', '--no-embed', '--json'], { deps, write: (s) => out.push(s), writeError: () => {} }), 0);
  assert.equal(await cli.runCli(['synapse', 'related', '10 노트/a.md', '--k', '5', '--explain', '--json'], { deps, write: (s) => out.push(s), writeError: () => {} }), 0);
  assert.equal(await cli.runCli(['synapse', 'search', '--query', '과신 탐지', '--k', '3', '--no-embed', '--json'], { deps, write: (s) => out.push(s), writeError: () => {} }), 0);
  assert.equal(await cli.runCli(['synapse', 'status'], { deps, write: (s) => out.push(s), writeError: () => {} }), 0);

  assert.deepEqual(calls, [
    ['index', true, true],
    ['related', '10 노트/a.md', 5, true],
    ['search', '과신 탐지', 3, true],
    ['status'],
  ]);
  assert.equal(JSON.parse(out[0]).scanned, 3);
  assert.equal(JSON.parse(out[1]).candidates[0].path, '10 노트/b.md');
  assert.equal(JSON.parse(out[2]).results[0].path, '10 노트/a.md');
  assert.match(out[3], /synapse_status db_exists=true/u);

  for (const bad of [
    ['synapse'],
    ['synapse', 'unknown'],
    ['synapse', 'index', '--bad'],
    ['synapse', 'related'],
    ['synapse', 'related', 'a.md', '--k', '0'],
    ['synapse', 'search'],
    ['synapse', 'search', '--query', ''],
    ['synapse', 'status', '--bogus'],
  ]) {
    assert.equal(await cli.runCli(bad, { deps, write: () => {}, writeError: () => {} }), 2, bad.join(' '));
  }
});
