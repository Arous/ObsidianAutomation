import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

import { contentHash, parseNote, updateFrontmatter } from '../src/note.js';
import { listTransactions } from '../src/vault.js';
import * as processor from '../src/processor.js';
import { loadTaxonomy } from '../src/taxonomy.js';

const NOW = new Date('2026-08-21T12:34:56.000Z');

function config(root) {
  return {
    vault_name: 'dev',
    vault_path: root,
    paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토', bases: '95 베이스' },
    max_note_bytes: 102_400,
    max_folder_depth: 2,
    confidence: { existing: 0.60, new_category: 0.80 },
    local_only_folders: ['00 수집함/비공개'],
    providers: { primary: 'openai', fallback: 'local' },
  };
}

async function makeVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-process-'));
  for (const directory of ['00 수집함', '10 노트/개발/Node.js', '90 검토']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  return root;
}

function markdown(data, body) {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body}`;
}

function aiResult(overrides = {}) {
  return {
    title: 'Node.js 스트림 정리',
    summary: '스트림 처리 핵심 요약',
    note_type: 'reference',
    primary_domain: '개발',
    domains: ['개발'],
    topics: ['Node.js', '스트림'],
    tags: ['개발', '자바스크립트'],
    folder_segments: ['개발', 'Node.js'],
    related_notes: ['[[10 노트/개발/기존]]'],
    confidence: 0.60,
    reason: '기존 개발 노트와 직접 관련됨',
    ...overrides,
  };
}

async function renameIn(root, from, to) {
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
}

test('successful classification preserves body and user metadata in one recoverable transaction', async () => {
  const root = await makeVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/메모.md';
  const body = '# 원래 H1\n\n본문과 [[기존 링크]]는 그대로입니다.  \n';
  await writeFile(path.join(root, source), markdown({ source: '직접 작성', custom: 'keep' }, body));
  await writeFile(path.join(root, '10 노트/개발/기존.md'), markdown({
    title: '기존', domains: ['개발'], related_notes: [], classification_locked: false,
  }, '# 기존\n'));

  const result = await processor.processNote({
    config: config(root),
    stateRoot,
    relativePath: source,
    now: () => NOW,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult() }),
    moveFile: (from, to) => renameIn(root, from, to),
  });

  assert.equal(result.status, 'classified');
  assert.equal(result.path, '10 노트/개발/Node.js/Node.js 스트림 정리.md');
  const finalText = await readFile(path.join(root, result.path), 'utf8');
  const final = parseNote(finalText);
  assert.equal(final.body, body);
  assert.equal(final.data.source, '직접 작성');
  assert.equal(final.data.custom, 'keep');
  assert.equal(final.data.classification_status, 'classified');
  assert.equal(final.data.classification_provider, 'openai');
  assert.equal(final.data.content_hash, contentHash(finalText));
  assert.deepEqual(final.data.related_notes, ['[[10 노트/개발/기존]]']);
  const related = parseNote(await readFile(path.join(root, '10 노트/개발/기존.md'), 'utf8'));
  assert.deepEqual(related.data.related_notes, ['[[10 노트/개발/Node.js/Node.js 스트림 정리]]']);
  assert.equal((await listTransactions(stateRoot)).length, 1);
  await access(path.join(root, '95 베이스/개발.base'));
});

test('classification allows provider requests up to ten minutes', async () => {
  const root = await makeVault();
  const source = '00 수집함/느린 로컬 모델.md';
  await writeFile(path.join(root, source), markdown({}, '# 느린 로컬 모델\n'));

  const result = await processor.processNote({
    config: config(root),
    stateRoot: path.join(root, '.state'),
    relativePath: source,
    complete: async ({ timeoutMs }) => {
      if (!(timeoutMs >= 600_000)) {
        const error = new Error('timed out');
        error.code = 'provider_unreachable';
        throw error;
      }
      return { provider: 'local', model: 'local-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
    moveFile: (from, to) => renameIn(root, from, to),
    now: () => NOW,
  });

  assert.equal(result.status, 'classified');
});

test('classification prompt matches the configured depth below the notes root', async () => {
  const root = await makeVault();
  const source = '00 수집함/폴더 깊이.md';
  await writeFile(path.join(root, source), markdown({}, '# 폴더 깊이\n'));
  let systemPrompt;

  await processor.processNote({
    config: { ...config(root), max_folder_depth: 2 },
    stateRoot: path.join(root, '.state'),
    relativePath: source,
    dryRun: true,
    complete: async ({ messages }) => {
      systemPrompt = messages[0].content;
      return { provider: 'openai', model: 'gpt-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
  });

  assert.match(systemPrompt, /folder_segments는 "10 노트"를 제외하고 primary_domain부터 최대 2단계/u);
});

test('an unchanged managed note is skipped by body hash', async () => {
  const root = await makeVault();
  const relativePath = '10 노트/개발/기존.md';
  const base = markdown({ classification_status: 'classified' }, '# 그대로\n');
  await writeFile(path.join(root, relativePath), updateFrontmatter(base, { content_hash: contentHash(base) }));
  await writeFile(path.join(root, '95 베이스'), 'not a directory');
  let calls = 0;
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath,
    complete: async () => { calls += 1; },
  });
  assert.equal(result.status, 'unchanged');
  assert.equal(calls, 0);
});

test('a body change while AI is running discards the stale result', async () => {
  const root = await makeVault();
  const source = '00 수집함/변경.md';
  const original = markdown({}, '# 처음\n');
  const changed = markdown({}, '# 사용자가 바꿈\n');
  await writeFile(path.join(root, source), original);
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => {
      await writeFile(path.join(root, source), changed);
      return { provider: 'openai', model: 'gpt-test', value: aiResult({ related_notes: [] }) };
    },
    moveFile: (from, to) => renameIn(root, from, to),
  });
  assert.equal(result.status, 'rescheduled');
  assert.equal(await readFile(path.join(root, source), 'utf8'), changed);
});

test('a provider failure cannot overwrite a body changed while the request was running', async () => {
  const root = await makeVault();
  const source = '00 수집함/실패 중 변경.md';
  const original = markdown({}, '# 처음\n');
  const changed = markdown({}, '# 사용자가 바꿈\n');
  await writeFile(path.join(root, source), original);
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => {
      await writeFile(path.join(root, source), changed);
      const error = new Error('offline');
      error.code = 'provider_unreachable';
      throw error;
    },
  });
  assert.equal(result.status, 'rescheduled');
  assert.equal(await readFile(path.join(root, source), 'utf8'), changed);
});

test('a symlink swap while AI is running is discarded without touching the target', async () => {
  const root = await makeVault();
  const source = '00 수집함/교체.md';
  const original = markdown({}, '# 같은 본문\n');
  const outsideRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-outside-note-'));
  const outside = path.join(outsideRoot, 'outside.md');
  await writeFile(path.join(root, source), original);
  await writeFile(outside, original);
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => {
      await rm(path.join(root, source));
      await symlink(outside, path.join(root, source));
      return { provider: 'openai', model: 'gpt-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
  });
  assert.equal(result.status, 'rescheduled');
  assert.equal(await readFile(outside, 'utf8'), original);
});

test('a symlink escape during the initial read is rejected before any provider request', async () => {
  const root = await makeVault();
  const source = '00 수집함/초기 교체.md';
  const original = markdown({}, '# 원본\n');
  const outsideRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-outside-initial-'));
  const outside = path.join(outsideRoot, 'secret.md');
  await writeFile(path.join(root, source), original);
  await writeFile(outside, markdown({}, '# 외부 비밀\n'));
  let calls = 0;
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    readText: async () => {
      await rm(path.join(root, source));
      await symlink(outside, path.join(root, source));
      return readFile(outside, 'utf8');
    },
    complete: async () => { calls += 1; },
  });
  assert.equal(result.error, 'unsafe_path');
  assert.equal(calls, 0);
});

test('three provider failures retry twice and then move the unchanged body to Review', async () => {
  const root = await makeVault();
  let relativePath = '00 수집함/실패.md';
  const body = '# 실패해도 보존\n';
  await writeFile(path.join(root, relativePath), markdown({}, body));
  const fail = async () => { const error = new Error('secret response body'); error.code = 'provider_unreachable'; throw error; };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await processor.processNote({
      config: config(root), stateRoot: path.join(root, '.state'), relativePath,
      complete: fail, now: () => NOW, moveFile: (from, to) => renameIn(root, from, to),
    });
    assert.equal(result.status, attempt < 3 ? 'retry' : 'review');
    relativePath = result.path;
  }
  const reviewed = parseNote(await readFile(path.join(root, relativePath), 'utf8'));
  assert.equal(reviewed.body, body);
  assert.equal(reviewed.data.classification_attempts, 3);
  assert.equal(reviewed.data.classification_error, 'provider_unreachable');
  assert.equal(relativePath.startsWith('90 검토/'), true);
});

test('low confidence records the suggestion and reason without adopting the AI title', async () => {
  const root = await makeVault();
  const source = '00 수집함/원래 파일명.md';
  await writeFile(path.join(root, source), markdown({}, '# 본문\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult({ confidence: 0.59, related_notes: [] }) }),
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  assert.equal(result.path, '90 검토/원래 파일명.md');
  const reviewed = parseNote(await readFile(path.join(root, result.path), 'utf8')).data;
  assert.equal(reviewed.classification_status, 'review');
  assert.equal(reviewed.classification_suggested_folder, '개발/Node.js');
  assert.equal(reviewed.classification_reason, '기존 개발 노트와 직접 관련됨');
});

test('a new subfolder under an existing domain still requires 0.80 confidence', async () => {
  const root = await makeVault();
  const source = '00 수집함/새 폴더.md';
  await writeFile(path.join(root, source), markdown({}, '# 본문\n'));
  await writeFile(path.join(root, '10 노트/개발/기존.md'), markdown({ domains: ['개발'] }, '# 기존\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult({
      confidence: 0.79, folder_segments: ['개발', '새 하위'], related_notes: [],
    }) }),
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  assert.equal(result.status, 'review');
  assert.equal(result.path.startsWith('90 검토/'), true);
});

test('a low-confidence new domain does not create its domain Base before approval', async () => {
  const root = await makeVault();
  const source = '00 수집함/새 분야.md';
  await writeFile(path.join(root, source), '# 본문\n');
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult({
      primary_domain: '천문학', domains: ['천문학'], folder_segments: ['천문학'],
      confidence: 0.79, related_notes: [],
    }) }),
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  assert.equal(result.status, 'review');
  await assert.rejects(access(path.join(root, '95 베이스/천문학.base')));
  await access(path.join(root, '95 베이스/검토.base'));
});

test('a renamed reclassification removes old backlinks and rewrites retained ones', async () => {
  const root = await makeVault();
  const source = '10 노트/개발/A.md';
  const backlink = '[[10 노트/개발/A]]';
  await writeFile(path.join(root, source), markdown({
    title: 'A', domains: ['개발'], related_notes: ['[[10 노트/개발/B]]', '[[10 노트/개발/C]]'],
    classification_status: 'classified', content_hash: 'old',
  }, '# 변경됨\n'));
  await writeFile(path.join(root, '10 노트/개발/B.md'), markdown({
    title: 'B', domains: ['개발'], related_notes: [backlink],
  }, '# B\n'));
  await writeFile(path.join(root, '10 노트/개발/C.md'), markdown({
    title: 'C', domains: ['개발'], related_notes: [backlink],
  }, '# C\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult({
      title: 'A2', folder_segments: ['개발'], related_notes: ['[[10 노트/개발/C]]'], confidence: 0.9,
    }) }),
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  const related = parseNote(await readFile(path.join(root, '10 노트/개발/B.md'), 'utf8'));
  assert.deepEqual(related.data.related_notes, []);
  const retained = parseNote(await readFile(path.join(root, '10 노트/개발/C.md'), 'utf8'));
  assert.deepEqual(retained.data.related_notes, ['[[10 노트/개발/A2]]']);
  assert.equal(result.path, '10 노트/개발/A2.md');
});

test('a configured local-only folder stays local-only after classification and movement', async () => {
  const root = await makeVault();
  await mkdir(path.join(root, '00 수집함/비공개'));
  const source = '00 수집함/비공개/고정.md';
  await writeFile(path.join(root, source), markdown({}, '# 비공개\n'));
  const first = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async ({ localOnly }) => {
      assert.equal(localOnly, true);
      return { provider: 'local', model: 'local-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  const classifiedText = await readFile(path.join(root, first.path), 'utf8');
  assert.equal(parseNote(classifiedText).data.local_only, true);
  await writeFile(path.join(root, first.path), classifiedText.replace('# 비공개', '# 비공개 변경'));
  let routedLocally = false;
  await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: first.path, dryRun: true,
    complete: async ({ localOnly }) => {
      routedLocally = localOnly;
      return { provider: 'local', model: 'local-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
  });
  assert.equal(routedLocally, true);
});

test('cloud prompts do not expose local-only notes or their Base-only domains', async () => {
  const root = await makeVault();
  await mkdir(path.join(root, '95 베이스'));
  await writeFile(path.join(root, '95 베이스/비밀.base'), 'views: []\n');
  await writeFile(path.join(root, '10 노트/개발/private.md'), markdown({
    title: '비밀', domains: ['비밀'], local_only: true,
  }, '# 비밀 내용\n'));
  const source = '00 수집함/public.md';
  await writeFile(path.join(root, source), '# 공개 내용\n');
  let prompt;
  await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async ({ messages }) => {
      prompt = JSON.parse(messages[1].content);
      return { provider: 'openai', model: 'gpt-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
  });
  assert.equal(prompt.related_note_candidates.some(({ title }) => title === '비밀'), false);
  assert.equal(prompt.existing_domains.includes('비밀'), false);
});

test('unsafe configured vault roots stop before indexing or provider access', async () => {
  const root = await makeVault();
  const outside = await mkdtemp(path.join(tmpdir(), 'obsidian-external-index-'));
  await writeFile(path.join(outside, 'secret.md'), markdown({ title: '외부 비밀' }, '# 외부 비밀\n'));
  const source = '00 수집함/public.md';
  await writeFile(path.join(root, source), '# 공개 내용\n');
  const cfg = config(root);
  cfg.paths.notes = `../${path.basename(outside)}`;
  let calls = 0;
  const result = await processor.processNote({
    config: cfg, stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async () => { calls += 1; },
  });
  assert.deepEqual(result, { status: 'review', path: source, error: 'unsafe_path' });
  assert.equal(calls, 0);
});

test('every Review exit from a local-only folder preserves the local policy', async (t) => {
  for (const scenario of ['low-confidence', 'third-failure', 'malformed']) {
    await t.test(scenario, async () => {
      const root = await makeVault();
      await mkdir(path.join(root, '00 수집함/비공개'));
      const source = `00 수집함/비공개/${scenario}.md`;
      const data = scenario === 'third-failure'
        ? { classification_status: 'retrying', classification_attempts: 2 }
        : {};
      const original = scenario === 'malformed' ? '---\ntags: [broken\n---\n비밀' : markdown(data, '# 비밀\n');
      await writeFile(path.join(root, source), original);
      const result = await processor.processNote({
        config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
        complete: async ({ localOnly }) => {
          assert.equal(localOnly, true);
          if (scenario === 'third-failure') {
            const error = new Error('offline');
            error.code = 'provider_unreachable';
            throw error;
          }
          return { provider: 'local', model: 'local-test', value: aiResult({
            confidence: 0.59, related_notes: [],
          }) };
        },
        moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
      });
      assert.equal(result.path.startsWith('90 검토/로컬 전용/'), true);
      const reviewed = await readFile(path.join(root, result.path), 'utf8');
      if (scenario === 'malformed') {
        assert.equal(reviewed, original);
      } else {
        assert.equal(parseNote(reviewed).data.local_only, true);
      }
    });
  }
});

test('the current note is never offered as its own related-note candidate', async () => {
  const root = await makeVault();
  const source = '10 노트/개발/self.md';
  await writeFile(path.join(root, source), markdown({
    title: 'self', domains: ['개발'], classification_status: 'classified', content_hash: 'old',
  }, '# shared vocabulary\n'));
  let candidates;
  await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async ({ messages }) => {
      candidates = JSON.parse(messages[1].content).related_note_candidates;
      return { provider: 'openai', model: 'gpt-test', value: aiResult({
        title: 'self', folder_segments: ['개발'], confidence: 0.9, related_notes: [],
      }) };
    },
  });
  assert.equal(candidates.some(({ link }) => link === '[[10 노트/개발/self]]'), false);
});

test('oversized existing notes are excluded from related-note indexing', async () => {
  const root = await makeVault();
  const source = '00 수집함/index.md';
  await writeFile(path.join(root, source), '# 짧은 본문\n');
  await writeFile(path.join(root, '10 노트/개발/huge.md'), '# shared\n'.repeat(100));
  const cfg = config(root);
  cfg.max_note_bytes = 100;
  let candidates;
  await processor.processNote({
    config: cfg, stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async ({ messages }) => {
      candidates = JSON.parse(messages[1].content).related_note_candidates;
      return { provider: 'openai', model: 'gpt-test', value: aiResult({ confidence: 0.9, related_notes: [] }) };
    },
  });
  assert.equal(candidates.some(({ link }) => link.endsWith('/huge]]')), false);
});

test('approved Review metadata moves, renames, and locks without calling AI', async () => {
  const root = await makeVault();
  const source = '90 검토/승인.md';
  await writeFile(path.join(root, source), markdown({
    title: '승인된 제목',
    primary_domain: '개발',
    domains: ['개발'],
    topics: [],
    tags: [],
    related_notes: [],
    classification_status: 'approved',
    classification_suggested_folder: '개발/수동',
  }, '# 승인 본문\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => { throw new Error('AI must not be called'); },
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  assert.equal(result.path, '10 노트/개발/수동/승인된 제목.md');
  const approved = parseNote(await readFile(path.join(root, result.path), 'utf8')).data;
  assert.equal(approved.classification_locked, true);
  assert.equal(approved.classification_provider, 'manual');
});

test('an approved unsafe folder stays in Review and never calls AI', async () => {
  const root = await makeVault();
  const source = '90 검토/unsafe.md';
  await writeFile(path.join(root, source), markdown({
    title: '안전하지 않은 승인',
    primary_domain: '개발',
    domains: ['개발'],
    related_notes: [],
    classification_status: 'approved',
    classification_suggested_folder: '개발/A|B',
  }, '# 본문\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => { throw new Error('AI must not be called'); },
    dryRun: true,
  });
  assert.equal(result.status, 'dry-run');
  assert.equal(result.action, 'review');
  assert.equal(result.path, source);
  assert.equal(result.error, 'unsafe_path');
});

test('an approved unsafe secondary domain also stays in Review', async () => {
  const root = await makeVault();
  const source = '90 검토/unsafe-domain.md';
  await writeFile(path.join(root, source), markdown({
    title: '안전하지 않은 분야',
    primary_domain: '개발',
    domains: ['개발', '../escape'],
    related_notes: [],
    classification_status: 'approved',
    classification_suggested_folder: '개발/수동',
  }, '# 본문\n'));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source,
    complete: async () => { throw new Error('AI must not be called'); },
  });
  assert.equal(result.status, 'review');
  assert.equal(result.path, source);
  assert.equal(result.error, 'unsafe_path');
});

test('an approved move failure rolls back through its one recovery journal', async () => {
  const root = await makeVault();
  const stateRoot = path.join(root, '.state');
  const source = '90 검토/move-fail.md';
  const original = markdown({
    title: '이동 실패', primary_domain: '개발', domains: ['개발'], related_notes: [],
    classification_status: 'approved', classification_suggested_folder: '개발/수동',
  }, '# 본문\n');
  await writeFile(path.join(root, source), original);
  const cliError = new Error('CLI failed');
  cliError.code = 'cli_failed';
  await assert.rejects(processor.processNote({
    config: config(root), stateRoot, relativePath: source,
    complete: async () => { throw new Error('AI must not be called'); },
    moveFile: async () => { throw cliError; },
  }), { code: 'cli_failed' });
  const journals = await listTransactions(stateRoot);
  assert.equal(journals.length, 1);
  assert.equal(journals[0].status, 'restored');
  assert.equal(await readFile(path.join(root, source), 'utf8'), original);
});

test('an oversized note is routed without being loaded into memory', async () => {
  const root = await makeVault();
  const source = '00 수집함/huge.md';
  await writeFile(path.join(root, source), 'x'.repeat(32));
  const cfg = config(root);
  cfg.max_note_bytes = 10;
  let reads = 0;
  const result = await processor.processNote({
    config: cfg, stateRoot: path.join(root, '.state'), relativePath: source,
    readText: async () => { reads += 1; throw new Error('must not read'); },
    moveFile: (from, to) => renameIn(root, from, to), now: () => NOW,
  });
  assert.equal(result.status, 'review');
  assert.equal(result.error, 'note_too_large');
  assert.equal(reads, 0);
});

test('dry-run reports a proposal without touching the vault', async () => {
  const root = await makeVault();
  const source = '00 수집함/dry.md';
  const original = markdown({}, '# 미리보기\n');
  await writeFile(path.join(root, source), original);
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async () => ({ provider: 'openai', model: 'gpt-test', value: aiResult({ related_notes: [] }) }),
  });
  assert.equal(result.status, 'dry-run');
  assert.equal(result.proposed_path, '10 노트/개발/Node.js/Node.js 스트림 정리.md');
  assert.equal(await readFile(path.join(root, source), 'utf8'), original);
});

test('an invalid-note dry-run does not create a missing Review directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-dry-review-'));
  await mkdir(path.join(root, '00 수집함'), { recursive: true });
  await mkdir(path.join(root, '10 노트'), { recursive: true });
  const source = '00 수집함/low.md';
  await writeFile(path.join(root, source), markdown({}, '   '));
  const result = await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async () => { throw new Error('provider must not be called'); },
  });
  assert.equal(result.action, 'review');
  await assert.rejects(access(path.join(root, '90 검토')));
});

test('validation and iCloud read failures make no provider request', async (t) => {
  for (const fixture of [
    { name: 'empty', text: '---\ntitle: only\n---\n  ', code: 'empty_body' },
    { name: 'yaml', text: '---\ntags: [broken\n---\n본문', code: 'invalid_yaml' },
    { name: 'large', text: '가'.repeat(40_000), code: 'note_too_large', max: 10 },
  ]) {
    await t.test(fixture.name, async () => {
      const root = await makeVault();
      const source = `00 수집함/${fixture.name}.md`;
      await writeFile(path.join(root, source), fixture.text);
      const cfg = config(root);
      if (fixture.max) cfg.max_note_bytes = fixture.max;
      let calls = 0;
      const result = await processor.processNote({
        config: cfg, stateRoot: path.join(root, '.state'), relativePath: source,
        complete: async () => { calls += 1; }, moveFile: (from, to) => renameIn(root, from, to),
      });
      assert.equal(result.status, 'review');
      assert.equal(result.error, fixture.code);
      assert.equal(calls, 0);
      assert.equal(await readFile(path.join(root, result.path), 'utf8').then((text) => parseNote(text).body).catch(() => fixture.text), fixture.name === 'yaml' ? fixture.text : parseNote(fixture.text).body);
    });
  }

  await t.test('iCloud read error', async () => {
    const root = await makeVault();
    let calls = 0;
    const error = new Error('file not downloaded');
    error.code = 'EIO';
    const result = await processor.processNote({
      config: config(root), stateRoot: path.join(root, '.state'), relativePath: '00 수집함/cloud.md',
      readText: async () => { throw error; }, complete: async () => { calls += 1; },
    });
    assert.deepEqual(result, { status: 'retry', path: '00 수집함/cloud.md', error: 'read_failed' });
    assert.equal(calls, 0);
  });
});

test('local-only folders are passed through to the provider decision', async () => {
  const root = await makeVault();
  await mkdir(path.join(root, '00 수집함/비공개'));
  const source = '00 수집함/비공개/a.md';
  await writeFile(path.join(root, source), markdown({}, '# 비공개\n'));
  let localOnly;
  await processor.processNote({
    config: config(root), stateRoot: path.join(root, '.state'), relativePath: source, dryRun: true,
    complete: async (request) => {
      localOnly = request.localOnly;
      return { provider: 'local', model: 'local-test', value: aiResult({ related_notes: [] }) };
    },
  });
  assert.equal(localOnly, true);
});

test('classification prompt and response validation share the active taxonomy registry', async () => {
  const root = await makeVault();
  const source = '00 수집함/taxonomy.md';
  await writeFile(path.join(root, source), markdown({}, '# AI 코딩 에이전트와 MCP\n'));
  const cfg = { ...config(root), taxonomy: { enabled: true } };
  const taxonomy = await loadTaxonomy();
  let validated;

  const result = await processor.processNote({
    config: cfg,
    taxonomy,
    stateRoot: path.join(root, '.state'),
    relativePath: source,
    dryRun: true,
    complete: async ({ messages, validate }) => {
      const request = JSON.parse(messages[1].content);
      assert.match(messages[0].content, /domains는 primary_domain을 첫 값으로 최대 2개/u);
      assert.match(messages[0].content, /title에는 콜론을 포함한 파일명 금지문자를 사용하지 않는다/u);
      assert.deepEqual(request.taxonomy.primary_domains, ['소프트웨어 공학', '인공지능', '프런트엔드 개발']);
      assert.equal(request.taxonomy.tags.architecture.includes('ai-agent'), true);
      assert.equal(request.taxonomy.tags.architecture.includes('model-routing'), true);
      assert.equal(request.taxonomy.tags.interface.includes('oauth'), false);
      assert.equal(request.taxonomy.topics.shared.includes('ai-coding-agent'), true);
      assert.deepEqual(request.taxonomy.limits, {
        domains: 2, tags_total: 6, tags_per_category: 2, topics_suggested: [2, 5], topics_hard: 8, entities: 5,
      });
      const value = {
        ...aiResult({
          primary_domain: '소프트웨어 공학',
          domains: ['소프트웨어 공학'],
          folder_segments: ['소프트웨어 공학', '개발 도구'],
          tags: ['AI 에이전트', 'MCP'],
          topics: ['코딩 에이전트'],
          related_notes: [],
        }),
        entities: ['claude-code'],
        platforms: ['TypeScript'],
        deployment: ['셀프호스팅'],
      };
      validated = validate(value);
      return { provider: 'openai', model: 'gpt-test', value };
    },
  });

  assert.deepEqual(validated.tags, ['ai-agent', 'mcp']);
  assert.deepEqual(result.classification.topics, ['ai-coding-agent']);
  assert.deepEqual(result.classification.entities, ['Claude Code']);
  assert.deepEqual(result.classification.platforms, ['typescript']);
  assert.deepEqual(result.classification.deployment, ['self-hosted']);
});

test('successful writes record generated taxonomy candidates but dry-runs do not', async () => {
  const root = await makeVault();
  const source = '00 수집함/candidate.md';
  await writeFile(path.join(root, source), markdown({}, '# 후보 태그\n'));
  const cfg = { ...config(root), taxonomy: { enabled: true } };
  const taxonomy = await loadTaxonomy();
  const records = [];
  const options = {
    config: cfg,
    taxonomy,
    stateRoot: path.join(root, '.state'),
    relativePath: source,
    now: () => NOW,
    recordCandidates: async (...args) => records.push(args),
    complete: async () => ({
      provider: 'openai',
      model: 'gpt-test',
      value: aiResult({
        primary_domain: '소프트웨어 공학',
        domains: ['소프트웨어 공학'],
        folder_segments: ['소프트웨어 공학', '개발 도구'],
        topics: [],
        tags: ['새 태그'],
        related_notes: [],
        confidence: 0.9,
      }),
    }),
  };

  await processor.processNote({ ...options, dryRun: true });
  const result = await processor.processNote({
    ...options,
    moveFile: (from, to) => renameIn(root, from, to),
  });

  assert.equal(result.status, 'classified');
  assert.equal(records.length, 1);
  assert.equal(records[0][1], result.path);
  assert.deepEqual(records[0][2], [{ field: 'tags', value: '새 태그', proposed: null, reason: 'unknown' }]);
  assert.deepEqual(parseNote(await readFile(path.join(root, result.path), 'utf8')).data.tags, []);
});
