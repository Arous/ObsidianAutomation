import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../src/config.js';
import {
  bufferToInt8,
  cosineInt8,
  createEmbedClient,
  evaluateExternalPolicy,
  findRelatedNotes,
  hasSensitiveText,
  indexVault,
  int8ToBuffer,
  l2Normalize,
  meanNoteVector,
  normalizeTermCandidates,
  openSynapseDb,
  parseVaultNote,
  quantizeInt8,
  resolveNoteRow,
  searchSynapse,
  sectionRole,
  synapseStatus,
} from '../src/synapse/index.js';

function makeVec(seed, dim = 768) {
  const arr = new Float32Array(dim);
  arr[seed % dim] = 1;
  arr[(seed * 7 + 3) % dim] = 0.5;
  return quantizeInt8(arr);
}

function deterministicEmbedder(dim = 768) {
  const calls = [];
  const encode = (text) => {
    const arr = new Float32Array(dim);
    const s = String(text);
    for (let i = 0; i < s.length; i += 1) {
      const idx = (s.charCodeAt(i) * 31 + i) % dim;
      arr[idx] += 1;
    }
    return quantizeInt8(arr);
  };
  return {
    calls,
    async embedDocuments(items) {
      calls.push({ op: 'docs', count: items.length });
      return items.map((item) => encode(typeof item === 'string' ? item : `${item.title} ${item.text}`));
    },
    async embedQuery(query) {
      calls.push({ op: 'query', query });
      return encode(query);
    },
    async close() {},
  };
}

test('vectors normalize, quantize to int8, copy buffer safely, and average chunks', () => {
  const norm = l2Normalize([3, 4, 0, 0]);
  assert.ok(Math.abs(norm[0] - 0.6) < 1e-5);
  assert.ok(Math.abs(norm[1] - 0.8) < 1e-5);

  const q = quantizeInt8([3, 4, 0, 0]);
  assert.deepEqual([...q], [76, 102, 0, 0]);

  const qCopy = new Int8Array(q);
  const buf = int8ToBuffer(q);
  const restored = bufferToInt8(buf);
  buf[0] = 0;
  assert.equal(restored[0], 76);

  assert.ok(cosineInt8(qCopy, restored) > 0.99);
  assert.equal(cosineInt8(qCopy, new Int8Array([0, 0, 0, 0])), 0);

  const v1 = makeVec(1, 16);
  const v2 = makeVec(2, 16);
  const mean = meanNoteVector([v1, v2], 16);
  assert.equal(mean.length, 16);
  assert.ok(cosineInt8(mean, v1) > 0.5);
  assert.equal(meanNoteVector([], 16), null);
});

