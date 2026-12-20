import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defaultConfig } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { getSynapseActivity, recordSynapseRun } from '../src/synapse/activity.js';
import { discoverIdeas, IDEA_SIGNALS, listSynapseIdeas } from '../src/synapse/ideas.js';
import { openSynapseDb, SYNAPSE_SCHEMA_VERSION } from '../src/synapse/schema.js';
import { int8ToBuffer, quantizeInt8 } from '../src/synapse/vectors.js';

function basisVec(weights, dim = 768) {
  const arr = new Float32Array(dim);
  for (const [idx, val] of weights) {
    arr[idx] = val;
  }
  return quantizeInt8(arr);
}

function pairVec(targetCos, orthoIdx, baseIdx = 0, dim = 768) {
  const sin = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
  return basisVec([[baseIdx, targetCos], [orthoIdx, sin]], dim);
}

const V2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS note (
  id INTEGER PRIMARY KEY,
  path TEXT UNIQUE NOT NULL,
  meta_hash TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  primary_topic TEXT,
  summary TEXT NOT NULL,
  local_only INTEGER NOT NULL DEFAULT 0,
  synapse_external TEXT,
  classification_locked INTEGER NOT NULL DEFAULT 0,
  paper_id TEXT,
  code_url TEXT,
  github_stars INTEGER,
  community INTEGER,
  note_vec BLOB,
  indexed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunk (
  id INTEGER PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  section TEXT NOT NULL,
  role TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  tokens_ko_en TEXT NOT NULL,
  vec BLOB
);
CREATE TABLE IF NOT EXISTS term (id INTEGER PRIMARY KEY, canonical TEXT UNIQUE NOT NULL, display TEXT NOT NULL, df INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS note_term (note_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE, term_id INTEGER NOT NULL REFERENCES term(id) ON DELETE CASCADE, PRIMARY KEY (note_id, term_id));
CREATE TABLE IF NOT EXISTS entity (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(kind, value));
CREATE TABLE IF NOT EXISTS note_entity (note_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE, entity_id INTEGER NOT NULL REFERENCES entity(id) ON DELETE CASCADE, PRIMARY KEY (note_id, entity_id));
CREATE TABLE IF NOT EXISTS edge (
  src_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  dst_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_id, kind)
);
CREATE TABLE IF NOT EXISTS external_audit (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, pair_hash TEXT NOT NULL, provider TEXT NOT NULL, tier TEXT NOT NULL, fields TEXT NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS idea (
  id INTEGER PRIMARY KEY,
  a_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  b_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  signal TEXT NOT NULL,
  score REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  note_path TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS synapse_run_log (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  kst_date TEXT NOT NULL,
  command TEXT NOT NULL,
  mode TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  notes_scanned INTEGER NOT NULL DEFAULT 0,
  notes_changed INTEGER NOT NULL DEFAULT 0,
  notes_skipped INTEGER NOT NULL DEFAULT 0,
  chunks_embedded INTEGER NOT NULL DEFAULT 0,
  links_written INTEGER NOT NULL DEFAULT 0,
  links_added INTEGER NOT NULL DEFAULT 0,
  links_removed INTEGER NOT NULL DEFAULT 0,
  links_kept INTEGER NOT NULL DEFAULT 0,
  jev_calls INTEGER NOT NULL DEFAULT 0,
  jev_cache_hits INTEGER NOT NULL DEFAULT 0,
  jev_fallbacks INTEGER NOT NULL DEFAULT 0,
  jev_input_tokens INTEGER NOT NULL DEFAULT 0,
  jev_cost_usd REAL NOT NULL DEFAULT 0,
  l1_allowed INTEGER NOT NULL DEFAULT 0,
  l1_blocked_disabled INTEGER NOT NULL DEFAULT 0,
  l1_blocked_opt_out INTEGER NOT NULL DEFAULT 0,
  l1_blocked_deny_path INTEGER NOT NULL DEFAULT 0,
  l1_blocked_secret INTEGER NOT NULL DEFAULT 0,
  errors_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT
);
`;

function insertNote(db, {
  notePath,
  title,
  kind = 'other',
  primaryTopic = null,
  summary = '요약 문장입니다.',
  localOnly = 0,
  classificationLocked = 0,
  vec = null,
}) {
  return db.prepare(`
    INSERT INTO note(path, meta_hash, body_hash, title, kind, primary_topic, summary, local_only, classification_locked, note_vec, indexed_at)
    VALUES (?, 'mh', 'bh', ?, ?, ?, ?, ?, ?, ?, '2026-12-16T00:00:00.000Z')
    RETURNING id
  `).get(
    notePath,
    title,
    kind,
    primaryTopic,
    summary,
    localOnly,
    classificationLocked,
    vec ? int8ToBuffer(vec) : null,
  ).id;
}

function insertChunk(db, { noteId, ord = 0, section = '본문', role = 'general', text, vec = null }) {
  return db.prepare(`
    INSERT INTO chunk(note_id, ord, section, role, content_hash, text, tokens_ko_en, vec)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(noteId, ord, section, role, `ch-${noteId}-${ord}`, text, text, vec ? int8ToBuffer(vec) : null).id;
}

function linkTerm(db, noteId, canonical, display, df = 2) {
  const term = db.prepare(`
    INSERT INTO term(canonical, display, df) VALUES (?, ?, ?)
    ON CONFLICT(canonical) DO UPDATE SET df = excluded.df
    RETURNING id
  `).get(canonical, display, df);
  db.prepare('INSERT OR IGNORE INTO note_term(note_id, term_id) VALUES (?, ?)').run(noteId, term.id);
}

function linkEntity(db, noteId, kind, value) {
  const ent = db.prepare(`
    INSERT INTO entity(kind, value) VALUES (?, ?)
    ON CONFLICT(kind, value) DO UPDATE SET value = excluded.value
    RETURNING id
  `).get(kind, value);
  db.prepare('INSERT OR IGNORE INTO note_entity(note_id, entity_id) VALUES (?, ?)').run(noteId, ent.id);
}

test('schema bumps to v4, migrates v2 DB idempotently, and keeps readOnly v2 DB untouched', async (t) => {
  assert.equal(SYNAPSE_SCHEMA_VERSION, 4);
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-v3-mig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');

  {
    const v2 = new DatabaseSync(dbPath);
    v2.exec(V2_SCHEMA_SQL);
    v2.prepare(`INSERT INTO schema_meta(key, value) VALUES ('version', '2')`).run();
    const aId = insertNote(v2, { notePath: '10 노트/a.md', title: 'Alpha', vec: basisVec([[0, 1]]) });
    const bId = insertNote(v2, { notePath: '10 노트/b.md', title: 'Beta', vec: basisVec([[1, 1]]) });
    v2.prepare(`
      INSERT INTO idea(a_id, b_id, signal, score, status, note_path, created_at)
      VALUES (?, ?, 'cross_topic_bridge', 0.72, 'new', NULL, '2026-12-16T01:00:00.000Z')
    `).run(aId, bId);
    v2.close();
  }

  // Read-only open on v2 must NOT create idea_card or paper_watch or bump schema_meta.
  {
    const ro = openSynapseDb(dbPath, { readOnly: true });
    try {
      assert.equal(ro.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '2');
      assert.equal(ro.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idea_card'`).get(), undefined);
      assert.equal(ro.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'paper_watch'`).get(), undefined);

      const listed = listSynapseIdeas({ db: ro, limit: 10 });
      assert.equal(listed.ideas_total, 1);
      assert.equal(listed.ideas[0].a_title, 'Alpha');
      assert.equal(listed.ideas[0].title, null);

      const act = getSynapseActivity({ db: ro, days: 7, now: new Date('2026-12-16T12:00:00.000Z') });
      assert.equal(act.schema_version, 2);
      assert.equal(act.by_command.ideas, 0);
      assert.equal(act.by_command.papers, 0);
      assert.equal(act.vault_snapshot.ideas_total, 1);
      assert.equal(act.vault_snapshot.ideas_new, 1);
      assert.equal(act.vault_snapshot.papers_candidate, 0);
      assert.equal(act.vault_snapshot.papers_triaged, 0);
    } finally {
      ro.close();
    }
  }

  // Read-write open migrates v2 -> v3 idempotently.
  {
    const rw1 = openSynapseDb(dbPath);
    try {
      assert.equal(rw1.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '4');
      const tables = rw1.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('idea_card', 'paper_watch')
        ORDER BY name
      `).all().map((r) => r.name);
      assert.deepEqual(tables, ['idea_card', 'paper_watch']);
      const indexes = rw1.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN ('idx_idea_status', 'idx_paper_watch_axis', 'idx_paper_watch_status')
        ORDER BY name
      `).all().map((r) => r.name);
      assert.deepEqual(indexes, ['idx_idea_status', 'idx_paper_watch_axis', 'idx_paper_watch_status']);
      assert.equal(rw1.prepare('SELECT COUNT(*) AS c FROM idea').get().c, 1);
    } finally {
      rw1.close();
    }

    const rw2 = openSynapseDb(dbPath);
    try {
      assert.equal(rw2.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '4');
    } finally {
      rw2.close();
    }
  }
});

test('discoverIdeas validates inputs and discovers all 4 signals with exclusions and bounded evidence', async (t) => {
  assert.deepEqual(IDEA_SIGNALS, [
    'cross_topic_bridge',
    'concept_triangle',
    'limitation_solution',
    'paper_repo_gap',
  ]);

  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ideas-signals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');
  const cfg = defaultConfig({ home: dir });

  await assert.rejects(() => discoverIdeas({ config: cfg, dbPath }), { code: 'synapse_db_missing' });

  const db = openSynapseDb(dbPath);
  try {
    await assert.rejects(() => discoverIdeas({ config: cfg, dbPath, signal: 'bad_signal' }), { code: 'invalid_signal' });
    await assert.rejects(() => discoverIdeas({ config: cfg, dbPath, limit: 0 }), { code: 'invalid_limit' });
    await assert.rejects(() => discoverIdeas({ config: cfg, dbPath, limit: 101 }), { code: 'invalid_limit' });

    // Signal 1: cross_topic_bridge (distinct topics, cos >= 0.58 + shared terms/entities)
    const bridgeA = insertNote(db, {
      notePath: '10 노트/bridge-a.md',
      title: 'Agent Firewall',
      primaryTopic: '보안·경계',
      vec: basisVec([[0, 1]]),
    });
    const bridgeB = insertNote(db, {
      notePath: '10 노트/bridge-b.md',
      title: 'Workflow Harness',
      primaryTopic: '에이전트 실행',
      vec: pairVec(0.72, 1, 0),
    });
    const sameTopic = insertNote(db, {
      notePath: '10 노트/same-topic.md',
      title: 'Same Topic Note',
      primaryTopic: '보안·경계',
      vec: pairVec(0.85, 2, 0),
    });
    const dupNote = insertNote(db, {
      notePath: '10 노트/dup-bridge.md',
      title: 'Duplicate Bridge',
      primaryTopic: '다른 주제',
      vec: pairVec(0.99, 3, 0),
    });
    const lockedNote = insertNote(db, {
      notePath: '10 노트/locked.md',
      title: 'Locked Note',
      primaryTopic: '기타',
      classificationLocked: 1,
      vec: pairVec(0.88, 4, 0),
    });
    const reviewNote = insertNote(db, {
      notePath: '90 검토/draft.md',
      title: 'Review Draft',
      primaryTopic: '검토',
      vec: pairVec(0.88, 5, 0),
    });
    const noVecNote = insertNote(db, {
      notePath: '10 노트/no-vec.md',
      title: 'No Vector',
      primaryTopic: '기타',
      vec: null,
    });

    const longTextA = '도구 호출 직전 정책 검증에 대한 상세 분석 본문입니다. '.repeat(12);
    insertChunk(db, { noteId: bridgeA, section: '핵심 메커니즘', role: 'mechanism', text: longTextA, vec: basisVec([[0, 1]]) });
    insertChunk(db, { noteId: bridgeB, section: '실행 루프', role: 'mechanism', text: '실행 루프 경계에서 도구 호출을 검사합니다.', vec: pairVec(0.72, 1, 0) });
    linkTerm(db, bridgeA, 'pretooluse', 'PreToolUse', 2);
    linkTerm(db, bridgeB, 'pretooluse', 'PreToolUse', 2);
    linkEntity(db, bridgeA, 'github', 'org/shared');
    linkEntity(db, bridgeB, 'github', 'org/shared');

    // Already linked pair must NOT appear in any signal.
    const linkedX = insertNote(db, {
      notePath: '10 노트/linked-x.md',
      title: 'Linked X',
      primaryTopic: '주제X',
      vec: basisVec([[10, 1]]),
    });
    const linkedY = insertNote(db, {
      notePath: '10 노트/linked-y.md',
      title: 'Linked Y',
      primaryTopic: '주제Y',
      vec: pairVec(0.85, 11, 10),
    });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(linkedX, linkedY);

    // Signal 2: concept_triangle (>= 2 common neighbors across wikilink/synapse_link/legacy_related)
    const triA = insertNote(db, { notePath: '10 노트/tri-a.md', title: 'Tri A', vec: basisVec([[20, 1]]) });
    const triB = insertNote(db, { notePath: '10 노트/tri-b.md', title: 'Tri B', vec: pairVec(0.45, 21, 20) });
    const hub1 = insertNote(db, { notePath: '10 노트/hub1.md', title: 'Hub 1', vec: basisVec([[22, 1]]) });
    const hub2 = insertNote(db, { notePath: '10 노트/hub2.md', title: 'Hub 2', vec: basisVec([[23, 1]]) });
    insertChunk(db, { noteId: triA, section: '개요', role: 'general', text: 'Tri A 개념 요약입니다.' });
    insertChunk(db, { noteId: triB, section: '개요', role: 'general', text: 'Tri B 개념 요약입니다.' });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`).run(triA, hub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'synapse_link', 0.8, '2026-12-16T00:00:00Z')`).run(hub1, triB);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'legacy_related', 1.0, '2026-12-16T00:00:00Z')`).run(triA, hub2);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'legacy_related', 1.0, '2026-12-16T00:00:00Z')`).run(triB, hub2);

    // Signal 3: limitation_solution (both explicit limitation/method AND parser problem/mechanism + jev_judge)
    const limChunkNote = insertNote(db, { notePath: '10 노트/lim-note.md', title: 'Limitation Note', vec: basisVec([[30, 1]]) });
    const solChunkNote = insertNote(db, { notePath: '10 노트/sol-note.md', title: 'Solution Note', vec: basisVec([[31, 1]]) });
    insertChunk(db, {
      noteId: limChunkNote,
      section: '저자가 다루지 않은 한계',
      role: 'limitation',
      text: '단일 에이전트 궤적에서 과신 오류를 탐지하지 못합니다.',
      vec: basisVec([[40, 1]]),
    });
    insertChunk(db, {
      noteId: solChunkNote,
      section: '방법',
      role: 'method',
      text: '사후 DAG 검증으로 과신 단계를 분리 탐지합니다.',
      vec: pairVec(0.82, 41, 40),
    });

    const jevLimNote = insertNote(db, { notePath: '10 노트/jev-lim.md', title: 'Jev Problem', vec: basisVec([[50, 1]]) });
    const jevSolNote = insertNote(db, { notePath: '10 노트/jev-sol.md', title: 'Jev Mechanism', vec: basisVec([[51, 1]]) });
    insertChunk(db, { noteId: jevLimNote, section: '한계와 위험', role: 'problem', text: '컨텍스트 압축 시 세부 증거 유실 위험이 있습니다.', vec: basisVec([[52, 1]]) });
    insertChunk(db, { noteId: jevSolNote, section: '개념과 동작 방식', role: 'mechanism', text: '계층적 요약 인덱스로 원문 근거를 유지합니다.', vec: basisVec([[53, 1]]) });
    db.prepare(`
      INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
      VALUES (?, ?, 'jev_judge', 0.85, '{"relation":"complements"}', '2026-12-16T00:00:00Z')
    `).run(jevLimNote, jevSolNote);

    // Signal 4: paper_repo_gap (paper <-> repo without paper_code/wikilink)
    const paperOpen = insertNote(db, {
      notePath: '10 노트/paper-open.md',
      title: 'Calibration Paper',
      kind: 'paper',
      vec: basisVec([[60, 1]]),
    });
    const repoOpen = insertNote(db, {
      notePath: '10 노트/repo-open.md',
      title: 'Calibration Repo',
      kind: 'repo',
      vec: pairVec(0.76, 61, 60),
    });
    const repoConnected = insertNote(db, {
      notePath: '10 노트/repo-connected.md',
      title: 'Already Connected Repo',
      kind: 'repo',
      vec: pairVec(0.88, 62, 60),
    });
    insertChunk(db, { noteId: paperOpen, section: '초록', role: 'general', text: '보정 점수로 에이전트 할루시네이션을 완화합니다.' });
    insertChunk(db, { noteId: repoOpen, section: 'README', role: 'general', text: '에이전트 보정 파이프라인 오픈소스 구현체입니다.' });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'paper_code', 1.0, 'org/repo', '2026-12-16T00:00:00Z')`)
      .run(paperOpen, repoConnected);

    // Negative concept_triangle case: only 1 common neighbor must NOT qualify.
    const singleTriA = insertNote(db, { notePath: '10 노트/single-tri-a.md', title: 'Single Tri A', vec: basisVec([[24, 1]]) });
    const singleTriB = insertNote(db, { notePath: '10 노트/single-tri-b.md', title: 'Single Tri B', vec: pairVec(0.45, 25, 24) });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`).run(singleTriA, hub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`).run(singleTriB, hub1);

    // Negative limitation_solution case: low chunk cos + same_area_only Jev must NOT qualify.
    const lowLim = insertNote(db, { notePath: '10 노트/low-lim.md', title: 'Low Lim', vec: basisVec([[70, 1]]) });
    const lowSol = insertNote(db, { notePath: '10 노트/low-sol.md', title: 'Low Sol', vec: basisVec([[71, 1]]) });
    insertChunk(db, { noteId: lowLim, section: '한계', role: 'limitation', text: '제한 사항입니다.', vec: basisVec([[72, 1]]) });
    insertChunk(db, { noteId: lowSol, section: '방법', role: 'method', text: '무관한 방법입니다.', vec: basisVec([[73, 1]]) });
    db.prepare(`
      INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
      VALUES (?, ?, 'jev_judge', 0.5, '{"relation":"same_area_only"}', '2026-12-16T00:00:00Z')
    `).run(lowLim, lowSol);

    // Unused references lint-clean check
    assert.ok(sameTopic && dupNote && lockedNote && reviewNote && noVecNote);
  } finally {
    db.close();
  }

  // Test each signal independently
  const resBridge = await discoverIdeas({ config: cfg, dbPath, signal: 'cross_topic_bridge', limit: 20 });
  assert.equal(resBridge.mode, 'dry_run');
  const pairSet = new Set(resBridge.ideas.map((i) => `${i.a_path}::${i.b_path}`));
  assert.equal(pairSet.has('10 노트/bridge-a.md::10 노트/bridge-b.md'), true);
  assert.equal(pairSet.has('10 노트/bridge-a.md::10 노트/same-topic.md'), false);
  assert.equal(pairSet.has('10 노트/bridge-a.md::10 노트/dup-bridge.md'), false);
  assert.equal(pairSet.has('10 노트/bridge-a.md::10 노트/locked.md'), false);
  assert.equal(pairSet.has('10 노트/bridge-a.md::90 검토/draft.md'), false);
  assert.equal(pairSet.has('10 노트/bridge-a.md::10 노트/no-vec.md'), false);
  assert.equal(pairSet.has('10 노트/linked-x.md::10 노트/linked-y.md'), false);

  const mainBridge = resBridge.ideas.find(
    (i) => i.a_path === '10 노트/bridge-a.md' && i.b_path === '10 노트/bridge-b.md',
  );
  assert.ok(mainBridge);
  assert.ok(mainBridge.score > 0.72);
  assert.equal(mainBridge.evidence.a.section, '핵심 메커니즘');
  assert.ok(mainBridge.evidence.a.excerpt.length <= 220);
  assert.deepEqual(mainBridge.evidence.shared_terms, ['PreToolUse']);
  assert.equal(mainBridge.synthesis_mode, 'grounded_offline');
  assert.ok(mainBridge.thesis.includes('Agent Firewall'));
  assert.ok(mainBridge.thesis.includes('Workflow Harness'));
  assert.ok(mainBridge.thesis.includes('핵심 메커니즘'));

  const resTri = await discoverIdeas({ config: cfg, dbPath, signal: 'concept_triangle', limit: 20 });
  const triPair = resTri.ideas.find(
    (i) => i.a_path === '10 노트/tri-a.md' && i.b_path === '10 노트/tri-b.md',
  );
  assert.ok(triPair);
  assert.equal(triPair.evidence.signal_metrics.common_neighbors_count, 2);
  assert.equal(
    resTri.ideas.some((i) => i.a_path === '10 노트/single-tri-a.md' && i.b_path === '10 노트/single-tri-b.md'),
    false,
  );

  const resLim = await discoverIdeas({ config: cfg, dbPath, signal: 'limitation_solution', limit: 20 });
  assert.equal(resLim.ideas.length, 2);
  const chunkPair = resLim.ideas.find((i) => i.a_path === '10 노트/lim-note.md' && i.b_path === '10 노트/sol-note.md');
  const jevPair = resLim.ideas.find((i) => i.a_path === '10 노트/jev-lim.md' && i.b_path === '10 노트/jev-sol.md');
  assert.ok(chunkPair);
  assert.ok(jevPair);
  assert.equal(chunkPair.evidence.a.section, '저자가 다루지 않은 한계');
  assert.equal(chunkPair.evidence.b.section, '방법');
  assert.equal(jevPair.evidence.signal_metrics.jev_relation, 'complements');

  const resGap = await discoverIdeas({ config: cfg, dbPath, signal: 'paper_repo_gap', limit: 20 });
  assert.equal(resGap.ideas.length, 1);
  assert.equal(resGap.ideas[0].a_path, '10 노트/paper-open.md');
  assert.equal(resGap.ideas[0].b_path, '10 노트/repo-open.md');

  // 'all' mode returns all 4 signals and respects limit
  const resAll = await discoverIdeas({ config: cfg, dbPath, signal: 'all', limit: 3 });
  assert.equal(resAll.ideas.length, 3);
  assert.ok(resAll.candidates_considered >= 4);
});

