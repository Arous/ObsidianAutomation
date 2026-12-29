import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultConfig, saveConfig } from '../src/config.js';
import { runCli } from '../src/cli.js';
import { parseNote } from '../src/note.js';
import { runNoteClassify, runNotePublish, runNoteUpdate } from '../src/note-update.js';
import { applyTransaction } from '../src/vault.js';
import { processNote } from '../src/processor.js';
import { queuePublicInput } from '../src/public-input.js';
import { scanPaths } from '../src/worker.js';

test('isolated CLI local notes, manual classification, and one-shot worker', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  for (const dir of ['00 수집함', '10 노트', '90 검토', 'LORE']) await mkdir(path.join(vault, dir), { recursive: true });
  const config = { ...defaultConfig({ home: root }), vault_path: vault, activation_approved_at: '2026-01-01' };
  await saveConfig(config, { home: root, stateRoot });
  const apply = (options) => applyTransaction({ ...options, lockRoot: path.join(root, 'locks') });
  const activation = async () => {};
  const deps = {
    notePublish: (args) => runNotePublish({ ...args, apply, activation }),
    noteUpdate: (args) => runNoteUpdate({ ...args, apply, activation }),
    noteClassify: (args) => runNoteClassify({ ...args, apply }),
  };
  const output = [];
  const errors = [];
  const cli = (args, more = {}) => runCli(args, { home: root, deps: { ...deps, ...more }, write: (x) => output.push(x), writeError: (x) => errors.push(x) });
  const initial = '---\nlocal_only: true\ncustom: kept\n---\nBody\n';
  const replacement = initial.replace('Body', 'Updated');
  const first = path.join(root, 'first.md');
  const next = path.join(root, 'next.md');
  await writeFile(first, initial);
  const invalid = path.join(root, 'invalid.md');
  await writeFile(invalid, '---\nlocal_only: false\n---\nBody\n');
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'publish', '--path', 'LORE/invalid.md', '--local-only', '--replacement-file', invalid]), 1);
  assert.ok(errors.includes('local_only_required'));
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'publish', '--path', 'LORE/invalid.md', '--local-only', '--source', 'https://example.com', '--replacement-file', first]), 2);
  await writeFile(next, replacement);
  for (const note of ['00 수집함/a.md', 'LORE/b.md']) {
    assert.equal(await cli(['note', 'publish', '--config-root', stateRoot, '--path', note, '--local-only', '--replacement-file', first]), 0, errors.join(' '));
    assert.equal(JSON.parse(output.at(-1)).classification_input, 'local_only');
    assert.equal(await cli(['--config-root', stateRoot, 'note', 'update', '--path', note, '--local-only', '--expected-file', first, '--replacement-file', next]), 0, errors.join(' '));
    assert.equal(await readFile(path.join(vault, note), 'utf8'), replacement);
  }
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'publish', '--path', 'LORE/b.md', '--local-only', '--replacement-file', first]), 1);
  assert.ok(errors.includes('destination_exists'));
  assert.equal(await readFile(path.join(vault, 'LORE/b.md'), 'utf8'), replacement);
  assert.equal(await cli(['note', 'classify', '--path', '00 수집함/a.md', '--primary-topic', '개발 워크플로', '--secondary-topic', '에이전트 실행·관리', '--resource-form', 'null', '--config-root', stateRoot]), 0, errors.join(' '));
  const note = parseNote(await readFile(path.join(vault, '00 수집함/a.md'), 'utf8'));
  assert.equal(note.body, 'Updated\n');
  assert.equal(note.data.custom, 'kept');
  assert.equal(note.data.taxonomy_version, 'subject-v2');
  assert.equal(note.data.resource_form, null);
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'classify', '--path', '00 수집함/a.md', '--primary-topic', 'not-a-topic']), 1);
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'classify', '--path', '00 수집함/a.md', '--primary-topic', '개발 워크플로', '--resource-form', 'not-a-form']), 1);
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'update', '--path', 'LORE/b.md', '--local-only', '--expected-file', next, '--replacement-file', invalid]), 1);
  assert.ok(errors.includes('local_only_required'));
  await writeFile(path.join(vault, '10 노트/locked.md'), '---\nclassification_locked: true\n---\nBody\n');
  assert.equal(await cli(['--config-root', stateRoot, 'note', 'classify', '--path', '10 노트/locked.md', '--primary-topic', '개발 워크플로']), 1);
  assert.ok(errors.includes('protected_note'));
  assert.equal(await cli(['--config-root', stateRoot, '--config-root', root, 'help']), 2);
  assert.equal(await cli(['help', '--config-root']), 2);
  const seen = [];
  assert.equal(await cli(['worker', '--once', '--config-root', stateRoot], {
    loadRuntime: async () => config,
    scan: async (_config, options) => { assert.equal(options.stateRoot, stateRoot); return ['a', 'b']; },
    process: async ({ relativePath }) => { seen.push(relativePath); return { path: relativePath, status: 'classified' }; },
    log: async () => {},
  }), 0);
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(JSON.parse(output.at(-1)).processed.length, 2);
});

