import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.js';
import { parseNote } from '../src/note.js';
import { queuePublicInput } from '../src/public-input.js';
import { applyApprovedTags } from '../src/tag-approvals.js';
import { suggestionPath } from '../src/tag-suggestions.js';
import { createWorker } from '../src/worker.js';

const NOTE = '---\ntitle: 메모리\nsource: https://github.com/example/memory\ntags:\n  - 기존\n  - 비교/검색\n---\n# 메모리\n\n본문 그대로.\n';
const item = (target, { tick = 'x', tags = ['비교/메모리', '특성/mcp'] } = {}) => `- [${tick}] [[${target}|제목]]\n${tags.map((tag) => `    - \`${tag}\` — 근거\n`).join('')}`;

async function fixture(t, list, notes = { '00 수집함/메모리.md': NOTE }) {
  const root = await mkdtemp(path.join(tmpdir(), 'tag-approvals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['00 수집함', '10 노트/주제', '90 검토', 'state']) await mkdir(path.join(root, directory), { recursive: true });
  for (const [file, text] of Object.entries(notes)) await writeFile(path.join(root, file), text);
  const config = { vault_path: root, vault_name: 'fixture', paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토' }, local_only_folders: [], max_note_bytes: 102_400, scan_interval_minutes: 60, stability_seconds: 0 };
  const file = suggestionPath(config);
  if (list !== null) await writeFile(path.join(root, file), `# 태그 제안\n\n${list}`);
  const read = (name) => readFile(path.join(root, name), 'utf8');
  return { root, config, stateRoot: path.join(root, 'state'), file, read, tags: async (name) => parseNote(await read(name)).data.tags };
}

test('a ticked item tags the note and leaves the list; an unticked one stays', async (t) => {
  const waiting = item('00 수집함/다른', { tick: ' ' });
  const s = await fixture(t, `${item('00 수집함/메모리')}${waiting}`);
  const result = await applyApprovedTags(s);
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.applied, ['00 수집함/메모리.md']);
  assert.deepEqual(await s.tags('00 수집함/메모리.md'), ['비교/검색', '비교/메모리', '특성/mcp', '기존']);
  assert.equal(parseNote(await s.read('00 수집함/메모리.md')).body, parseNote(NOTE).body);
  assert.equal(await s.read(s.file), `# 태그 제안\n\n${waiting}`);
  assert.equal((await readdir(path.join(s.stateRoot, 'transactions'))).length, 1);
  assert.deepEqual((await applyApprovedTags(s)).status, 'idle');
});

test('removed tag lines are not applied and a hand-written tag is', async (t) => {
  const s = await fixture(t, item('00 수집함/메모리', { tags: ['비교/메모리', '생태계/codex', 'not-a-comparison'] }));
  await applyApprovedTags(s);
  assert.deepEqual(await s.tags('00 수집함/메모리.md'), ['비교/검색', '비교/메모리', '생태계/codex', '기존']);
});

test('existing tags keep their spelling in every form Obsidian accepts', async (t) => {
  const cases = [
    ['tags: [기존, 기존, 비교/검색]', ['비교/검색', '비교/메모리', '기존']],
    ['tags: [machine learning, 2026]', ['비교/메모리', 'machine learning', 2026]],
    ['tags: 기존, 둘째', ['비교/메모리', '기존', '둘째']],
    ['tags:', ['비교/메모리']],
    ['', ['비교/메모리']],
  ];
  for (const [line, wanted] of cases) {
    const s = await fixture(t, item('00 수집함/메모리', { tags: ['비교/메모리'] }), { '00 수집함/메모리.md': `---\ntitle: 메모리\n${line}\n---\n본문\n` });
    await applyApprovedTags(s);
    assert.deepEqual(await s.tags('00 수집함/메모리.md'), wanted, line);
  }
});

test('a moved note is found by its unique name; an ambiguous name is refused', async (t) => {
  const s = await fixture(t, item('00 수집함/메모리'));
  await rename(path.join(s.root, '00 수집함/메모리.md'), path.join(s.root, '10 노트/주제/메모리.md'));
  assert.deepEqual((await applyApprovedTags(s)).applied, ['10 노트/주제/메모리.md']);
  const both = await fixture(t, item('메모리'), { '00 수집함/메모리.md': NOTE, '10 노트/주제/메모리.md': NOTE });
  assert.deepEqual((await applyApprovedTags(both)).rejected, [{ target: '메모리', error: 'note_not_found' }]);
});

