import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseNote } from '../src/note.js';
import { processNote } from '../src/processor.js';
import { fetchVerifiedPublicInput, isVerifiedPublicMessages, queuePublicInput } from '../src/public-input.js';
import { compileTagVocabulary, normalizeTagSuggestion, parseSuggestions, suggestTags, suggestionPath } from '../src/tag-suggestions.js';

const README = 'A local-first memory server. It speaks MCP and\nstores everything in **SQLite** on your machine. See ![[embed]] and <img src=x> [docs](http://docs.test).';
const VOCABULARY = 'version: 1\ngroups:\n  - name: 비교/메모리\n    features: [특성/mcp, 특성/로컬우선]\n  - name: 비교/검색\n    features: [특성/mcp]\n  - name: 비교/그래프\n';
const SOURCE = 'https://github.com/example/memory';
const NOTE = `---\nsource: ${SOURCE}\ntags:\n  - 기존\n---\n# 메모리 [서버]\n\n본문입니다.\n`;
const answer = { groups: [{ tag: '비교/메모리', quote: 'local-first memory server', features: [{ tag: '특성/mcp', quote: 'It speaks MCP and stores everything' }, { tag: '특성/로컬우선', quote: 'works offline forever' }] }] };
const subject = { primary_topic: '개발 워크플로', secondary_topics: [], summary: '요약', resource_form: '도구', taxonomy_version: 'subject-v2' };

const fetchImpl = async (url) => {
  const value = String(url).endsWith('/readme')
    ? { encoding: 'base64', content: Buffer.from(README).toString('base64'), size: Buffer.byteLength(README), sha: createHash('sha1').update(`blob ${Buffer.byteLength(README)}\0${README}`).digest('hex') }
    : { private: false, visibility: 'public', full_name: 'example/memory' };
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
};

async function fixture(t, { note = NOTE, name = '메모리.md', vocabulary = VOCABULARY } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'tag-suggestions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['00 수집함', '10 노트', '90 검토', 'state']) await mkdir(path.join(root, directory));
  const stateRoot = path.join(root, 'state');
  if (vocabulary) await writeFile(path.join(stateRoot, 'comparison-tags.yaml'), vocabulary);
  const relativePath = `00 수집함/${name}`;
  await writeFile(path.join(root, relativePath), note);
  const config = { vault_path: root, vault_name: 'fixture', paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토' }, local_only_folders: [], max_note_bytes: 102_400, providers: {}, tag_suggestions: { enabled: true } };
  const review = () => readFile(path.join(root, suggestionPath(config)), 'utf8');
  return { root, stateRoot, config, relativePath, review, read: (file) => readFile(path.join(root, file), 'utf8'), publicEvidence: await fetchVerifiedPublicInput(SOURCE, { fetchImpl }) };
}
const replying = (value, calls = []) => async (options) => { calls.push(options); return { value }; };

test('only vocabulary tags whose quoted words are in the source survive', () => {
  const vocabulary = compileTagVocabulary({ version: 1, groups: [{ name: '비교/메모리', features: ['특성/mcp'] }, { name: '비교/검색', features: ['특성/로컬우선'] }, { name: '비교/그래프' }] });
  const run = (groups) => normalizeTagSuggestion({ groups }, { vocabulary, evidenceText: README });
  assert.deepEqual(run([{ tag: '비교/메모리', quote: 'memory server', features: [{ tag: '특성/mcp', quote: 'speaks MCP and stores' }, { tag: '특성/로컬우선', quote: 'local-first' }] }]),
    [{ tag: '비교/메모리', quote: 'memory server', features: [{ tag: '특성/mcp', quote: 'speaks MCP and stores' }] }]);
  assert.deepEqual(run([{ tag: '비교/없는군', quote: 'memory server' }, { tag: '비교/메모리', quote: 'made up words' }, { tag: '비교/검색', quote: 'on' }]), []);
  assert.equal(run(['비교/메모리', '비교/검색', '비교/그래프'].map((tag) => ({ tag, quote: 'memory server' }))).length, 2);
  assert.throws(() => run(undefined), { code: 'malformed_ai_response' });
  assert.throws(() => compileTagVocabulary({ version: 1, groups: [{ name: '비교/메모리', features: ['mcp'] }] }), { code: 'invalid_tag_vocabulary' });
});

test('a suggestion goes to the review list and never into the note', async (t) => {
  const s = await fixture(t);
  const calls = [];
  const result = await suggestTags({ ...s, complete: replying(answer, calls) });
  assert.equal(result.status, 'suggested');
  assert.equal(await s.read(s.relativePath), NOTE);
  const { items } = parseSuggestions(await s.review());
  assert.deepEqual(items.map(({ checked, target, tags }) => ({ checked, target, tags })), [{ checked: false, target: '00 수집함/메모리', tags: ['비교/메모리', '특성/mcp'] }]);
  assert.match(await s.review(), /\[\[00 수집함\/메모리\|메모리\]\]/u);
  assert.ok(isVerifiedPublicMessages(calls[0].messages));
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /본문입니다|기존|메모리 \[서버\]|수집함/u);
});

