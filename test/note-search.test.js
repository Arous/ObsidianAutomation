import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  SearchError,
  countFieldConceptTf,
  extractQueryConcepts,
  extractSnippets,
  indexFieldSlots,
  parseScopes,
  scoreDocumentBm25F,
  searchNotes,
  tokenizeKoEn,
} from '../src/note-search.js';
import * as cli from '../src/cli.js';
import { parseNote } from '../src/note.js';

const INBOX = '00 수집함';
const NOTES = '10 노트';
const REVIEW = '90 검토';

async function makeVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'note-search-'));
  for (const directory of [INBOX, NOTES, REVIEW]) await mkdir(path.join(root, directory), { recursive: true });
  const write = async (relativePath, frontmatter, body = '본문') => {
    const absolutePath = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, `---\n${frontmatter.trim()}\n---\n${body}\n`);
  };
  await write(`${NOTES}/tools/agent-router.md`, [
    'title: 에이전트 라우터',
    'primary_topic: 개발 워크플로',
    'secondary_topics: [모델·추론·최적화]',
    'note_type: 도구 분석',
    'verdict: trial',
    'tags: [routing, agents]',
    'classification_confidence: 0.91',
    'updated: 2026-11-10',
    'summary: 요청을 단계로 분류한다.',
  ].join('\n'), '요청을 단계로 보내는 **라우터** 설명.');
  await write(`${NOTES}/tools/spec-kit.md`, [
    'title: Spec Kit',
    'primary_topic: 개발 워크플로',
    'secondary_topics: []',
    'note_type: 도구 분석',
    'verdict: hold',
    'tags: [spec]',
    'updated: 2026-11-12',
    'summary: 스펙 단계만 담당한다.',
  ].join('\n'), '스펙 작성 워크플로.');
  await write(`${INBOX}/draft.md`, [
    'title: 초안',
    'primary_topic: 프런트엔드 개발',
    'tags: [ui]',
    'updated: 2026-11-13',
  ].join('\n'), 'UI 시안 초안.');
  await write(`${REVIEW}/broken.md`, 'title: [미닫힘', '본문');
  return root;
}