test('schema initializes FTS5 trigram search and cleans up via DELETE trigger', () => {
  const db = openSynapseDb(':memory:');
  try {
    db.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, indexed_at)
      VALUES ('10 노트/a.md', 'm', 'b', 'DoG', 'paper', '요약', '2026-12-16T00:00:00Z')
    `).run();
    const noteId = db.prepare('SELECT id FROM note').get().id;
    db.prepare(`
      INSERT INTO chunk(note_id, ord, section, role, content_hash, text, tokens_ko_en)
      VALUES (?, 0, '방법', 'mechanism', 'c1', '에이전트 과신 탐지를 위한 DAG 평가 기법', '에이전트 과신 탐지 dag 평가 기법')
    `).run(noteId);

    const hits = db.prepare(`SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ?`).all('"과신 탐지"');
    assert.equal(hits.length, 1);

    db.prepare('DELETE FROM note WHERE id = ?').run(noteId);
    const afterDelete = db.prepare(`SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ?`).all('"과신 탐지"');
    assert.equal(afterDelete.length, 0);
  } finally {
    db.close();
  }
});

test('parser maps H2 roles, normalizes terms, extracts GitHub/arXiv entities, and detects local_only', () => {
  assert.equal(sectionRole('한계와 위험'), 'problem');
  assert.equal(sectionRole('저자가 다루지 않은 한계'), 'problem');
  assert.equal(sectionRole('개념과 동작 방식'), 'mechanism');
  assert.equal(sectionRole('연결과 후속 질문'), 'question');
  assert.equal(sectionRole('핵심 용어'), 'terms');
  assert.equal(sectionRole('활용 사례'), 'general');

  const terms = normalizeTermCandidates('**Agent Skill / 에이전트 스킬 (절차 지식):**');
  assert.deepEqual(terms.map((t) => t.canonical), ['agent skill', '에이전트 스킬', '절차 지식']);
  assert.deepEqual(normalizeTermCandidates('------'), []);
  assert.deepEqual(normalizeTermCandidates('용어'), []);

  const md = `---
source: https://arxiv.org/abs/2612.03206v1
paper_id: 2612.03206v1
code: https://github.com/ExampleOrg/DoG-Agent
local_only: true
synapse_external: never
related_notes:
  - "[[10 노트/에이전트/연관 노트|별칭]]"
---
# DoG — 에이전트 과신 탐지

> [!abstract]
> **주장** — 사후 DAG로 궤적 과신을 탐지한다.[^1]

## 방법
본문에서 [[10 노트/에이전트/선행 노트#섹션]]과 ![[20 첨부/fig.png]] 를 참조한다.
충분히 긴 설명 문장이 여기에 들어가서 최소 청크 길이 여든 글자를 가볍게 넘겨 청크가 생성되도록 합니다.

## 저자가 다루지 않은 한계
이 섹션은 한계 역할을 가지며 최소 청크 길이 여든 글자를 충분히 넘기도록 구체적으로 길게 서술된 본문 단락 내용입니다.

## 핵심 용어
- **MCP / Model Context Protocol:** 모델과 도구를 잇는 프로토콜
- **------**

## 출처
- https://arxiv.org/abs/2612.03206
`;

  const parsed = parseVaultNote('10 노트/에이전트/dog.md', md);
  assert.equal(parsed.kind, 'paper');
  assert.equal(parsed.localOnly, true);
  assert.equal(parsed.synapseExternal, 'never');
  assert.equal(parsed.chunks.length, 2);
  assert.equal(parsed.chunks[0].role, 'mechanism');
  assert.equal(parsed.chunks[1].role, 'problem');
  assert.deepEqual(parsed.terms.map((t) => t.canonical), ['mcp', 'model context protocol']);
  assert.deepEqual(parsed.entities, [
    { kind: 'arxiv', value: '2612.03206' },
    { kind: 'github', value: 'exampleorg/dog-agent' },
  ]);
  assert.deepEqual(parsed.bodyLinks, ['10 노트/에이전트/선행 노트']);
  assert.deepEqual(parsed.legacyRelated, ['10 노트/에이전트/연관 노트']);

  const emptyStars = parseVaultNote('10 노트/plain.md', '---\ngithub_stars: ""\n---\n# Plain\n본문입니다.');
  assert.equal(emptyStars.kind, 'other');
  assert.equal(emptyStars.githubStars, null);
  const nullStars = parseVaultNote('10 노트/plain2.md', '---\ntitle: Plain\n---\n# Plain\n본문입니다.');
  assert.equal(nullStars.kind, 'other');
  assert.equal(nullStars.githubStars, null);
});

test('external policy enforces L0, L1 allowlist, deny_paths, opt-out, and secret redaction', () => {
  const cfgL0 = defaultConfig({ home: '/Users/test' });
  const cfgL1 = defaultConfig({ home: '/Users/test' });
  cfgL1.synapse.external_judge.local_only_tier = 'L1';

  const pubA = { path: '10 노트/a.md', title: 'A', summary: 'public note', localOnly: false };
  const pubB = { path: '10 노트/b.md', title: 'B', summary: 'public note', localOnly: false };
  const loNote = { path: '10 노트/lo.md', title: '설계 노트', summary: '안전한 요약', localOnly: true };
  const loreNote = { path: 'LORE/secret.md', title: 'LORE', summary: '요약', localOnly: true };
  const reviewNote = { path: '90 검토/draft.md', title: '검토', summary: '요약', localOnly: true };
  const secondBrain = { path: 'Second Brain/log.md', title: 'SB', summary: '요약', localOnly: true };
  const optOut = { path: '10 노트/opt.md', title: 'OptOut', summary: '요약', localOnly: true, synapseExternal: 'never' };
  const withToken = { path: '10 노트/tok.md', title: 'Key', summary: 'token sk-1234567890abcdef1234', localOnly: true };
  const withPath = { path: '10 노트/path.md', title: 'Path', summary: 'file /Users/alice/secret.md', localOnly: true };
  const withCred = { path: '10 노트/cred.md', title: 'Cred', summary: 'https://alice:secret@host/api', localOnly: true };

  assert.equal(evaluateExternalPolicy(pubA, pubB, cfgL0).reason, 'both_public');
  assert.deepEqual(evaluateExternalPolicy(pubA, loNote, cfgL0), {
    allowed: false,
    tier: 'L0',
    reason: 'local_only_disabled',
  });
  assert.equal(evaluateExternalPolicy(pubA, loNote, cfgL1).allowed, true);
  assert.equal(evaluateExternalPolicy(pubA, loNote, cfgL1).tier, 'L1');
  assert.equal(evaluateExternalPolicy(pubA, loreNote, cfgL1).reason, 'deny_path');
  assert.equal(evaluateExternalPolicy(pubA, reviewNote, cfgL1).reason, 'deny_path');
  assert.equal(evaluateExternalPolicy(pubA, secondBrain, cfgL1).reason, 'deny_path');
  assert.equal(evaluateExternalPolicy(pubA, optOut, cfgL1).reason, 'note_opt_out');
  assert.equal(evaluateExternalPolicy(pubA, withToken, cfgL1).reason, 'secret_detected');
  assert.equal(evaluateExternalPolicy(pubA, withPath, cfgL1).reason, 'secret_detected');
  assert.equal(evaluateExternalPolicy(pubA, withCred, cfgL1).reason, 'secret_detected');
  assert.equal(hasSensitiveText('safe https://github.com/Users/org/repo'), false);
});

test('indexer handles incremental updates, chunk caching, deletion, no-embed, and queries', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'synapse-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });
  await mkdir(path.join(vault, '10 노트', '에이전트'), { recursive: true });
  await mkdir(path.join(vault, 'LORE'), { recursive: true });

  const cfg = defaultConfig({ home: root, stateRoot: state });
  cfg.vault_path = vault;
  cfg.synapse.external_judge.local_only_tier = 'L1';
  cfg.synapse.embedder.min_chunk_chars = 20;

  const noteAPath = path.join(vault, '10 노트', '에이전트', 'hooks.md');
  const noteBPath = path.join(vault, '10 노트', '에이전트', 'firewall.md');
  const noteCPath = path.join(vault, 'LORE', 'diary.md');
  const noteDupPath = path.join(vault, '00 수집함', 'hooks-dup.md');

  const bodyCommon = 'PreToolUse 훅으로 도구 호출을 deny와 ask로 차단하는 에이전트 경계 제어 장치입니다.';
  await writeFile(noteAPath, `---
source: https://github.com/org/hooks
github_stars: 590
primary_topic: 에이전트 실행·관리
---
# Hooks Guard
## 개념과 동작 방식
${bodyCommon}
## 한계와 위험
프롬프트 지침만으로는 에이전트의 금지 도구 호출을 막기 어렵다는 한계가 있습니다.
## 핵심 용어
- **PreToolUse Hook:** 도구 실행 직전 판정 훅
`);

  await writeFile(noteBPath, `---
source: https://arxiv.org/abs/2601.00001
paper_id: 2601.00001
code: https://github.com/org/hooks
primary_topic: 에이전트 실행·관리
related_notes:
  - "[[10 노트/에이전트/hooks]]"
---
# Firewall Paper
## 방법
rules file과 달리 외부 게이트가 실제 도구 호출 차단을 수행합니다.
## 핵심 용어
- **PreToolUse Hook:** 도구 실행 직전 판정 훅
`);

  await writeFile(noteCPath, `# 개인 메모
## 기록
오늘의 실험 기록으로 LORE 폴더에 저장되어 외부 전송이 금지된 노트입니다.
`);

  await writeFile(noteDupPath, `---
source: https://github.com/org/hooks2
github_stars: 10
---
# Hooks Guard
## 개념과 동작 방식
${bodyCommon}
## 한계와 위험
프롬프트 지침만으로는 에이전트의 금지 도구 호출을 막기 어렵다는 한계가 있습니다.
## 핵심 용어
- **PreToolUse Hook:** 도구 실행 직전 판정 훅
`);

  const embedder = deterministicEmbedder();
  const r1 = await indexVault({ config: cfg, stateRoot: state, embedder });
  assert.equal(r1.scanned, 4);
  assert.equal(r1.indexed, 4);
  assert.equal(r1.chunks_embedded, 9);

  // Verify duplicate detection while hooks.md and hooks-dup.md match.
  const dbPath = path.join(state, 'synapse.db');
  {
    const dbDup = openSynapseDb(dbPath, { readOnly: true });
    try {
      const relDup = findRelatedNotes({ db: dbDup, notePath: '10 노트/에이전트/hooks.md', k: 5, config: cfg });
      assert.ok(relDup.duplicates.some((d) => d.path === '00 수집함/hooks-dup.md'));
    } finally {
      dbDup.close();
    }
  }

  // Second run with no file changes skips everything and performs 0 embed calls.
  const callsBefore = embedder.calls.length;
  const r2 = await indexVault({ config: cfg, stateRoot: state, embedder });
  assert.equal(r2.indexed, 0);
  assert.equal(r2.skipped, 4);
  assert.equal(r2.chunks_embedded, 0);
  assert.equal(embedder.calls.length, callsBefore);

  // Edit only one section of note A -> only the 1 changed chunk is re-embedded.
  await writeFile(noteAPath, `---
source: https://github.com/org/hooks
github_stars: 590
primary_topic: 에이전트 실행·관리
---
# Hooks Guard
## 개념과 동작 방식
${bodyCommon}
## 한계와 위험
변경된 한계 문장입니다. 다른 섹션은 그대로이므로 이 청크만 다시 임베딩되어야 합니다.
## 핵심 용어
- **PreToolUse Hook:** 도구 실행 직전 판정 훅
`);
  const r3 = await indexVault({ config: cfg, stateRoot: state, embedder });
  assert.equal(r3.indexed, 1);
  assert.equal(r3.skipped, 3);
  assert.equal(r3.chunks_embedded, 1);

  // Query related notes and hybrid search.
  const db = openSynapseDb(dbPath, { readOnly: true });
  try {
    const rel = findRelatedNotes({
      db,
      notePath: '10 노트/에이전트/hooks.md',
      k: 5,
      explain: true,
      config: cfg,
    });
    assert.equal(rel.mode, 'hybrid_vector');
    const fw = rel.candidates.find((c) => c.path === '10 노트/에이전트/firewall.md');
    assert.ok(fw);
    assert.equal(fw.reasons.is_legacy, true);
    assert.ok(fw.reasons.shared_entities.includes('github:org/hooks'));
    assert.ok(fw.reasons.shared_terms.includes('PreToolUse Hook'));
    assert.equal(fw.external_policy.allowed, true);

    const loreCand = rel.candidates.find((c) => c.path === 'LORE/diary.md');
    assert.ok(loreCand);
    assert.equal(loreCand.external_policy.allowed, false);
    assert.equal(loreCand.external_policy.reason, 'deny_path');

    const s1 = await searchSynapse({ db, query: '외부 게이트', k: 5, noEmbed: true });
    assert.equal(s1.mode, 'fts5');
    assert.equal(s1.results[0].path, '10 노트/에이전트/firewall.md');

    const s2 = await searchSynapse({ db, query: '변경된 한계 문장', k: 5, embedder });
    assert.equal(s2.mode, 'hybrid_rrf');
    assert.equal(s2.results[0].path, '10 노트/에이전트/hooks.md');

    const s3 = await searchSynapse({ db, query: '에이전트 훅 차단', k: 5, noEmbed: true });
    assert.ok(s3.results.some((r) => r.path === '10 노트/에이전트/hooks.md'));
    assert.ok(!s3.results.some((r) => r.path === 'LORE/diary.md'));
  } finally {
    db.close();
  }

  // Delete duplicate file and verify removal + status.
  await rm(noteDupPath);
  const r4 = await indexVault({ config: cfg, stateRoot: state, embedder });
  assert.equal(r4.removed, 1);
  assert.equal(r4.scanned, 3);

  const st = synapseStatus({ dbPath, config: cfg, stateRoot: state });
  assert.equal(st.db_exists, true);
  assert.equal(st.counts.notes_total, 3);
  assert.equal(st.counts.notes_local_only, 1);
  assert.equal(st.counts.edges_by_kind.paper_code, 1);

  // Re-index without embeddings: FTS + lexical graph still work.
  const noEmbDb = path.join(state, 'no-embed.db');
  const rNoEmb = await indexVault({ config: cfg, stateRoot: state, dbPath: noEmbDb, noEmbed: true });
  assert.equal(rNoEmb.embed_mode, 'none');
  assert.equal(rNoEmb.chunks_embedded, 0);
  const db2 = openSynapseDb(noEmbDb, { readOnly: true });
  try {
    const rel2 = findRelatedNotes({ db: db2, notePath: 'hooks.md', k: 5, explain: true, config: cfg });
    assert.equal(rel2.mode, 'lexical_graph');
    assert.equal(rel2.candidates[0].path, '10 노트/에이전트/firewall.md');
  } finally {
    db2.close();
  }
});

test('embed-client performs JSONL IPC round-trip and clean shutdown against worker script', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ipc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeWorker = path.join(dir, 'fake-worker.mjs');
  await writeFile(fakeWorker, `
import readline from 'node:readline';
process.stdout.write(JSON.stringify({ ready: true, gpu: 'fake' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\\n');
    process.exit(0);
  }
  if (msg.op === 'embed') {
    const vectors = msg.texts.map((t) => {
      const a = new Int8Array(8);
      a[0] = Math.min(127, t.length);
      return Buffer.from(a.buffer).toString('base64');
    });
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, vectors }) + '\\n');
  }
});
`);

  const client = createEmbedClient({
    runtimeDir: dir,
    modelPath: dir,
    workerScript: fakeWorker,
    batchSize: 2,
  });
  const vecs = await client.embedDocuments([
    { title: 'A', text: 'first' },
    { title: 'B', text: 'second' },
    { title: 'C', text: 'third' },
  ]);
  assert.equal(vecs.length, 3);
  assert.equal(vecs[0].length, 8);
  assert.ok(vecs[0][0] > 0);
  const qv = await client.embedQuery('hello');
  assert.equal(qv.length, 8);
  await client.close();
});

test('embed-client close awaits async worker disposal and exits with code 0 instead of SIGTERM', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ipc-async-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeWorker = path.join(dir, 'slow-dispose-worker.mjs');
  await writeFile(fakeWorker, `
import readline from 'node:readline';
process.stdout.write(JSON.stringify({ ready: true, gpu: 'fake' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.op === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + '\\n');
    setTimeout(() => process.exit(0), 80);
  } else if (msg.op === 'embed') {
    const a = new Int8Array(8);
    a[0] = 1;
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, vectors: [Buffer.from(a.buffer).toString('base64')] }) + '\\n');
  }
});
`);

  let exitInfo = null;
  const client = createEmbedClient({
    runtimeDir: dir,
    modelPath: dir,
    workerScript: fakeWorker,
    spawnImpl: (cmd, args, opts) => {
      const proc = spawn(cmd, args, opts);
      proc.once('close', (code, signal) => { exitInfo = { code, signal }; });
      return proc;
    },
  });
  await client.embedQuery('ping');
  await client.close();
  assert.deepEqual(exitInfo, { code: 0, signal: null });
});

test('resolveNoteRow escapes LIKE wildcards in basenames with underscores', () => {
  const db = openSynapseDb(':memory:');
  try {
    const insert = db.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, indexed_at)
      VALUES (?, 'm', 'b', ?, 'other', '요약', '2026-12-16T00:00:00Z')
    `);
    insert.run('10 노트/a_b.md', 'a_b');
    insert.run('10 노트/axb.md', 'axb');
    insert.run('10 노트/100%done.md', '100%done');
    insert.run('10 노트/100xdone.md', '100xdone');

    const hitUnderscore = resolveNoteRow(db, 'a_b.md');
    assert.equal(hitUnderscore.path, '10 노트/a_b.md');
    const hitPercent = resolveNoteRow(db, '100%done');
    assert.equal(hitPercent.path, '10 노트/100%done.md');
  } finally {
    db.close();
  }
});