test('newer suggestions come first, repeats replace, and ticked items stay as they are', async (t) => {
  const s = await fixture(t);
  await suggestTags({ ...s, complete: replying(answer) });
  await writeFile(path.join(s.root, '00 수집함/둘째.md'), NOTE);
  await suggestTags({ ...s, relativePath: '00 수집함/둘째.md', complete: replying(answer) });
  await suggestTags({ ...s, complete: replying({ groups: [{ tag: '비교/검색', quote: 'memory server' }] }) });
  const listed = parseSuggestions(await s.review()).items;
  assert.deepEqual(listed.map(({ target, tags }) => [target, tags[0]]), [['00 수집함/둘째', '비교/메모리'], ['00 수집함/메모리', '비교/검색']]);
  const ticked = (await s.review()).replaceAll('- [ ]', '- [x]');
  await writeFile(path.join(s.root, suggestionPath(s.config)), ticked);
  assert.equal((await suggestTags({ ...s, complete: replying(answer) })).status, 'already_approved');
  assert.equal(await s.review(), ticked);
});

test('source wording cannot add links, embeds or markup to the list', async (t) => {
  const s = await fixture(t);
  await assert.rejects(suggestTags({ ...s, publicEvidence: { ...s.publicEvidence }, complete: replying(answer) }), { code: 'public_source_unverifiable' });
  await suggestTags({ ...s, complete: replying({ groups: [{ tag: '비교/메모리', quote: 'See ![[embed]] and <img src=x> [docs](http://docs.test).' }] }) });
  assert.match(await s.review(), / {4}- `비교\/메모리` — See !embed and img src=x docs\(http:\/\/docs\.test\)\.\n/u);
});

test('protected, already tagged and unlinkable notes are skipped before the model is called', async (t) => {
  const never = async () => assert.fail('model called');
  const locked = await fixture(t, { note: NOTE.replace('tags:', 'classification_locked: true\ntags:') });
  await assert.rejects(suggestTags({ ...locked, complete: never }), { code: 'protected_note' });
  const listed = await fixture(t);
  listed.config.local_only_folders = [listed.relativePath];
  await assert.rejects(suggestTags({ ...listed, complete: never }), { code: 'protected_note' });
  const tagged = await fixture(t, { note: NOTE.replace('기존', '비교/검색') });
  assert.equal((await suggestTags({ ...tagged, complete: never })).status, 'already_tagged');
  const hash = await fixture(t, { name: 'C# 메모.md' });
  assert.equal((await suggestTags({ ...hash, complete: never })).status, 'unlinkable_path');
});

test('classification succeeds with or without a usable suggestion', async (t) => {
  const run = async (options, second) => {
    const s = await fixture(t, options);
    if (options?.disabled) s.config.tag_suggestions.enabled = false;
    await queuePublicInput({ ...s, source: SOURCE, text: NOTE });
    let calls = 0;
    const complete = async () => { calls += 1; if (calls === 1) return { value: subject }; return second(); };
    const result = await processNote({ ...s, complete, fetchImpl });
    assert.equal(result.status, 'classified', JSON.stringify(result));
    assert.equal(result.input_consumed, true);
    assert.equal(parseNote(await s.read(s.relativePath)).data.primary_topic, '개발 워크플로');
    return { s, result, calls };
  };
  const good = await run({}, () => ({ value: answer }));
  assert.equal(good.result.tag_suggestion, 'suggested');
  assert.equal(parseSuggestions(await good.s.review()).items.length, 1);
  assert.equal((await run({}, () => { throw Object.assign(new Error('down'), { code: 'provider_unreachable' }); })).result.tag_suggestion, 'failed:provider_unreachable');
  assert.equal((await run({}, () => ({ value: { groups: [] } }))).result.tag_suggestion, 'no_match');
  assert.equal((await run({ vocabulary: null }, () => assert.fail('model called'))).result.tag_suggestion, 'failed:tag_vocabulary_missing');
  const off = await run({ disabled: true }, () => assert.fail('model called'));
  assert.equal(off.calls, 1);
  assert.equal(Object.hasOwn(off.result, 'tag_suggestion'), false);
  assert.deepEqual(await readdir(path.join(off.s.root, '90 검토')), []);
});