test('worker once classifies queued public input in place with only the headline the note states', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase1-auto-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  for (const dir of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const relativePath = '00 수집함/public.md';
  const source = 'https://github.com/example/project';
  const body = '# Original\n\n> [!abstract] 한눈에 보기\n> **핵심:** 노트가 직접 적어 둔 한 문장을 그대로 옮겨 온다.\n';
  const text = `---\nsource: ${source}\ncustom: retained\n---\n${body}`;
  const config = { ...defaultConfig({ home: root }), vault_path: vault, activation_approved_at: 'yes' };
  await writeFile(path.join(vault, relativePath), text);
  await queuePublicInput({ config, stateRoot, relativePath, source, text });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).endsWith('/readme')
    ? { encoding: 'base64', content: Buffer.from('public evidence').toString('base64'), sha: 'abc' }
    : { private: false, visibility: 'public', full_name: 'example/project' }), { status: 200 });
  t.after(() => { globalThis.fetch = oldFetch; });
  const output = [];
  const result = await runCli(['worker', '--once', '--config-root', stateRoot], {
    home: root, write: (value) => output.push(value), writeError: assert.fail,
    deps: {
      loadRuntime: async () => config,
      scan: scanPaths,
      process: (args) => processNote({ ...args, complete: async (request) => {
        assert.equal(JSON.stringify(request).includes('노트가 직접 적어 둔'), false);
        return { value: {
          primary_topic: '개발 워크플로', secondary_topics: [], summary: 'generated', resource_form: null, taxonomy_version: 'subject-v2',
        } };
      }, snapshotLinks: async () => assert.fail('unexpected link audit') }),
      log: async () => {},
    },
  });
  assert.equal(result, 0);
  assert.equal(JSON.parse(output[0]).processed[0].status, 'classified');
  const note = parseNote(await readFile(path.join(vault, relativePath), 'utf8'));
  assert.equal(note.body, body);
  assert.equal(note.data.custom, 'retained');
  assert.equal(note.data.primary_topic, '개발 워크플로');
  assert.equal(note.data.title, 'Original');
  assert.equal(note.data.summary, '노트가 직접 적어 둔 한 문장을 그대로 옮겨 온다.');
});