test('indexer skips symlinks and 20 첨부/ directories', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'synapse-skip-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const vault = path.join(root, 'vault');
  const outside = path.join(root, 'outside.md');
  const state = path.join(root, 'state');
  await mkdir(path.join(vault, '20 첨부'), { recursive: true });
  await mkdir(path.join(vault, '10 노트', '20 첨부'), { recursive: true });
  await mkdir(path.join(vault, '10 노트', 'sub'), { recursive: true });
  await writeFile(outside, '# Outside\n외부 심볼릭 링크 대상 파일입니다.');
  await writeFile(path.join(vault, '10 노트', 'real.md'), '# Real\n정상 노트 본문 내용입니다.');
  await writeFile(path.join(vault, '20 첨부', 'root-ignored.md'), '# Root Attachment\n루트 첨부 폴더 노트입니다.');
  await writeFile(path.join(vault, '10 노트', '20 첨부', 'ignored.md'), '# Attachment\n첨부 폴더 노트입니다.');
  await symlink(outside, path.join(vault, '10 노트', 'sym-note.md'));
  await symlink(path.join(vault, '10 노트', 'sub'), path.join(vault, '10 노트', 'sym-dir'));
  await writeFile(path.join(vault, '10 노트', 'sub', 'nested.md'), '# Nested\n하위 폴더 정상 노트입니다.');

  const cfg = defaultConfig({ home: root, stateRoot: state });
  cfg.vault_path = vault;
  const res = await indexVault({ config: cfg, stateRoot: state, noEmbed: true });
  assert.equal(res.scanned, 2);

  const db = openSynapseDb(path.join(state, 'synapse.db'), { readOnly: true });
  try {
    const paths = db.prepare('SELECT path FROM note ORDER BY path').all().map((r) => r.path);
    assert.deepEqual(paths, ['10 노트/real.md', '10 노트/sub/nested.md']);
  } finally {
    db.close();
  }
});
