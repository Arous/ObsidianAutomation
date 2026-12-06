import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultConfig } from '../src/config.js';
import { contentHash, parseNote } from '../src/note.js';
import { runNotePublish, runNoteUpdate } from '../src/note-update.js';
import { processNote } from '../src/processor.js';
import { createWorker } from '../src/worker.js';
import { applySubjectManifest } from '../src/subject-manifest.js';
import { applyTransaction } from '../src/vault.js';

const classification = { primary_topic: '개발 워크플로', secondary_topics: [], summary: '공개 근거 요약', resource_form: '도구', taxonomy_version: 'subject-v2' };

test('producer-queued candidates with private frontmatter changes never enter another public classification request', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'subject-private-candidate-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault');
  const stateRoot = path.join(base, 'state');
  const lockRoot = path.join(base, 'locks');
  const config = { ...defaultConfig({ home: base }), vault_path: vault, vault_name: 'fixture', local_only_folders: [], stability_seconds: 0, scan_interval_minutes: 60,
    providers: { primary: 'openai', fallback: null, openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-6.1-terra', reasoning_effort: 'high', api_key: 'fixture-key' } } };
  for (const dir of ['00 수집함/restricted', '10 노트/개발 워크플로', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const apply = (options) => applyTransaction({ ...options, lockRoot });
  const activation = async () => ({ active: false });
  const date = new Date('2025-01-01T00:00:00.000Z');
  const candidates = [
    { relativePath: '00 수집함/locked.md', source: 'https://github.com/openai/openai-python', flag: 'classification_locked: true\n' },
    { relativePath: '00 수집함/local.md', source: 'https://github.com/openai/openai-go', flag: 'local_only: true\n' },
    { relativePath: '00 수집함/restricted/scope.md', source: 'https://github.com/openai/openai-java', flag: 'classification_input_policy: public_source_only\n' },
  ];
  const body = '# candidate body remains unchanged\n';
  const shared = { config, stateRoot, apply, activation };
  for (const item of candidates) {
    const prefix = `---\nsource: ${item.source}\ncreated: 2025-01-01\n`;
    item.original = `${prefix}source_title: ${'A'.repeat(400)}\n---\n${body}`;
    const result = await runNotePublish({ ...shared, relativePath: item.relativePath, source: item.source, replacementText: item.original });
    assert.equal(result.classification_input, 'queued');
    await utimes(path.join(vault, item.relativePath), date, date);
    const update = await runNoteUpdate({ ...shared, relativePath: item.relativePath, source: item.source, expectedText: item.original, replacementText: item.original });
    assert.equal(update.classification_input, 'queued');
    const fields = `title: PRIVATE_CANDIDATE_TITLE\nsummary: PRIVATE_CANDIDATE_SUMMARY\ntags: [PRIVATE_CANDIDATE_TAG]\ncontent_hash: ${contentHash(item.original)}\n${item.flag}`;
    const padding = 400 - Buffer.byteLength(fields);
    assert.ok(padding > 0);
    item.changed = `${prefix}${fields}source_title: ${'A'.repeat(padding)}\n---\n${body}`;
    assert.equal(Buffer.byteLength(item.changed), Buffer.byteLength(item.original));
    assert.equal(contentHash(item.changed), contentHash(item.original));
  }
  const main = { relativePath: '00 수집함/new.md', source: 'https://github.com/openai/openai-node' };
  const mainText = `---\nsource: ${main.source}\ncreated: 2025-01-01\nsource_title: PRIVATE_MAIN_TITLE\nseed: PRIVATE_MAIN_SEED\n---\nPRIVATE_MAIN_BODY\n`;
  assert.equal((await runNotePublish({ ...shared, ...main, replacementText: mainText })).classification_input, 'queued');
  for (const item of candidates) {
    const file = path.join(vault, item.relativePath);
    const before = await stat(file);
    await writeFile(file, item.changed);
    await utimes(file, date, date);
    const after = await stat(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  }
  config.local_only_folders = ['00 수집함/restricted'];
  const savedFetch = globalThis.fetch;
  const sourceRequests = [];
  const prompts = [];
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.startsWith('https://api.github.com/')) {
      sourceRequests.push(target);
      const value = target.endsWith('/readme')
        ? { encoding: 'base64', content: Buffer.from('PUBLIC_VERIFIED_REMOTE_ONLY').toString('base64'), sha: 'fixture-sha' }
        : { private: false, visibility: 'public', full_name: 'openai/openai-node' };
      return { ok: true, text: async () => JSON.stringify(value) };
    }
    assert.equal(target, 'https://api.openai.com/v1/chat/completions');
    prompts.push(options.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(classification) } }] }) };
  };
  t.after(() => { globalThis.fetch = savedFetch; });
  const results = [];
  const worker = createWorker({ config, stateRoot, stability: async () => {}, watchFactory: () => ({ on() {}, close() {} }), process: async (relativePath) => {
    const inspectLinks = async ({ phase, entry }) => phase === 'preflight'
      ? { complete: true, blocked: false, snapshot_sha256: entry.link_snapshot_sha256, unauthorized_writes: 0 }
      : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0 };
    const result = await processNote({ config, stateRoot, relativePath, inspectLinks, snapshotLinks: async () => [], moveFile: (from, to) => rename(path.join(vault, from), path.join(vault, to)) });
    results.push({ relativePath, ...result });
    return result;
  } });
  t.after(() => worker.close());
  await worker.start();
  await worker.idle();
  await worker.closeAndWait();
  assert.equal(results.find((result) => result.relativePath === main.relativePath)?.status, 'classified');
  for (const item of candidates.slice(0, 2)) assert.equal(results.find((result) => result.relativePath === item.relativePath)?.error, 'content_drift');
  assert.equal(results.some((result) => result.relativePath === candidates[2].relativePath), false);
  assert.equal(prompts.length, 1);
  assert.equal(sourceRequests.length, 2);
  assert.ok(sourceRequests.every((url) => url.includes('/openai/openai-node')));
  const prompt = prompts[0];
  assert.match(prompt, /PUBLIC_VERIFIED_REMOTE_ONLY/u);
  for (const secret of ['PRIVATE_CANDIDATE_TITLE', 'PRIVATE_CANDIDATE_SUMMARY', 'PRIVATE_CANDIDATE_TAG', 'PRIVATE_MAIN_TITLE', 'PRIVATE_MAIN_SEED', 'PRIVATE_MAIN_BODY', 'locked.md', 'local.md', 'scope.md', 'new.md']) assert.equal(prompt.includes(secret), false);
  for (const item of candidates) assert.equal(await readFile(path.join(vault, item.relativePath), 'utf8'), item.changed);
  const classified = parseNote(await readFile(path.join(vault, main.relativePath), 'utf8'));
  assert.equal(classified.body, parseNote(mainText).body);
  assert.equal(classified.data.primary_topic, classification.primary_topic);
  assert.deepEqual(classified.data.secondary_topics, classification.secondary_topics);
  assert.equal(classified.data.resource_form, classification.resource_form);
  assert.equal(classified.data.taxonomy_version, classification.taxonomy_version);
  assert.equal(Object.hasOwn(classified.data, 'summary'), false);
});