test('items that cannot be applied are unticked with the reason, once', async (t) => {
  const locked = NOTE.replace('title: 메모리', 'title: 메모리\nlocal_only: true');
  const s = await fixture(t, [item('00 수집함/잠금'), item('../밖/파일'), item('00 수집함/없음'), item('00 수집함/메모리', { tags: [] })].join(''), { '00 수집함/잠금.md': locked, '00 수집함/메모리.md': NOTE });
  const result = await applyApprovedTags(s);
  assert.equal(result.status, 'rejected');
  assert.equal(result.rejected.length, 4);
  const list = await s.read(s.file);
  assert.equal(list.match(/- \[ \] /gu).length, 4);
  assert.equal(list.match(/⚠️ 적용하지 못했습니다/gu).length, 4);
  assert.equal(await s.read('00 수집함/잠금.md'), locked);
  assert.equal(await s.read('00 수집함/메모리.md'), NOTE);
  await writeFile(path.join(s.root, s.file), list.replaceAll('- [ ]', '- [x]'));
  await applyApprovedTags(s);
  assert.equal((await s.read(s.file)).match(/⚠️/gu).length, 4);
});

test('a note still queued for classification waits', async (t) => {
  const s = await fixture(t, item('00 수집함/메모리'), {});
  await writeFile(path.join(s.root, '00 수집함/메모리.md'), NOTE);
  await queuePublicInput({ ...s, relativePath: '00 수집함/메모리.md', source: 'https://github.com/example/memory', text: NOTE });
  const before = await s.read(s.file);
  assert.equal((await applyApprovedTags(s)).status, 'deferred');
  assert.equal(await s.read('00 수집함/메모리.md'), NOTE);
  assert.equal(await s.read(s.file), before);
});

test('the worker applies approvals at startup and after an edit, and waits for them on close', async (t) => {
  const s = await fixture(t, item('00 수집함/메모리', { tick: ' ' }));
  const watchers = new Map();
  const errors = [];
  let runs = 0;
  let finished = 0;
  const worker = createWorker({
    ...s,
    process: async () => assert.fail('no note is queued'),
    watchFactory: (directory, _options, listener) => { watchers.set(path.basename(directory), listener); return { close() {} }; },
    stabilityMs: 1,
    approvals: { path: s.file, run: async () => { runs += 1; await applyApprovedTags(s); finished += 1; } },
    onError: (error) => errors.push(error),
  });
  await worker.start();
  await worker.idle();
  assert.equal(runs, 1);
  await writeFile(path.join(s.root, s.file), item('00 수집함/메모리'));
  watchers.get('90 검토')('change', '태그 제안.md'.normalize('NFD'));
  watchers.get('90 검토')('change', '다른 검토.md');
  await worker.idle();
  assert.equal(runs, 2);
  assert.ok((await s.tags('00 수집함/메모리.md')).includes('비교/메모리'));
  watchers.get('90 검토')('change', '태그 제안.md');
  watchers.get('90 검토')('change', '태그 제안.md');
  await worker.closeAndWait();
  assert.equal(runs, finished);
  assert.deepEqual(errors, []);
});

test('tags commands validate their arguments and never send a protected note', async (t) => {
  const s = await fixture(t, null, { '00 수집함/메모리.md': NOTE, '00 수집함/잠금.md': NOTE.replace('title: 메모리', 'local_only: true') });
  const calls = [];
  const out = [];
  const deps = {
    loadRuntime: async () => s.config, stateRoot: () => s.stateRoot,
    fetchPublicInput: async (source) => { calls.push(source); return { text: 'x' }; },
    suggestTags: async (options) => { calls.push(options.dryRun); return { status: 'dry-run' }; },
  };
  const run = (...args) => runCli(['tags', ...args], { deps, write: (value) => out.push(value), writeError: () => {} });
  assert.equal(await run('suggest', '--path', '00 수집함/메모리.md', '--dry-run'), 0);
  assert.deepEqual(calls, ['https://github.com/example/memory', true]);
  assert.notEqual(await run('suggest', '--path', '00 수집함/잠금.md'), 0);
  assert.equal(calls.length, 2);
  for (const args of [['suggest'], ['suggest', '--path'], ['apply', '--path', 'x'], ['apply', '--dry-run'], ['suggest', '--path', 'a.md', 'b']]) assert.equal(await run(...args), 2);
  assert.equal(await run('apply'), 0);
  assert.equal(JSON.parse(out.at(-1)).status, 'idle');
});