test('discoverIdeas enforces local_only fail-closed synthesis and verifies citations', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ideas-synth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');
  const cfg = defaultConfig({ home: dir });

  const db = openSynapseDb(dbPath);
  try {
    const pubA = insertNote(db, {
      notePath: '10 노트/pub-a.md',
      title: 'Public A',
      primaryTopic: '주제A',
      localOnly: 0,
      vec: basisVec([[0, 1]]),
    });
    const pubB = insertNote(db, {
      notePath: '10 노트/pub-b.md',
      title: 'Public B',
      primaryTopic: '주제B',
      localOnly: 0,
      vec: pairVec(0.80, 1, 0),
    });
    const locC = insertNote(db, {
      notePath: 'LORE/private.md',
      title: 'Private Note',
      primaryTopic: '개인',
      localOnly: 1,
      vec: pairVec(0.75, 2, 0),
    });
    insertChunk(db, { noteId: pubA, section: '개요', role: 'mechanism', text: '공개 노트 A 본문입니다.' });
    insertChunk(db, { noteId: pubB, section: '결론', role: 'result', text: '공개 노트 B 결론입니다.' });
    insertChunk(db, { noteId: locC, section: '비공개 기록', role: 'general', text: '외부 유출 금지 개인 메모 내용입니다.' });
  } finally {
    db.close();
  }

  // External synthesizeIdea (allowExternal: true) must NEVER receive local_only prose,
  // and invalid citations on public pairs must fall back to grounded_offline.
  const receivedPaths = [];
  const externalSynth = Object.assign(
    async ({ a, b, evidence }) => {
      receivedPaths.push(`${a.path}::${b.path}`);
      if (b.path === '10 노트/pub-b.md') {
        return {
          title: 'Valid Custom Synthesis',
          thesis: `Grounded in [[${a.path.replace(/\.md$/u, '')}#${evidence.a.section}]] and [[${b.path.replace(/\.md$/u, '')}#${evidence.b.section}]].`,
          citations: [
            { path: a.path, section: evidence.a.section },
            { path: b.path, section: evidence.b.section },
          ],
          synthesis_mode: 'external_verified',
        };
      }
      return { title: 'Unused', thesis: 'Unused' };
    },
    { allowExternal: true },
  );

  const res1 = await discoverIdeas({
    config: cfg,
    dbPath,
    signal: 'cross_topic_bridge',
    synthesizeIdea: externalSynth,
  });

  // Only the (pub-a, pub-b) pair reached externalSynth; local_only pairs were fail-closed skipped!
  assert.deepEqual(receivedPaths, ['10 노트/pub-a.md::10 노트/pub-b.md']);
  const pubIdea = res1.ideas.find((i) => i.a_path === '10 노트/pub-a.md' && i.b_path === '10 노트/pub-b.md');
  assert.equal(pubIdea.synthesis_mode, 'external_verified');
  assert.equal(pubIdea.local_only, false);

  for (const locIdea of res1.ideas.filter((i) => i.local_only)) {
    assert.equal(locIdea.synthesis_mode, 'grounded_offline');
  }

  // Hallucinated section or path must fall back to grounded_offline.
  for (const badReturn of [
    {
      title: 'Bad Section',
      thesis: 'See [[10 노트/pub-a#없는 섹션]].',
    },
    {
      title: 'Bad Path',
      thesis: 'Valid text',
      citations: [{ path: '10 노트/hallucinated.md', section: '개요' }],
    },
    {
      title: 'Bad Inline Markdown Path',
      thesis: 'References 10 노트/nonexistent.md directly.',
    },
  ]) {
    const resBad = await discoverIdeas({
      config: cfg,
      dbPath,
      signal: 'cross_topic_bridge',
      synthesizeIdea: async () => badReturn,
    });
    for (const item of resBad.ideas) {
      assert.equal(item.synthesis_mode, 'grounded_offline');
    }
  }
});