test('search filters by frontmatter, topic, tag and projects fields', async () => {
  const vaultRoot = await makeVault();
  try {
    const result = await searchNotes({
      vaultRoot,
      roots: [INBOX, NOTES, REVIEW],
      fields: [{ key: 'verdict', value: 'trial' }],
      projection: ['title', 'verdict'],
      limit: 10,
    });
    assert.equal(result.scanned, 4);
    assert.equal(result.matched, 1);
    assert.deepEqual(result.notes, [{ path: `${NOTES}/tools/agent-router.md`, title: '에이전트 라우터', verdict: 'trial' }]);
    assert.deepEqual(result.errors, [{ path: `${REVIEW}/broken.md`, code: 'invalid_yaml' }]);

    const byTopic = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      topics: ['모델·추론·최적화'],
      limit: 10,
    });
    assert.deepEqual(byTopic.notes.map((note) => note.path), [`${NOTES}/tools/agent-router.md`]);

    const byTag = await searchNotes({ vaultRoot, roots: [INBOX, NOTES], tags: ['spec'], limit: 10 });
    assert.deepEqual(byTag.notes.map((note) => note.path), [`${NOTES}/tools/spec-kit.md`]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('search sorts by updated, honors limit and reports truncation', async () => {
  const vaultRoot = await makeVault();
  try {
    const result = await searchNotes({
      vaultRoot,
      roots: [INBOX, NOTES],
      text: '단계',
      limit: 1,
    });
    assert.ok(result.matched >= 1);
    assert.equal(result.returned, 1);
    assert.equal(result.truncated, true);

    const ordered = await searchNotes({ vaultRoot, roots: [INBOX, NOTES], limit: 10, projection: ['title'] });
    assert.deepEqual(ordered.notes.map((note) => note.path), [
      `${INBOX}/draft.md`,
      `${NOTES}/tools/spec-kit.md`,
      `${NOTES}/tools/agent-router.md`,
    ]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('search does not follow symlinked notes or directories', async () => {
  const vaultRoot = await makeVault();
  const outside = await mkdtemp(path.join(tmpdir(), 'note-search-outside-'));
  try {
    await writeFile(path.join(outside, 'secret.md'), '---\ntitle: 비밀\n---\n본문\n');
    await symlink(outside, path.join(vaultRoot, NOTES, 'external'));
    await symlink(path.join(outside, 'secret.md'), path.join(vaultRoot, NOTES, 'secret.md'));
    const result = await searchNotes({ vaultRoot, roots: [NOTES], limit: 10 });
    assert.equal(result.notes.some((note) => note.path.endsWith('secret.md')), false);
    assert.equal(result.notes.some((note) => note.path.includes('external')), false);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('note search CLI emits JSON and rejects invalid arguments', async () => {
  const vaultRoot = await makeVault();
  const config = {
    vault_path: vaultRoot,
    paths: { inbox: INBOX, notes: NOTES, review: REVIEW },
  };
  const output = [];
  try {
    const code = await cli.runCli(
      ['note', 'search', '--field', 'verdict=hold', '--json'],
      {
        deps: { load: async () => config },
        write: (line) => output.push(line),
        writeError: () => {},
      },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(output.join('\n'));
    assert.equal(parsed.matched, 1);
    assert.equal(parsed.notes[0].path, `${NOTES}/tools/spec-kit.md`);

    const invalid = await cli.runCli(
      ['note', 'search', '--limit', '0'],
      { deps: { load: async () => config }, write: () => {}, writeError: () => {} },
    );
    assert.equal(invalid, 1);

    const badScope = await cli.runCli(
      ['note', 'search', '--scope', 'everywhere'],
      { deps: { load: async () => config }, write: () => {}, writeError: () => {} },
    );
    assert.equal(badScope, 2);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('M05 backward compatibility, v2 metadata, classification_state, and pre-limit counts', async () => {
  const vaultRoot = await makeVault();
  try {
    await mkdir(path.join(vaultRoot, 'LORE'), { recursive: true });
    await mkdir(path.join(vaultRoot, 'Second Brain'), { recursive: true });
    await writeFile(
      path.join(vaultRoot, 'LORE', 'secret-lore.md'),
      '---\ntitle: LORE 에이전트\nprimary_topic: 개발 워크플로\ntaxonomy_version: subject-v2\nresource_form: 글\nupdated: 2026-11-20\n---\nLORE 본문.\n',
    );
    await writeFile(
      path.join(vaultRoot, 'Second Brain', 'personal.md'),
      '---\ntitle: 개인 메모\nprimary_topic: 개발 워크플로\ntaxonomy_version: subject-v2\nupdated: 2026-11-21\n---\n개인 메모 본문.\n',
    );
    await writeFile(
      path.join(vaultRoot, NOTES, 'classified.md'),
      [
        '---',
        'title: 분류 완료 노트',
        'primary_topic: 개발 워크플로',
        'secondary_topics: [에이전트 실행·관리]',
        'resource_form: 도구',
        'taxonomy_version: subject-v2',
        'updated: 2026-11-15',
        'summary: 분류 완료 요약.',
        '---',
        '분류 완료 본문.',
      ].join('\n'),
    );

    const config = {
      vault_path: vaultRoot,
      paths: { inbox: INBOX, notes: NOTES, review: REVIEW },
    };
    const out = [];
    const code = await cli.runCli(
      ['note', 'search', '--limit', '2', '--json'],
      { deps: { load: async () => config }, write: (line) => out.push(line), writeError: () => {} },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(out.join('\n'));

    // Default --scope all includes review (broken.md) and excludes LORE / Second Brain
    assert.equal(parsed.schema, 'obsidian-automation.note-search.v2');
    assert.equal(parsed.status, 'partial');
    assert.equal(parsed.complete, false);
    assert.equal(parsed.unreadableCount, 1);
    assert.equal(parsed.omittedErrorCount, 0);
    assert.equal(parsed.query, null);
    assert.equal(parsed.scanned, 5);
    assert.equal(parsed.matched, 4);
    assert.equal(parsed.returned, 2);
    assert.equal(parsed.truncated, true);

    // notes[] stays strictly { path, ...projection } with no v2 ranking keys
    for (const note of parsed.notes) {
      assert.equal('score' in note, false);
      assert.equal('scope' in note, false);
      assert.equal('snippets' in note, false);
    }

    // counts aggregated across ALL 4 matches BEFORE limit=2 slicing
    assert.equal(parsed.counts.totalMatched, 4);
    assert.equal(parsed.counts.returned, 2);
    assert.equal(parsed.counts.omitted, 2);
    assert.deepEqual(parsed.counts.byScope, { inbox: 1, notes: 3 });
    assert.deepEqual(parsed.counts.byClassificationState, { classified: 1, unclassified: 3 });
    assert.deepEqual(parsed.counts.byPrimaryTopic, { '개발 워크플로': 3, '프런트엔드 개발': 1 });
    assert.deepEqual(parsed.counts.byResourceForm, { 도구: 1 });

    // results[] includes classification_state and scope
    assert.equal(parsed.results[0].path, `${NOTES}/classified.md`);
    assert.equal(parsed.results[0].scope, 'notes');
    assert.equal(parsed.results[0].classification_state, 'classified');
    assert.equal(parsed.results[0].resource_form, '도구');
    assert.equal(parsed.results[1].path, `${INBOX}/draft.md`);
    assert.equal(parsed.results[1].scope, 'inbox');
    assert.equal(parsed.results[1].classification_state, 'unclassified');
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('parseScopes supports combinable scopes, lore, second-brain, and rejects invalid tokens', async () => {
  const config = { paths: { inbox: INBOX, notes: NOTES, review: REVIEW } };
  assert.deepEqual(parseScopes(undefined, config), {
    scopes: ['inbox', 'notes', 'review'],
    roots: [INBOX, NOTES, REVIEW],
    scopeByRoot: { [INBOX]: 'inbox', [NOTES]: 'notes', [REVIEW]: 'review' },
  });
  assert.deepEqual(parseScopes('notes,all', config).scopes, ['notes', 'inbox', 'review']);
  assert.deepEqual(parseScopes('lore,second-brain', config), {
    scopes: ['lore', 'second_brain'],
    roots: ['LORE', 'Second Brain'],
    scopeByRoot: { LORE: 'lore', 'Second Brain': 'second_brain' },
  });

  for (const bad of ['', '   ', 'notes,', ',inbox', 'notes,,inbox', 'everywhere', 'second_brain']) {
    assert.throws(
      () => parseScopes(bad, config),
      (err) => err instanceof SearchError && err.code === 'invalid_scope',
    );
  }

  const vaultRoot = await makeVault();
  try {
    await mkdir(path.join(vaultRoot, 'LORE'), { recursive: true });
    await mkdir(path.join(vaultRoot, 'Second Brain'), { recursive: true });
    await writeFile(path.join(vaultRoot, 'LORE', 'lore-note.md'), '---\ntitle: Lore Entry\nupdated: 2026-11-20\n---\n본문\n');
    await writeFile(path.join(vaultRoot, 'Second Brain', 'sb-note.md'), '---\ntitle: Brain Entry\nupdated: 2026-11-21\n---\n본문\n');

    const fullConfig = { vault_path: vaultRoot, paths: { inbox: INBOX, notes: NOTES, review: REVIEW } };
    const out1 = [];
    assert.equal(await cli.runCli(
      ['note', 'search', '--scope', 'notes,inbox', '--json'],
      { deps: { load: async () => fullConfig }, write: (l) => out1.push(l), writeError: () => {} },
    ), 0);
    const r1 = JSON.parse(out1.join('\n'));
    assert.equal(r1.complete, true);
    assert.equal(r1.results.some((entry) => entry.scope === 'lore' || entry.scope === 'second_brain' || entry.scope === 'review'), false);

    const out2 = [];
    assert.equal(await cli.runCli(
      ['note', 'search', '--scope', 'second-brain', '--json'],
      { deps: { load: async () => fullConfig }, write: (l) => out2.push(l), writeError: () => {} },
    ), 0);
    const r2 = JSON.parse(out2.join('\n'));
    assert.equal(r2.matched, 1);
    assert.equal(r2.results[0].scope, 'second_brain');
    assert.deepEqual(r2.counts.byScope, { second_brain: 1 });

    // Invalid --sort and --snippets exit 2
    assert.equal(await cli.runCli(
      ['note', 'search', '--sort', 'bogus'],
      { deps: { load: async () => fullConfig }, write: () => {}, writeError: () => {} },
    ), 2);
    assert.equal(await cli.runCli(
      ['note', 'search', '--snippets', '4'],
      { deps: { load: async () => fullConfig }, write: () => {}, writeError: () => {} },
    ), 2);
    assert.equal(await cli.runCli(
      ['note', 'search', '--snippets', '-1'],
      { deps: { load: async () => fullConfig }, write: () => {}, writeError: () => {} },
    ), 2);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('tokenizeKoEn handles CamelCase, slug hash, KO suffix stripping, stopwords, and invalid_query', async () => {
  assert.deepEqual(tokenizeKoEn('AgentRouter'), ['agentrouter', 'agent', 'router']);
  assert.deepEqual(tokenizeKoEn('HTMLParser'), ['htmlparser', 'html', 'parser']);
  assert.deepEqual(
    tokenizeKoEn('agent-beacon-b3a86eab', { stripSlugHash: true }),
    ['agent-beacon', 'agent', 'beacon'],
  );
  assert.deepEqual(tokenizeKoEn('최적화하기'), ['최적화하기', '최적화']);
  assert.deepEqual(tokenizeKoEn('에이전트의'), ['에이전트의', '에이전트']);
  assert.deepEqual(
    tokenizeKoEn('에이전트 하네스 최적화하기 관련 노트 찾아줘', { isQuery: true }),
    ['에이전트', '하네스', '최적화'],
  );
  // All-stopwords query preserves original concepts
  assert.deepEqual(tokenizeKoEn('노트 정리', { isQuery: true }), ['노트', '정리']);

  for (const empty of ['', '   ', '\t\n', '---']) {
    assert.throws(
      () => tokenizeKoEn(empty, { isQuery: true }),
      (err) => err instanceof SearchError && err.code === 'invalid_query',
    );
  }

  const vaultRoot = await makeVault();
  const config = { vault_path: vaultRoot, paths: { inbox: INBOX, notes: NOTES, review: REVIEW } };
  try {
    const errs = [];
    const codeEmpty = await cli.runCli(
      ['note', 'search', '--query', ''],
      { deps: { load: async () => config }, write: () => {}, writeError: (line) => errs.push(line) },
    );
    assert.equal(codeEmpty, 1);
    assert.equal(errs[0], 'invalid_query');

    const codeSpace = await cli.runCli(
      ['note', 'search', '--query', '   '],
      { deps: { load: async () => config }, write: () => {}, writeError: () => {} },
    );
    assert.equal(codeSpace, 1);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('NEW-14 anti-double-counting positional slot TF, DF, and field length invariants', async () => {
  // Single Hangul inflected word is 1 slot and counts TF=1 (never 2)
  const koSlots = indexFieldSlots('최적화하기');
  assert.equal(koSlots.length, 1);
  assert.equal(koSlots[0].rawLower, '최적화하기');
  assert.equal(koSlots[0].key, '최적화');
  assert.deepEqual(
    { ...countFieldConceptTf(koSlots, extractQueryConcepts('최적화하기')) },
    { 최적화: 1 },
  );
  assert.deepEqual(
    { ...countFieldConceptTf(koSlots, extractQueryConcepts('최적화')) },
    { 최적화: 1 },
  );

  // CamelCase identifier has 2 atomic slots (no length inflation) and compound query counts TF=1 (never 2)
  const camelSlots = indexFieldSlots('AgentRouter');
  assert.equal(camelSlots.length, 2);
  assert.deepEqual(
    { ...countFieldConceptTf(camelSlots, extractQueryConcepts('agentrouter')) },
    { agentrouter: 1 },
  );
  assert.deepEqual(
    { ...countFieldConceptTf(camelSlots, extractQueryConcepts('AgentRouter')) },
    { agent: 1, router: 1 },
  );

  // Equal BM25F score for stem vs inflected single occurrence
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-new14-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    await writeFile(
      path.join(vaultRoot, NOTES, 'a-stem.md'),
      '---\ntitle: 노트\nupdated: 2026-11-10\nsummary: 최적화\n---\n본문\n',
    );
    await writeFile(
      path.join(vaultRoot, NOTES, 'b-inflected.md'),
      '---\ntitle: 노트\nupdated: 2026-11-10\nsummary: 최적화하기\n---\n본문\n',
    );
    const result = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '최적화하기',
    });
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].score, result.results[1].score);

    // Direct scoreDocumentBm25F check with phrase bonus
    const concepts = extractQueryConcepts('에이전트 하네스');
    const withoutPhrase = scoreDocumentBm25F({
      concepts,
      tfByField: { title_slug: { 에이전트: 1, 하네스: 1 } },
      lenByField: { title_slug: 2 },
      avgLenByField: { title_slug: 2 },
      dfByConcept: { 에이전트: 1, 하네스: 1 },
      docCount: 2,
      phraseMatch: false,
    });
    const withPhrase = scoreDocumentBm25F({
      concepts,
      tfByField: { title_slug: { 에이전트: 1, 하네스: 1 } },
      lenByField: { title_slug: 2 },
      avgLenByField: { title_slug: 2 },
      dfByConcept: { 에이전트: 1, 하네스: 1 },
      docCount: 2,
      phraseMatch: true,
    });
    assert.equal(Math.round((withPhrase - withoutPhrase) * 1e4) / 1e4, 4);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('relevance ranking prioritizes matchedConceptCount over BM25F score and supports --all-terms and --sort updated', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-rank-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    // Matches 2 concepts in body only
    await writeFile(
      path.join(vaultRoot, NOTES, 'two-concepts-body.md'),
      '---\ntitle: 일반 문서\nupdated: 2026-11-01\n---\n에이전트 하네스 구조를 설명한다.\n',
    );
    // Matches only 1 concept heavily repeated in title and summary
    await writeFile(
      path.join(vaultRoot, NOTES, 'one-concept-title.md'),
      '---\ntitle: 에이전트 에이전트 에이전트\nsummary: 에이전트 중심 요약\nupdated: 2026-11-20\n---\n에이전트 반복 설명.\n',
    );
    // Matches 2 concepts with exact phrase in title
    await writeFile(
      path.join(vaultRoot, NOTES, 'two-concepts-phrase.md'),
      '---\ntitle: 에이전트 하네스 가이드\nupdated: 2026-11-05\n---\n하네스 본문.\n',
    );
    // Only appears inside fenced code block and data URI -> must NOT match
    await writeFile(
      path.join(vaultRoot, NOTES, 'code-only.md'),
      [
        '---',
        'title: 코드 전용',
        'updated: 2026-11-25',
        '---',
        '```js',
        'const x = "에이전트 하네스";',
        '```',
        '![img](data:image/png;base64,에이전트하네스)',
      ].join('\n'),
    );

    const ranked = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '에이전트 하네스',
    });
    assert.deepEqual(
      ranked.results.map((r) => r.path),
      [
        `${NOTES}/two-concepts-phrase.md`,
        `${NOTES}/two-concepts-body.md`,
        `${NOTES}/one-concept-title.md`,
      ],
    );
    assert.equal(ranked.results[0].matched_concept_count, 2);
    assert.equal(ranked.results[1].matched_concept_count, 2);
    assert.equal(ranked.results[2].matched_concept_count, 1);
    assert.ok(ranked.results[0].score > ranked.results[1].score);

    const allTerms = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '에이전트 하네스',
      allTerms: true,
    });
    assert.deepEqual(
      allTerms.results.map((r) => r.path),
      [`${NOTES}/two-concepts-phrase.md`, `${NOTES}/two-concepts-body.md`],
    );

    const byUpdated = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '에이전트 하네스',
      sort: 'updated',
    });
    assert.equal(byUpdated.results[0].path, `${NOTES}/one-concept-title.md`);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('combines --text + --query via AND and supports --topic-any and case-insensitive --tag-any', async () => {
  const vaultRoot = await makeVault();
  const config = { vault_path: vaultRoot, paths: { inbox: INBOX, notes: NOTES, review: REVIEW } };
  try {
    // --text + --query AND
    const both = await searchNotes({
      vaultRoot,
      roots: [INBOX, NOTES],
      text: '단계',
      query: '스펙',
    });
    assert.deepEqual(both.results.map((r) => r.path), [`${NOTES}/tools/spec-kit.md`]);

    // CLI --topic-any (comma + repeatable) and --tag-any (case-insensitive OR)
    const out = [];
    const code = await cli.runCli(
      [
        'note', 'search',
        '--scope', 'notes,inbox',
        '--topic-any', '프런트엔드 개발,없는주제',
        '--topic-any', '모델·추론·최적화',
        '--tag-any', 'ROUTING,UI',
        '--json',
      ],
      { deps: { load: async () => config }, write: (l) => out.push(l), writeError: () => {} },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(out.join('\n'));
    assert.deepEqual(
      parsed.results.map((r) => r.path),
      [`${INBOX}/draft.md`, `${NOTES}/tools/agent-router.md`],
    );
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('extractSnippets skips frontmatter/code/comments/images, tracks headings, and caps UTF-16 length', () => {
  const longText = `에이전트 하네스 최적화 ${'추가 설명 문구 '.repeat(35)}`;
  const body = [
    '---',
    'title: 에이전트 하네스',
    '---',
    '# 개요',
    '<!-- 에이전트 하네스 주석',
    '여러 줄 주석 에이전트 하네스 -->',
    '![에이전트](https://example.com/a.png)',
    '```js',
    'const ignored = "에이전트 하네스 최적화";',
    '```',
    '## 핵심 설계',
    '단일 에이전트 언급.',
    '### 세부 구현',
    '에이전트 하네스 최적화 핵심 라인.',
    longText,
  ].join('\n');

  const concepts = extractQueryConcepts('에이전트 하네스 최적화');
  const snippets = extractSnippets(body, concepts, 2);
  assert.equal(snippets.length, 2);
  assert.equal(snippets[0].heading, '세부 구현');
  assert.equal(snippets[0].text, '에이전트 하네스 최적화 핵심 라인.');
  assert.equal(snippets[0].line, 14);
  assert.equal(snippets[1].heading, '세부 구현');
  assert.ok(snippets[1].text.length <= 240);
  assert.ok(snippets[1].text.endsWith('…'));

  assert.deepEqual(extractSnippets(body, concepts, 0), []);
  assert.deepEqual(extractSnippets(body, [], 2), []);
});

test('NEW-11 partial truthfulness reports unreadableCount, caps errors at 50, and prints # partial header in text mode', async () => {
  const vaultRoot = await makeVault();
  const config = { vault_path: vaultRoot, paths: { inbox: INBOX, notes: NOTES, review: REVIEW } };
  try {
    // 0 matches with 1 broken file -> text mode MUST print # partial header BEFORE # 0/...
    const lines = [];
    const code = await cli.runCli(
      ['note', 'search', '--query', '존재하지않는개념XYZ'],
      { deps: { load: async () => config }, write: (l) => lines.push(l), writeError: () => {} },
    );
    assert.equal(code, 0);
    assert.equal(lines[0], '# partial: unreadable=1');
    assert.ok(lines[1].startsWith('# 0/'));

    // 55 broken files -> errors capped at 50, omittedErrorCount = 5
    for (let i = 0; i < 54; i += 1) {
      await writeFile(path.join(vaultRoot, REVIEW, `broken-${String(i).padStart(2, '0')}.md`), '---\ntitle: [bad\n---\n');
    }
    const capped = await searchNotes({
      vaultRoot,
      roots: [REVIEW],
    });
    assert.equal(capped.status, 'partial');
    assert.equal(capped.complete, false);
    assert.equal(capped.unreadableCount, 55);
    assert.equal(capped.errors.length, 50);
    assert.equal(capped.omittedErrorCount, 5);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('P1-1 rejects scope root path escapes, symlinked roots, and symlinked intermediate directories', async () => {
  const vaultRoot = await makeVault();
  const outside = await mkdtemp(path.join(tmpdir(), 'note-search-p1-outside-'));
  const symlinkVault = path.join(outside, 'vault-link');
  try {
    await writeFile(path.join(outside, 'leak.md'), '---\ntitle: 유출\n---\n비밀 내용\n');

    // Invalid configured scope roots rejected by parseScopes
    for (const badRoot of ['', '   ', '/abs/path', '../outside', 'a/../b', './notes', 'a\\b', 'bad\u0000root']) {
      assert.throws(
        () => parseScopes('notes', { paths: { notes: badRoot } }),
        (err) => err instanceof SearchError && err.code === 'invalid_scope',
      );
    }

    // 1. Direct traversal root rejected by searchNotes without reading outside vault
    let readAttempted = false;
    await assert.rejects(
      () => searchNotes({
        vaultRoot,
        roots: ['../outside'],
        readFileImpl: async () => {
          readAttempted = true;
          return '';
        },
      }),
      (err) => err instanceof SearchError && err.code === 'invalid_scope',
    );
    assert.equal(readAttempted, false);

    // 2. Symlinked scope root rejected with SearchError('invalid_scope')
    await symlink(outside, path.join(vaultRoot, 'linked-root'));
    await assert.rejects(
      () => searchNotes({ vaultRoot, roots: ['linked-root'] }),
      (err) => err instanceof SearchError && err.code === 'invalid_scope',
    );

    // 3. Symlinked intermediate parent directory inside nested scope root rejected
    await mkdir(path.join(outside, 'nested-target'), { recursive: true });
    await writeFile(path.join(outside, 'nested-target', 'nested.md'), '---\ntitle: 중첩\n---\n내용\n');
    await mkdir(path.join(vaultRoot, 'nested-scope'), { recursive: true });
    await symlink(outside, path.join(vaultRoot, 'nested-scope', 'parent-link'));
    await assert.rejects(
      () => searchNotes({ vaultRoot, roots: ['nested-scope/parent-link/nested-target'] }),
      (err) => err instanceof SearchError && err.code === 'invalid_scope',
    );

    // Symlinked vaultRoot rejected with SearchError('invalid_vault')
    await symlink(vaultRoot, symlinkVault);
    await assert.rejects(
      () => searchNotes({ vaultRoot: symlinkVault, roots: [NOTES] }),
      (err) => err instanceof SearchError && err.code === 'invalid_vault',
    );

    // Missing optional scope root still returns empty results cleanly
    const missing = await searchNotes({ vaultRoot, roots: ['99 없는폴더'] });
    assert.equal(missing.scanned, 0);
    assert.equal(missing.matched, 0);
    assert.deepEqual(missing.results, []);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('P1-2 live searchNotes BM25F/TF outputs match countFieldConceptTf across CamelCase, slugs, and KO stems', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-p1-equiv-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    const docs = [
      {
        filename: 'agent-beacon-b3a86eab.md',
        title: 'AgentRouter 설계',
        primary_topic: '개발 워크플로',
        secondary_topics: ['최적화하기'],
        tags: ['AgentRouter', 'agent-beacon'],
        summary: 'AgentRouter 최적화하기 안내.',
        body: '본문에서 AgentRouter와 agent-beacon 최적화하기를 설명한다.',
      },
      {
        filename: 'plain-doc.md',
        title: '일반 문서',
        primary_topic: '일반',
        secondary_topics: [],
        tags: ['misc'],
        summary: 'agentrouter 및 최적화 요약.',
        body: 'agentbeacon 참고 및 최적화 본문.',
      },
    ];

    for (const doc of docs) {
      await writeFile(
        path.join(vaultRoot, NOTES, doc.filename),
        [
          '---',
          `title: ${doc.title}`,
          `primary_topic: ${doc.primary_topic}`,
          `secondary_topics: [${doc.secondary_topics.join(', ')}]`,
          `tags: [${doc.tags.join(', ')}]`,
          'updated: 2026-11-10',
          `summary: ${doc.summary}`,
          '---',
          doc.body,
        ].join('\n'),
      );
    }

    const queries = [
      'AgentRouter',
      'agentrouter',
      'agent-beacon-b3a86eab',
      'agentbeacon',
      '최적화하기',
      'AgentRouter 최적화하기',
    ];

    for (const query of queries) {
      const concepts = extractQueryConcepts(query);
      const normalizedPhrase = query.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

      // Reference computation using exported indexFieldSlots + countFieldConceptTf + scoreDocumentBm25F
      const perDoc = docs.map((doc) => {
        const stem = path.basename(doc.filename, '.md');
        const titleSlots = indexFieldSlots(doc.title);
        const stemSlots = indexFieldSlots(stem, { stripSlugHash: true, startGroupId: titleSlots.length });
        const fieldSlots = {
          title_slug: [...titleSlots, ...stemSlots],
          primary_topic: indexFieldSlots(doc.primary_topic),
          tags_entities: doc.tags.flatMap((tag, i) => indexFieldSlots(tag, { startGroupId: i * 100 })),
          secondary_topics: doc.secondary_topics.flatMap((t, i) => indexFieldSlots(t, { startGroupId: i * 100 })),
          summary: indexFieldSlots(doc.summary),
          body: indexFieldSlots(doc.body),
        };
        const lenByField = {};
        const tfByField = {};
        const matchedSet = new Set();
        for (const [name, slots] of Object.entries(fieldSlots)) {
          lenByField[name] = slots.length;
          const tf = countFieldConceptTf(slots, concepts);
          tfByField[name] = tf;
          for (const key of Object.keys(tf)) matchedSet.add(key);
        }
        const matchedTerms = concepts.filter((c) => matchedSet.has(c.key)).map((c) => c.key);
        const phraseMatch = Boolean(
          concepts.length >= 2
          && (
            doc.title.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim().includes(normalizedPhrase)
            || doc.summary.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim().includes(normalizedPhrase)
          ),
        );
        return { path: `${NOTES}/${doc.filename}`, lenByField, tfByField, matchedTerms, phraseMatch };
      });

      const fieldNames = ['title_slug', 'primary_topic', 'tags_entities', 'secondary_topics', 'summary', 'body'];
      const avgLenByField = {};
      for (const name of fieldNames) {
        avgLenByField[name] = perDoc.reduce((sum, d) => sum + d.lenByField[name], 0) / perDoc.length;
      }
      const dfByConcept = {};
      for (const doc of perDoc) {
        for (const key of doc.matchedTerms) dfByConcept[key] = (dfByConcept[key] ?? 0) + 1;
      }

      const expectedByPath = new Map();
      for (const doc of perDoc) {
        if (!doc.matchedTerms.length) continue;
        const score = scoreDocumentBm25F({
          concepts,
          tfByField: doc.tfByField,
          lenByField: doc.lenByField,
          avgLenByField,
          dfByConcept,
          docCount: perDoc.length,
          phraseMatch: doc.phraseMatch,
        });
        expectedByPath.set(doc.path, { score, matchedTerms: doc.matchedTerms });
      }

      const live = await searchNotes({ vaultRoot, roots: [NOTES], query });
      assert.equal(live.results.length, expectedByPath.size, `matched count mismatch for query="${query}"`);
      for (const result of live.results) {
        const expected = expectedByPath.get(result.path);
        assert.ok(expected, `unexpected result ${result.path} for query="${query}"`);
        assert.equal(result.score, expected.score, `BM25F score mismatch for ${result.path} query="${query}"`);
        assert.deepEqual(result.matched_terms, expected.matchedTerms, `matched_terms mismatch for ${result.path} query="${query}"`);
        assert.equal(result.matched_concept_count, expected.matchedTerms.length);
      }
    }
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('P2-1 HTML comment containing code fence does not hide subsequent visible heading or body', async () => {
  const body = '<!--\n```\n-->\n## Visible Heading\nvisible target';
  const snippets = extractSnippets(body, ['target'], 2);
  assert.deepEqual(snippets, [
    { line: 5, heading: 'Visible Heading', text: 'visible target' },
  ]);

  // Also verify stripIndexableBody in live searchNotes indexes visible text after commented fence
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-p2-comment-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    await writeFile(
      path.join(vaultRoot, NOTES, 'comment-fence.md'),
      `---\ntitle: 주석 펜스 테스트\nupdated: 2026-11-10\n---\n${body}\n`,
    );
    await writeFile(
      path.join(vaultRoot, NOTES, 'fence-with-comment.md'),
      [
        '---',
        'title: 코드블록 안 주석 테스트',
        'updated: 2026-11-10',
        '---',
        '```html',
        '<!-- unclosed inside code block',
        '```',
        '## After Code',
        'aftercode target',
      ].join('\n'),
    );

    const res1 = await searchNotes({ vaultRoot, roots: [NOTES], query: 'target' });
    assert.deepEqual(
      res1.results.map((r) => r.path).sort(),
      [`${NOTES}/comment-fence.md`, `${NOTES}/fence-with-comment.md`],
    );
    const commentNote = res1.results.find((r) => r.path === `${NOTES}/comment-fence.md`);
    assert.deepEqual(commentNote.snippets, [
      { line: 5, heading: 'Visible Heading', text: 'visible target' },
    ]);
    const codeNote = res1.results.find((r) => r.path === `${NOTES}/fence-with-comment.md`);
    assert.deepEqual(codeNote.snippets, [
      { line: 5, heading: 'After Code', text: 'aftercode target' },
    ]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('Round-2 P1-1 fast YAML falls back to parseNote on list indentation mismatches', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-yaml-indent-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });

    const invalidContent = '---\ntitle:\n  - one\n- two\nupdated: 2026-11-10\n---\n본문 target\n';
    assert.throws(() => parseNote(invalidContent), { code: 'invalid_yaml' });
    await writeFile(path.join(vaultRoot, NOTES, 'invalid-list.md'), invalidContent);

    const invalidRes = await searchNotes({ vaultRoot, roots: [NOTES], query: 'target' });
    assert.equal(invalidRes.complete, false);
    assert.equal(invalidRes.status, 'partial');
    assert.equal(invalidRes.unreadableCount, 1);
    assert.equal(invalidRes.matched, 0);
    assert.deepEqual(invalidRes.errors, [{ path: `${NOTES}/invalid-list.md`, code: 'invalid_yaml' }]);

    await rm(path.join(vaultRoot, NOTES, 'invalid-list.md'));

    const foldedContent = [
      '---',
      'title:',
      '- one',
      '  - two',
      'tags:',
      '- alpha',
      '  - beta',
      'secondary_topics:',
      '  - 개발 워크플로',
      '- 잘못된들여쓰기',
      '---',
      '본문 target',
    ].join('\n');
    const badSecondaryResContent = foldedContent;
    assert.throws(() => parseNote(badSecondaryResContent), { code: 'invalid_yaml' });
    await writeFile(path.join(vaultRoot, NOTES, 'bad-secondary.md'), badSecondaryResContent);

    const validFoldedContent = [
      '---',
      'title:',
      '- one',
      '  - two',
      'tags:',
      '- alpha',
      '  - beta',
      'updated: 2026-11-11',
      '---',
      '본문 target',
    ].join('\n');
    const expectedNote = parseNote(validFoldedContent);
    assert.deepEqual(expectedNote.data.title, ['one - two']);
    assert.deepEqual(expectedNote.data.tags, ['alpha - beta']);
    await writeFile(path.join(vaultRoot, NOTES, 'valid-folded.md'), validFoldedContent);

    const mixedRes = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: 'target',
      projection: ['title', 'tags'],
    });
    assert.equal(mixedRes.complete, false);
    assert.equal(mixedRes.unreadableCount, 1);
    assert.deepEqual(mixedRes.errors, [{ path: `${NOTES}/bad-secondary.md`, code: 'invalid_yaml' }]);
    assert.equal(mixedRes.matched, 1);
    assert.deepEqual(mixedRes.notes[0].title, expectedNote.data.title);
    assert.deepEqual(mixedRes.results[0].tags, expectedNote.data.tags);

    const noSplitTag = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      tags: ['beta'],
    });
    assert.equal(noSplitTag.matched, 0);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('R2-02 results[].sha256 matches exact disk bytes (CRLF, Unicode, frontmatter) and keeps notes[] unchanged', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-r2-02-sha256-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    const notePath = path.join(vaultRoot, NOTES, 'crlf-unicode.md');
    const crlfContent = [
      '---',
      'title: 에이전트 하네스 — UTF-8 🚀',
      'primary_topic: 개발 워크플로',
      'tags: [provenance, sha256]',
      'updated: 2026-12-06',
      'summary: CRLF와 유니코드 바이트 해시 검증 노트.',
      '---',
      '# 본문',
      '한글, 日本語, emoji 🧪, 그리고 CRLF 줄바꿈 보존 확인.',
      '',
    ].join('\r\n');
    await writeFile(notePath, crlfContent, 'utf8');

    const diskBytes = await readFile(notePath);
    const expectedSha256 = createHash('sha256').update(diskBytes).digest('hex');

    const result = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '에이전트 하네스',
      limit: 10,
    });

    assert.equal(result.schema, 'obsidian-automation.note-search.v2');
    assert.equal(result.results.length, 1);
    assert.match(result.results[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(result.results[0].sha256, expectedSha256);

    // Ensure notes[] projection remains strictly unchanged (no sha256 field added)
    assert.equal(result.notes.length, 1);
    assert.equal('sha256' in result.notes[0], false);
    assert.equal(Object.hasOwn(result.notes[0], 'sha256'), false);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('R2-02 readFileImpl returning string produces valid results[].sha256 without errors', async () => {
  const vaultRoot = await mkdtemp(path.join(tmpdir(), 'note-search-r2-02-mock-'));
  try {
    await mkdir(path.join(vaultRoot, NOTES), { recursive: true });
    const relativePath = `${NOTES}/mock-string.md`;
    const absolutePath = path.join(vaultRoot, NOTES, 'mock-string.md');
    // Create placeholder file on disk so listMarkdown and lstat see it
    await writeFile(absolutePath, '---\ntitle: placeholder\n---\n');

    const mockedText = '---\ntitle: 문자열 목 노트\nupdated: 2026-12-06\n---\n에이전트 하네스 문자열 테스트 본문.\n';
    const expectedSha256 = createHash('sha256').update(Buffer.from(mockedText, 'utf8')).digest('hex');
    const seenCalls = [];

    const result = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      query: '에이전트 하네스',
      readFileImpl: async (filePath, encoding) => {
        seenCalls.push({ filePath, encoding });
        return mockedText;
      },
    });

    assert.equal(result.status, 'ok');
    assert.equal(result.complete, true);
    assert.equal(result.errors.length, 0);
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].encoding, 'utf8');
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].path, relativePath);
    assert.match(result.results[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(result.results[0].sha256, expectedSha256);
    assert.equal('sha256' in result.notes[0], false);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});