test('canonical source variants block duplicate publishes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase1-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  for (const dir of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const config = { ...defaultConfig({ home: root }), vault_path: vault, activation_approved_at: 'yes' };
  await saveConfig(config, { home: root, stateRoot });
  const errors = [];
  const cli = (args) => runCli(['--config-root', stateRoot, ...args], {
    home: root, write: () => {}, writeError: (value) => errors.push(value),
    deps: { notePublish: (args) => runNotePublish({ ...args, activation: async () => {}, apply: (opts) => applyTransaction({ ...opts, lockRoot: path.join(root, 'locks') }) }) },
  });
  const cases = [
    ['https://github.com/ChromeDevTools/demo', 'https://github.com/chromedevtools/demo'],
    ['https://arxiv.org/html/2611.29062v1', 'https://arxiv.org/abs/2611.29062v2', 'https://huggingface.co/papers/2611.29062'],
    ['https://youtu.be/dQw4w9WgXcQ?si=xyz', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
  ];
  for (const [index, variants] of cases.entries()) {
    for (const [variant, source] of variants.entries()) {
      const replacement = path.join(root, 'replacement.md');
      await writeFile(replacement, `---\nsource: ${source}\ncreated: 2026-01-01\n---\nBody\n`);
      const result = await cli(['note', 'publish', '--path', `00 수집함/${index}-${variant}.md`, '--source', source, '--replacement-file', replacement]);
      assert.equal(result, variant === 0 ? 0 : 1, errors.join(' '));
      if (variant) assert.equal(errors.at(-1), 'detail: 00 수집함/' + index + '-0.md');
      if (variant) assert.ok(errors.includes('duplicate_source'));
    }
  }
});

test('published YouTube input is queued and classified in place', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase1-youtube-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  for (const dir of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const config = { ...defaultConfig({ home: root }), vault_path: vault, activation_approved_at: 'yes' };
  await saveConfig(config, { home: root, stateRoot });
  const source = 'https://youtu.be/dQw4w9WgXcQ?si=xyz';
  const relativePath = '00 수집함/video.md';
  const replacement = path.join(root, 'replacement.md');
  await writeFile(replacement, `---\nsource: ${source}\ncreated: 2026-01-01\n---\n# Original\n`);
  const output = [];
  const deps = {
    notePublish: (args) => runNotePublish({ ...args, activation: async () => {}, apply: (opts) => applyTransaction({ ...opts, lockRoot: path.join(root, 'locks') }) }),
    process: (args) => processNote({ ...args, complete: async () => ({ value: {
      primary_topic: '개발 워크플로', secondary_topics: [], summary: 'generated', resource_form: null, taxonomy_version: 'subject-v2',
    } }) }),
    log: async () => {},
  };
  const cli = (args) => runCli(['--config-root', stateRoot, ...args], { home: root, deps, write: (value) => output.push(value), writeError: assert.fail });
  assert.equal(await cli(['note', 'publish', '--path', relativePath, '--source', source, '--replacement-file', replacement]), 0);
  assert.equal(JSON.parse(output.at(-1)).classification_input, 'queued');
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.ok(String(url).startsWith('https://www.youtube.com/oembed?'));
    return new Response(JSON.stringify({ title: 'Video', author_name: 'Channel' }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = oldFetch; });
  assert.equal(await cli(['worker', '--once']), 0);
  assert.equal(JSON.parse(output.at(-1)).processed[0].status, 'classified');
  const note = parseNote(await readFile(path.join(vault, relativePath), 'utf8'));
  assert.equal(note.body, '# Original\n');
  assert.equal(note.data.primary_topic, '개발 워크플로');
});

test('isolated config root refuses setup but routes service commands', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase1-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const args of [['--config-root', root, 'setup'], ['setup', '--config-root', root]]) {
    const errors = [];
    assert.equal(await runCli(args, { home: root, write: assert.fail, writeError: (value) => errors.push(value), deps: { ask: assert.fail, install: assert.fail } }), 2);
    assert.match(errors[0], /LaunchAgent.*--config-root/u);
  }
  for (const command of ['install', 'uninstall', 'status']) {
    const calls = [];
    const result = await runCli(['--config-root', root, 'service', command], {
      home: root, write: () => {}, writeError: assert.fail,
      deps: {
        loadRuntime: async () => ({}),
        install: async () => { calls.push('install'); return 'plist'; },
        uninstall: async () => { calls.push('uninstall'); },
        status: async () => { calls.push('status'); return {}; },
      },
    });
    assert.equal(result, 0);
    assert.deepEqual(calls, [command]);
  }
});