test('discoverIdeas apply + writeNotes persists idea/idea_card, writes safe draft notes, lists ideas, and updates activity v3', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ideas-apply-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault');
  const state = path.join(dir, 'state');
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, 'LORE'), { recursive: true });

  const cfg = defaultConfig({ home: dir, stateRoot: state });
  cfg.vault_path = vault;
  const dbPath = path.join(state, 'synapse.db');

  const db = openSynapseDb(dbPath);
  try {
    const aId = insertNote(db, {
      notePath: '10 노트/alpha.md',
      title: 'Alpha Idea',
      primaryTopic: '주제1',
      localOnly: 0,
      vec: basisVec([[0, 1]]),
    });
    const bId = insertNote(db, {
      notePath: 'LORE/beta.md',
      title: 'Beta Secret',
      primaryTopic: '주제2',
      localOnly: 1,
      vec: pairVec(0.78, 1, 0),
    });
    insertChunk(db, { noteId: aId, section: '방법', role: 'mechanism', text: '알파 방법론 청크입니다.' });
    insertChunk(db, { noteId: bId, section: '메모', role: 'general', text: '베타 로컬 전용 메모입니다.' });
    linkTerm(db, aId, 'agent-loop', 'Agent Loop', 2);
    linkTerm(db, bId, 'agent-loop', 'Agent Loop', 2);

    // Seed paper_watch rows to verify activity v3 snapshot counters.
    db.prepare(`
      INSERT INTO paper_watch(paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at)
      VALUES ('2612.03206', 'arxiv', 'overconfidence_calibration', 'DoG', 'Abstract', 'https://arxiv.org/abs/2612.03206', 0.9, 'candidate', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')
    `).run();
    db.prepare(`
      INSERT INTO paper_watch(paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at)
      VALUES ('2612.00001', 'arxiv', 'harness', 'Harness', 'Abstract', 'https://arxiv.org/abs/2612.00001', 0.8, 'triaged', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')
    `).run();
    recordSynapseRun(db, {
      ts: '2026-12-16T03:00:00.000Z',
      command: 'papers',
      mode: 'dry_run',
      notes_scanned: 5,
    });
  } finally {
    db.close();
  }

  const fixedNow = () => new Date('2026-12-16T06:00:00.000Z');

  // Dry-run even with writeNotes: true must NOT write DB idea rows or vault files.
  const dryRes = await discoverIdeas({
    config: cfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: false,
    now: fixedNow,
  });
  assert.equal(dryRes.mode, 'dry_run');
  assert.equal(dryRes.ideas_count, 1);
  assert.equal(dryRes.written_notes_count, 0);
  assert.equal(existsSync(path.join(vault, '30 아이디어')), false);

  // Apply with writeNotes: true persists DB rows and writes draft note under 30 아이디어/.
  const applyRes = await discoverIdeas({
    config: cfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: true,
    now: fixedNow,
  });
  assert.equal(applyRes.mode, 'apply');
  assert.equal(applyRes.ideas_count, 1);
  assert.equal(applyRes.written_notes_count, 1);
  assert.equal(applyRes.errors.length, 0);

  const noteRel = applyRes.ideas[0].note_path;
  assert.ok(noteRel.startsWith('30 아이디어/synapse-idea-'));
  const noteText = await readFile(path.join(vault, noteRel), 'utf8');
  const parsed = parseNote(noteText);
  assert.equal(parsed.data.signal, 'cross_topic_bridge');
  assert.deepEqual(parsed.data.tags, ['synapse-idea']);
  assert.equal(parsed.data.local_only, true);
  assert.deepEqual(parsed.data.sources, ['[[10 노트/alpha]]', '[[LORE/beta]]']);
  assert.equal(parsed.data.created, '2026-12-16');
  assert.ok(parsed.body.includes('알파 방법론 청크입니다.'));

  // Re-running apply + writeNotes with identical note is idempotent (0 writes, 0 errors).
  const rerunRes = await discoverIdeas({
    config: cfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: true,
    now: fixedNow,
  });
  assert.equal(rerunRes.written_notes_count, 0);
  assert.equal(rerunRes.errors.length, 0);
  const filesInIdeaDir = await readdir(path.join(vault, '30 아이디어'));
  assert.equal(filesInIdeaDir.length, 1);

  // Conflicting existing file on disk must NOT be overwritten.
  await writeFile(path.join(vault, noteRel), '# Conflicting Edit\nModified manually.\n', 'utf8');
  const conflictRes = await discoverIdeas({
    config: cfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: true,
    now: fixedNow,
  });
  assert.equal(conflictRes.written_notes_count, 0);
  assert.equal(conflictRes.errors.length, 1);
  assert.equal(conflictRes.errors[0].code, 'destination_exists');
  assert.match(await readFile(path.join(vault, noteRel), 'utf8'), /Modified manually/u);

  // Unsafe target folder traversal must be rejected.
  const badCfg = structuredClone(cfg);
  badCfg.synapse.ideas = { folder: '../outside' };
  await assert.rejects(() => discoverIdeas({
    config: badCfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: true,
    now: fixedNow,
  }), { code: 'unsafe_path' });

  // Verify listSynapseIdeas, run_log redaction, and activity v3 counters.
  const roDb = openSynapseDb(dbPath, { readOnly: true });
  try {
    const listedAll = listSynapseIdeas({ db: roDb, limit: 10 });
    assert.equal(listedAll.ideas_total, 1);
    assert.equal(listedAll.ideas[0].local_only, true);
    assert.equal(listedAll.ideas[0].note_path, noteRel);
    assert.equal(listedAll.ideas[0].evidence.a.section, '방법');

    const listedFiltered = listSynapseIdeas({ db: roDb, status: 'dismissed', limit: 10 });
    assert.equal(listedFiltered.ideas_total, 0);
    assert.equal(listedFiltered.ideas.length, 0);

    const activity = getSynapseActivity({ db: roDb, days: 7, now: fixedNow });
    assert.equal(activity.schema_version, 4);
    assert.equal(activity.by_command.ideas, 4);
    assert.equal(activity.by_command.papers, 1);
    assert.equal(activity.vault_snapshot.ideas_total, 1);
    assert.equal(activity.vault_snapshot.ideas_new, 1);
    assert.equal(activity.vault_snapshot.papers_candidate, 1);
    assert.equal(activity.vault_snapshot.papers_triaged, 1);

    const actStr = JSON.stringify(activity);
    assert.equal(actStr.includes('알파 방법론 청크입니다'), false);
    assert.equal(actStr.includes('LORE/beta.md'), false);
  } finally {
    roDb.close();
  }
});