test('an existing public-source-only update without approved projection is held without remote requests', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'subject-public-source-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault');
  const stateRoot = path.join(base, 'state');
  const config = { ...defaultConfig({ home: base }), vault_path: vault, local_only_folders: [] };
  for (const dir of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const relativePath = '10 노트/private-main.md';
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const original = `---\nsource: ${source}\ncreated: 2025-01-01\nclassification_input_policy: public_source_only\ntitle: PRIVATE_TITLE\nseed: PRIVATE_SEED\nsummary: PRIVATE_SUMMARY\nrelated_notes: [PRIVATE_RELATED]\ntags: [PRIVATE_TAG]\n---\nPRIVATE_BODY\n`;
  const updated = original.replace('created:', 'accessed: 2025-01-02\ncreated:');
  await writeFile(path.join(vault, relativePath), original);
  const update = await runNoteUpdate({ config, stateRoot, relativePath, source, expectedText: original, replacementText: updated,
    apply: (options) => applyTransaction({ ...options, lockRoot: path.join(base, 'locks') }), activation: async () => ({ active: false }) });
  assert.equal(update.classification_input, 'held');
  let calls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw Error('unexpected remote request'); };
  t.after(() => { globalThis.fetch = savedFetch; });
  const result = await processNote({ config, stateRoot, relativePath, dryRun: true });
  assert.equal(result.error, 'input_not_authorized');
  assert.equal(calls, 0);
  assert.equal(await readFile(path.join(vault, relativePath), 'utf8'), updated);
});