test('buildIdeaNoteMarkdown does not emit YAML line wraps for long Korean/English titles and wikilink paths', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-ideas-long-yaml-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = path.join(dir, 'vault');
  const state = path.join(dir, 'state');
  await mkdir(path.join(vault, '10 노트'), { recursive: true });

  const cfg = defaultConfig({ home: dir, stateRoot: state });
  cfg.vault_path = vault;
  const dbPath = path.join(state, 'synapse.db');

  const longPathA = '10 노트/아주-긴-한국어-제목의-공개-참고-노트-agent-workflow와-자동-검증-파이프라인-구축-사례-정리-및-교차-주제-메타데이터-연결-구조-분석-문서-예시.md';
  const longPathB = '10 노트/두번째-매우-긴-한국어-영어-혼합-노트-경로-knowledge-graph-retrieval-evaluation-pipeline-benchmark-summary-document-example.md';
  const longTitleA = '에이전트 기반 웹 자동화 관측기와 코드 그래프 검증기를 결합한 Long-Running Agent Workflow Pipeline Architecture 및 메타데이터 연결 설계 분석';
  const longTitleB = 'Knowledge Graph Retrieval Evaluation Pipeline Benchmark Summary 및 교차 주제 연결 구조 분석';
  const longLinkA = `[[${longPathA.replace(/\.md$/u, '')}]]`;
  const longLinkB = `[[${longPathB.replace(/\.md$/u, '')}]]`;
  assert.ok(longLinkA.length > 80, 'test wikilink A must exceed 80 columns');
  assert.ok(longLinkB.length > 80, 'test wikilink B must exceed 80 columns');
  assert.ok(longTitleA.length > 80, 'test title A must exceed 80 columns');

  const db = openSynapseDb(dbPath);
  try {
    const aId = insertNote(db, {
      notePath: longPathA,
      title: longTitleA,
      primaryTopic: '주제1',
      localOnly: 0,
      vec: basisVec([[0, 1]]),
    });
    const bId = insertNote(db, {
      notePath: longPathB,
      title: longTitleB,
      primaryTopic: '주제2',
      localOnly: 0,
      vec: pairVec(0.78, 1, 0),
    });
    insertChunk(db, { noteId: aId, section: '방법', role: 'mechanism', text: '장기 파이프라인 검증 방법론 청크입니다.' });
    insertChunk(db, { noteId: bId, section: '결과', role: 'general', text: '지식 그래프 검색 평가 결과 청크입니다.' });
    linkTerm(db, aId, 'agent-loop', 'Agent Loop', 2);
    linkTerm(db, bId, 'agent-loop', 'Agent Loop', 2);
  } finally {
    db.close();
  }

  const res = await discoverIdeas({
    config: cfg,
    stateRoot: state,
    dbPath,
    signal: 'cross_topic_bridge',
    writeNotes: true,
    apply: true,
    now: () => new Date('2026-12-20T02:00:00.000Z'),
  });
  assert.equal(res.written_notes_count, 1);
  assert.equal(res.errors.length, 0);

  const noteText = await readFile(path.join(vault, res.ideas[0].note_path), 'utf8');
  const fmMatch = noteText.match(/^---\n([\s\S]*?)\n---\n/u);
  assert.ok(fmMatch, 'idea note must have YAML frontmatter');
  const frontmatter = fmMatch[1];
  assert.equal(frontmatter.includes('\\\n'), false, 'buildIdeaNoteMarkdown must not emit YAML backslash line-wraps');
  assert.ok(frontmatter.includes(longLinkA), 'long wikilink A must stay intact on a single line');
  assert.ok(frontmatter.includes(longLinkB), 'long wikilink B must stay intact on a single line');

  const parsed = parseNote(noteText);
  assert.ok(parsed.data.title.length > 80, 'idea title must exceed 80 columns');
  assert.ok(frontmatter.includes(parsed.data.title), 'long idea title must stay intact on a single line');
  assert.deepEqual(parsed.data.sources, [longLinkA, longLinkB]);
});