test('guarded manifest application and a fresh fingerprint do not authorize existing private text', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'subject-guarded-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault'), stateRoot = path.join(base, 'state');
  const config = { ...defaultConfig({ home: base }), vault_path: vault, vault_name: 'fixture', local_only_folders: [] };
  for (const dir of ['00 수집함', '10 노트/개발 워크플로', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const from = '00 수집함/guarded.md', destination = '10 노트/개발 워크플로/guarded.md';
  const text = `---\nsource: ${source}\ncreated: 2025-01-01\ntitle: PRIVATE_TITLE\nsummary: PRIVATE_SUMMARY\ntags: [PRIVATE_TAG]\nrelated_notes: [PRIVATE_RELATED]\n---\nPRIVATE_BODY\n`;
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  await writeFile(path.join(vault, from), text);
  const entry = { id: 'guarded-fixture', decision: 'apply', path: from, destination, taxonomy_revision: 'subject-v2',
    source_sha256: sha(text), link_snapshot_sha256: 'e'.repeat(64), classification,
    authorization: { policy: 'approved_guarded_note', sha256: sha(text), scope: 'managed', locked: false, local_only: false, source } };
  let calls = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw Error('unexpected remote request'); };
  t.after(() => { globalThis.fetch = savedFetch; });
  const inspectLinks = async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: entry.link_snapshot_sha256, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0 };
  const manifest = { approved: true, taxonomy_revision: 'subject-v2', entries: [entry] };
  const applied = await applySubjectManifest({ config, stateRoot, manifest,
    process: (args) => processNote({ ...args, inspectLinks, moveFile: (a, b) => rename(path.join(vault, a), path.join(vault, b)) }) });
  assert.equal(applied.status, 'applied');
  assert.equal(calls, 0);
  const appliedText = await readFile(path.join(vault, destination), 'utf8');
  assert.equal(parseNote(appliedText).data.summary, 'PRIVATE_SUMMARY');
  assert.equal(parseNote(appliedText).body, parseNote(text).body);
  const replacement = appliedText.replace('created:', 'accessed: 2025-01-02\ncreated:');
  const update = await runNoteUpdate({ config, stateRoot, relativePath: destination, source, expectedText: appliedText, replacementText: replacement,
    apply: (options) => applyTransaction({ ...options, lockRoot: path.join(base, 'locks') }), activation: async () => ({ active: false }) });
  assert.equal(update.classification_input, 'held');
  const file = path.join(vault, destination), info = await stat(file);
  const key = sha(`${await realpath(vault)}\0${destination}`);
  await mkdir(path.join(stateRoot, 'public-inputs'), { recursive: true });
  await writeFile(path.join(stateRoot, 'public-inputs', `${key}.json`), JSON.stringify({ version: 1, path: destination, source, sha256: sha(replacement), size: info.size, mtime_ms: info.mtimeMs }));
  const result = await processNote({ config, stateRoot, relativePath: destination, dryRun: true });
  assert.equal(result.error, 'input_not_authorized');
  assert.equal(calls, 0);
  assert.equal(await readFile(file, 'utf8'), replacement);
});
