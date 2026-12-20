import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as cli from '../src/cli.js';
import { defaultConfig } from '../src/config.js';
import { validateNote } from '../src/note.js';
import {
  PROVENANCE_END,
  PROVENANCE_START,
  archiveFusion,
  auditFusions,
  buildSynapseGuide,
  computeFusionFreshness,
  int8ToBuffer,
  openSynapseDb,
  quantizeInt8,
  refreshFusionNote,
  verifyFusion,
} from '../src/synapse/index.js';
import { createHash } from 'node:crypto';

function vecBuf(values) {
  return int8ToBuffer(quantizeInt8(Float32Array.from(values)));
}

function vecHashOf(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function centroidBuf(vecArrays) {
  const dim = vecArrays[0].length;
  const acc = new Float64Array(dim);
  for (const raw of vecArrays) {
    const q = quantizeInt8(Float32Array.from(raw));
    for (let i = 0; i < dim; i += 1) acc[i] += q[i];
  }
  return int8ToBuffer(quantizeInt8(acc));
}

async function createFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'synapse-decay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, '30 아이디어', '융합'), { recursive: true });
  await mkdir(state, { recursive: true });
  const cfg = defaultConfig({ home: root });
  cfg.vault_path = vault;
  cfg.synapse.db_path = path.join(state, 'synapse.db');
  return { root, vault, state, cfg, dbPath: cfg.synapse.db_path };
}

function insertNote(db, {
  path: relPath,
  title = relPath,
  kind = 'paper',
  topic = '개발 워크플로',
  summary = '요약입니다.',
  bodyHash = `bh_${relPath}`,
  localOnly = 0,
  vec = [1, 0, 0, 0, 0, 0, 0, 0],
  indexedAt = '2026-09-01T00:00:00.000Z',
}) {
  const buf = vec ? vecBuf(vec) : null;
  const row = db.prepare(`
    INSERT INTO note(path, meta_hash, body_hash, title, kind, primary_topic, summary, local_only, note_vec, indexed_at)
    VALUES (?, 'mh', ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(relPath, bodyHash, title, kind, topic, summary, localOnly, buf, indexedAt);
  return { id: row.id, path: relPath, body_hash: bodyHash, buf, vec_hash: buf ? vecHashOf(buf) : null };
}

function insertFusion(db, {
  sig,
  status = 'active',
  members = [],
  centroid = null,
  notePath = null,
  halfLifeDays = 180,
  freshnessScore = 1.0,
  createdAt = '2026-09-01T00:00:00.000Z',
  lastVerifiedAt = '2026-09-01T00:00:00.000Z',
  nextReviewDue = '2027-02-28',
  synthesizer = 'grounded_offline',
  memberCount = null,
}) {
  const row = db.prepare(`
    INSERT INTO fusion(
      cluster_signature, status, signal, member_count, score,
      freshness_score, half_life_days, centroid_vec, note_path,
      synthesizer, created_at, last_verified_at, next_review_due
    )
    VALUES (?, ?, 'cross_topic_bridge', ?, 0.75, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    sig,
    status,
    memberCount ?? members.length,
    freshnessScore,
    halfLifeDays,
    centroid,
    notePath,
    synthesizer,
    createdAt,
    lastVerifiedAt,
    nextReviewDue,
  );
  const insertMember = db.prepare(`
    INSERT INTO fusion_member(fusion_id, note_id, role_label, source_path, source_body_hash, source_vec_hash)
    VALUES (?, ?, 'method', ?, ?, ?)
  `);
  for (const m of members) {
    insertMember.run(row.id, m.id, m.source_path ?? m.path, m.body_hash, m.vec_hash ?? null);
  }
  return row.id;
}

async function writeFusionNote(vault, relPath, {
  title = '융합 노트 제목',
  humanBefore = '## 융합 핵심 가설\n사람이 정교하게 다듬은 본문 문장입니다. [[00 수집함/alpha]] 언급 포함.\n',
  humanAfter = '\n## 사람 검토 메모 & 실험 결과\n절대 덮어쓰면 안 되는 사용자 메모입니다!\n',
  provenanceInner = [
    '### 출처 및 유지보수 메타데이터 (자동 관리 구역)',
    '- 상태: `active` · Freshness: `1.00` · 반감기: `180일` · 재검토 예정: `2027-02-28`',
    '- 합성 엔진: `grounded_offline`',
    '- [[00 수집함/alpha]] (`동작 방식`): "근거 인용"',
  ].join('\n'),
  status = 'active',
  extraFm = '',
} = {}) {
  const md = [
    '---',
    'type: fusion-bridge',
    `title: ${JSON.stringify(title)}`,
    `status: ${status}`,
    'freshness_score: 1',
    'half_life_days: 180',
    ...(extraFm ? [extraFm] : []),
    '---',
    humanBefore,
    PROVENANCE_START,
    provenanceInner,
    PROVENANCE_END,
    humanAfter,
  ].join('\n');
  const absPath = path.join(vault, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, md, 'utf8');
  return md;
}

test('L1: auto-heals moved member path and sentinel wikilink, preserving prose outside sentinel', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);
  const n1 = insertNote(db, { path: '10 노트/alpha.md', title: 'Alpha', bodyHash: 'bh_alpha', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  const n2 = insertNote(db, { path: '10 노트/beta.md', title: 'Beta', bodyHash: 'bh_beta', vec: [0.7, 0.7, 0, 0, 0, 0, 0, 0] });
  const n3 = insertNote(db, { path: '10 노트/gamma.md', title: 'Gamma', bodyHash: 'bh_gamma', vec: [0, 0, 1, 0, 0, 0, 0, 0] });
  const fusionNotePath = '30 아이디어/융합/fusion-1-test.md';
  const origMd = await writeFusionNote(env.vault, fusionNotePath);

  const fid = insertFusion(db, {
    sig: 'sig-heal',
    members: [
      { ...n1, source_path: '00 수집함/alpha.md' },
      n2,
    ],
    centroid: centroidBuf([[1, 0, 0, 0, 0, 0, 0, 0], [0.7, 0.7, 0, 0, 0, 0, 0, 0]]),
    notePath: fusionNotePath,
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });

  // Also ensure archived fusion is excluded from L1 path healing
  insertFusion(db, {
    sig: 'sig-archived',
    status: 'archived',
    members: [{ ...n3, source_path: '00 수집함/gamma.md' }],
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });
  db.close();

  const now = () => new Date('2026-12-10T00:00:00.000Z');
  // Dry-run does not mutate DB or vault
  const dry = await auditFusions({ config: env.cfg, stateRoot: env.state, apply: false, now });
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.path_healed.length, 1);
  assert.equal(dry.path_healed[0].old_path, '00 수집함/alpha.md');
  assert.equal(dry.path_healed[0].new_path, '10 노트/alpha.md');
  assert.equal(await readFile(path.join(env.vault, fusionNotePath), 'utf8'), origMd);

  // Apply heals fusion_member.source_path and wikilink strictly inside sentinel
  const applied = await auditFusions({ config: env.cfg, stateRoot: env.state, apply: true, now });
  assert.equal(applied.path_healed.length, 1);
  assert.equal(applied.path_healed[0].note_wikilink_healed, true);

  const afterMd = await readFile(path.join(env.vault, fusionNotePath), 'utf8');
  // Outside sentinel untouched (the [[00 수집함/alpha]] in human prose MUST remain untouched!)
  const origBefore = origMd.slice(0, origMd.indexOf(PROVENANCE_START));
  const afterBefore = afterMd.slice(0, afterMd.indexOf(PROVENANCE_START));
  assert.equal(afterBefore, origBefore);
  const origAfter = origMd.slice(origMd.indexOf(PROVENANCE_END) + PROVENANCE_END.length);
  const afterAfter = afterMd.slice(afterMd.indexOf(PROVENANCE_END) + PROVENANCE_END.length);
  assert.equal(afterAfter, origAfter);
  // Inside sentinel updated
  const inside = afterMd.slice(afterMd.indexOf(PROVENANCE_START), afterMd.indexOf(PROVENANCE_END));
  assert.ok(inside.includes('[[10 노트/alpha]]'));
  assert.ok(!inside.includes('[[00 수집함/alpha]]'));

  const ro = openSynapseDb(env.dbPath, { readOnly: true });
  const healedRow = ro.prepare('SELECT source_path FROM fusion_member WHERE fusion_id = ? AND note_id = ?').get(fid, n1.id);
  assert.equal(healedRow.source_path, '10 노트/alpha.md');
  const events = ro.prepare(`SELECT kind FROM fusion_event WHERE fusion_id = ? AND kind = 'path_healed'`).all(fid);
  assert.equal(events.length, 1);
  ro.close();
});

test('L1: body_hash change triggers needs_review only on embedding shift >= 0.05 or unavailable vector', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);

  // Fusion 1: body_hash changed, vec unchanged -> stays active
  const a1 = insertNote(db, { path: '10 노트/a1.md', bodyHash: 'bh_a1_old', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  const a2 = insertNote(db, { path: '10 노트/a2.md', bodyHash: 'bh_a2', vec: [0.8, 0.6, 0, 0, 0, 0, 0, 0] });
  const fSameVec = insertFusion(db, {
    sig: 'sig-same-vec',
    members: [a1, a2],
    centroid: centroidBuf([[1, 0, 0, 0, 0, 0, 0, 0], [0.8, 0.6, 0, 0, 0, 0, 0, 0]]),
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare(`UPDATE note SET body_hash = 'bh_a1_new' WHERE id = ?`).run(a1.id);

  // Fusion 2: body_hash changed, tiny vector shift (< 0.05) -> stays active
  const b1 = insertNote(db, { path: '10 노트/b1.md', bodyHash: 'bh_b1_old', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  const b2 = insertNote(db, { path: '10 노트/b2.md', bodyHash: 'bh_b2', vec: [0.8, 0.6, 0, 0, 0, 0, 0, 0] });
  const fTinyShift = insertFusion(db, {
    sig: 'sig-tiny-shift',
    members: [b1, b2],
    centroid: centroidBuf([[1, 0, 0, 0, 0, 0, 0, 0], [0.8, 0.6, 0, 0, 0, 0, 0, 0]]),
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare(`UPDATE note SET body_hash = 'bh_b1_new', note_vec = ? WHERE id = ?`)
    .run(vecBuf([0.995, 0.10, 0, 0, 0, 0, 0, 0]), b1.id);

  // Fusion 3: body_hash changed, large orthogonal shift (>= 0.05) -> needs_review
  const c1 = insertNote(db, { path: '10 노트/c1.md', bodyHash: 'bh_c1_old', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  const c2 = insertNote(db, { path: '10 노트/c2.md', bodyHash: 'bh_c2', vec: [0.8, 0.6, 0, 0, 0, 0, 0, 0] });
  const fLargeShift = insertFusion(db, {
    sig: 'sig-large-shift',
    members: [c1, c2],
    centroid: centroidBuf([[1, 0, 0, 0, 0, 0, 0, 0], [0.8, 0.6, 0, 0, 0, 0, 0, 0]]),
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare(`UPDATE note SET body_hash = 'bh_c1_new', note_vec = ? WHERE id = ?`)
    .run(vecBuf([0, 0, 0, 0, 1, 0, 0, 0]), c1.id);

  // Fusion 4: body_hash changed, vector unavailable -> needs_review
  const d1 = insertNote(db, { path: '10 노트/d1.md', bodyHash: 'bh_d1_old', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  const fNoVec = insertFusion(db, {
    sig: 'sig-no-vec',
    members: [d1],
    centroid: null,
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
  });
  db.prepare(`UPDATE note SET body_hash = 'bh_d1_new', note_vec = NULL WHERE id = ?`).run(d1.id);
  db.close();

  const res = await auditFusions({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-10T00:00:00.000Z'),
  });

  const byId = new Map(res.fusions.map((f) => [f.fusion_id, f]));
  assert.equal(byId.get(fSameVec).status, 'active');
  assert.equal(byId.get(fTinyShift).status, 'active');
  assert.equal(byId.get(fLargeShift).status, 'needs_review');
  assert.equal(byId.get(fNoVec).status, 'needs_review');
  assert.equal(res.source_drifts.length, 2);
  assert.ok(res.source_drifts.find((d) => d.fusion_id === fLargeShift).embedding_shift >= 0.05);
  assert.equal(res.source_drifts.find((d) => d.fusion_id === fNoVec).vector_unavailable, true);

  const ro = openSynapseDb(env.dbPath, { readOnly: true });
  const driftEvents = ro.prepare(`SELECT fusion_id FROM fusion_event WHERE kind = 'source_drift'`).all();
  assert.deepEqual(driftEvents.map((e) => e.fusion_id).sort(), [fLargeShift, fNoVec].sort());
  ro.close();
});

test('L2: detects challenger expansion_ready (cos >= 0.72, non-dup) and superseded_member', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);

  const m1 = insertNote(db, { path: '10 노트/m1.md', title: 'Alpha Sensor', vec: [0.85, 0.52, 0, 0, 0, 0, 0, 0], indexedAt: '2026-11-01T00:00:00.000Z' });
  const m2 = insertNote(db, { path: '10 노트/m2.md', title: 'Beta Runner', vec: [0.85, 0, 0.52, 0, 0, 0, 0, 0], indexedAt: '2026-11-01T00:00:00.000Z' });
  const fid = insertFusion(db, {
    sig: 'sig-challenger',
    members: [m1, m2],
    centroid: centroidBuf([[0.85, 0.52, 0, 0, 0, 0, 0, 0], [0.85, 0, 0.52, 0, 0, 0, 0, 0]]),
    lastVerifiedAt: '2026-12-01T00:00:00.000Z',
    memberCount: 2,
  });

  // Valid challenger: new indexed_at, distinct title, cos to centroid ~0.83 (>= 0.72), cos to each member ~0.71 (<= 0.86)
  const goodCand = insertNote(db, {
    path: '10 노트/gamma-eval.md',
    title: 'Gamma Evaluator',
    topic: '평가·벤치마크',
    vec: [0.85, 0, 0, 0.52, 0, 0, 0, 0],
    indexedAt: '2026-12-05T00:00:00.000Z',
  });
  // Near-duplicate of m1 (rejected)
  insertNote(db, {
    path: '10 노트/m1-copy.md',
    title: 'Alpha Sensor v2',
    vec: [0.84, 0.54, 0, 0, 0, 0, 0, 0],
    indexedAt: '2026-12-05T00:00:00.000Z',
  });
  // Old note indexed before last_verified_at (ignored)
  insertNote(db, {
    path: '10 노트/old-peer.md',
    title: 'Delta Old Peer',
    vec: [0.85, 0, 0, 0, 0.52, 0, 0, 0],
    indexedAt: '2026-11-15T00:00:00.000Z',
  });

  db.close();

  // Insert orphan row directly with foreign_keys = OFF to simulate deleted source note
  const rawDb = new DatabaseSync(env.dbPath);
  rawDb.exec('PRAGMA foreign_keys = OFF;');
  const fOrphan = rawDb.prepare(`
    INSERT INTO fusion(cluster_signature, status, signal, member_count, score, freshness_score, half_life_days, created_at, last_verified_at)
    VALUES ('sig-orphan-real', 'active', 'cross_topic_bridge', 2, 0.7, 1.0, 180, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    RETURNING id
  `).get().id;
  rawDb.prepare(`
    INSERT INTO fusion_member(fusion_id, note_id, role_label, source_path, source_body_hash)
    VALUES (?, 99999, 'method', '10 노트/gone.md', 'bh_gone')
  `).run(fOrphan);
  rawDb.close();

  const res = await auditFusions({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-10T00:00:00.000Z'),
  });

  assert.equal(res.expansion_ready.length, 1);
  assert.equal(res.expansion_ready[0].fusion_id, fid);
  assert.equal(res.expansion_ready[0].challenger_note_id, goodCand.id);
  assert.ok(res.expansion_ready[0].cosine_to_centroid >= 0.72);

  assert.ok(res.superseded_members.some((s) => s.fusion_id === fOrphan && s.note_id === 99999 && s.reason === 'member_missing'));
  assert.ok(res.superseded_members.some((s) => s.fusion_id === fOrphan && s.reason === 'member_count_mismatch'));

  const ro = openSynapseDb(env.dbPath, { readOnly: true });
  assert.equal(ro.prepare(`SELECT COUNT(*) AS c FROM fusion_event WHERE fusion_id = ? AND kind = 'expansion_ready'`).get(fid).c, 1);
  assert.ok(ro.prepare(`SELECT COUNT(*) AS c FROM fusion_event WHERE fusion_id = ? AND kind = 'superseded_member'`).get(fOrphan).c >= 1);
  ro.close();
});

test('L3: domain half-life (60d repo vs 180d paper), arXiv revision -0.20 penalty, and evergreen exemption', () => {
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  const atDays = (d) => new Date(baseMs + d * 86_400_000);

  // Repo member -> 60d half-life
  const repo60 = computeFusionFreshness(
    { status: 'active', last_verified_at: '2026-01-01T00:00:00.000Z', half_life_days: 180 },
    { members: [{ kind: 'repo' }, { kind: 'paper' }], now: atDays(60) },
  );
  assert.equal(repo60.half_life_days, 60);
  assert.equal(repo60.freshness, 0.5);
  assert.equal(repo60.tier, 'aging');

  const repo90 = computeFusionFreshness(
    { status: 'active', last_verified_at: '2026-01-01T00:00:00.000Z', half_life_days: 60 },
    { members: [{ kind: 'repo' }], now: atDays(90) },
  );
  assert.ok(repo90.freshness < 0.40);
  assert.equal(repo90.tier, 'stale');
  assert.equal(repo90.archive_proposed, true);

  // Paper-only -> 180d half-life
  const paper60 = computeFusionFreshness(
    { status: 'active', last_verified_at: '2026-01-01T00:00:00.000Z', half_life_days: 60 },
    { members: [{ kind: 'paper' }], now: atDays(60) },
  );
  assert.equal(paper60.half_life_days, 180);
  assert.ok(paper60.freshness >= 0.70);
  assert.equal(paper60.tier, 'fresh');

  // Unverified arXiv revisions deduct 0.20 each, clamped to [0, 1]
  const rev2 = computeFusionFreshness(
    { status: 'active', last_verified_at: '2026-01-01T00:00:00.000Z', half_life_days: 180 },
    {
      members: [{ kind: 'paper' }],
      events: [
        { kind: 'arxiv_revision', ts: '2025-12-20T00:00:00.000Z' }, // before verified -> ignored
        { kind: 'arxiv_revision', ts: '2026-01-02T00:00:00.000Z' }, // unverified #1
        { kind: 'arxiv_revision', ts: '2026-01-03T00:00:00.000Z' }, // unverified #2
      ],
      now: atDays(0),
    },
  );
  assert.equal(rev2.unverified_arxiv_revisions, 2);
  assert.equal(rev2.freshness, 0.6);
  assert.equal(rev2.tier, 'aging');

  const revClamp = computeFusionFreshness(
    { status: 'active', last_verified_at: '2026-01-01T00:00:00.000Z', half_life_days: 180 },
    {
      members: [{ kind: 'paper' }],
      events: Array.from({ length: 6 }, (_, i) => ({
        kind: 'arxiv_revision',
        ts: `2026-01-0${i + 2}T00:00:00.000Z`,
      })),
      now: atDays(0),
    },
  );
  assert.equal(revClamp.freshness, 0);
  assert.equal(revClamp.tier, 'stale');

  // Evergreen exemption
  const evergreen = computeFusionFreshness(
    { status: 'evergreen', last_verified_at: '2025-01-01T00:00:00.000Z', half_life_days: 60 },
    {
      members: [{ kind: 'repo' }],
      events: [{ kind: 'arxiv_revision', ts: '2026-01-02T00:00:00.000Z' }],
      now: atDays(365),
    },
  );
  assert.equal(evergreen.freshness, 1.0);
  assert.equal(evergreen.tier, 'evergreen');
  assert.equal(evergreen.archive_proposed, false);
});

test('L4: refreshFusionNote updates only provenance frontmatter and sentinel inner block (byte-identical human prose)', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);
  const n1 = insertNote(db, { path: '10 노트/p1.md', kind: 'repo' });
  const fusionNotePath = '30 아이디어/융합/fusion-10-human.md';
  const origMd = await writeFusionNote(env.vault, fusionNotePath, {
    humanBefore: '# 제목\n\n## 융합 핵심 가설\n사람이 직접 작성한 귀중한 첫 번째 단락 (공백  유지).\n',
    humanAfter: '\n## 사람 검토 메모 & 실험 결과\n실험 결과: 성공!\n- 직접 추가한 불릿\n',
  });
  const fid = insertFusion(db, {
    sig: 'sig-l4',
    status: 'needs_review',
    members: [n1],
    notePath: fusionNotePath,
    halfLifeDays: 60,
    lastVerifiedAt: '2026-11-01T00:00:00.000Z',
  });
  db.prepare(`INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, '2026-11-10T00:00:00.000Z', 'arxiv_revision', '{}')`).run(fid);
  db.close();

  const res = await refreshFusionNote({
    fusionId: fid,
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-01T00:00:00.000Z'), // 30 days elapsed -> repo ~0.7071 - 0.20 = 0.5071
  });

  assert.equal(res.sentinel_found, true);
  assert.equal(res.note_updated, true);
  assert.equal(res.resynthesis_recommended, true);
  assert.equal(res.resynthesis_strategy, 'create_v2_note');

  const afterMd = await readFile(path.join(env.vault, fusionNotePath), 'utf8');
  const parsed = validateNote(afterMd);
  assert.equal(parsed.data.synapse_status, 'needs_review');
  assert.equal(parsed.data.synapse_freshness, res.freshness);
  assert.equal(parsed.data.synapse_verified_at, '2026-11-01');

  const origParsed = validateNote(origMd);
  const origBeforeSentinel = origParsed.body.slice(0, origParsed.body.indexOf(PROVENANCE_START));
  const afterBeforeSentinel = parsed.body.slice(0, parsed.body.indexOf(PROVENANCE_START));
  assert.equal(afterBeforeSentinel, origBeforeSentinel);

  const origAfterSentinel = origParsed.body.slice(origParsed.body.indexOf(PROVENANCE_END) + PROVENANCE_END.length);
  const afterAfterSentinel = parsed.body.slice(parsed.body.indexOf(PROVENANCE_END) + PROVENANCE_END.length);
  assert.equal(afterAfterSentinel, origAfterSentinel);

  const inside = parsed.body.slice(parsed.body.indexOf(PROVENANCE_START), parsed.body.indexOf(PROVENANCE_END));
  assert.match(inside, /v2/u);
  assert.match(inside, /\[\[00 수집함\/alpha\]\]/u);
});

test('L5: 90-day stale emits archive_proposed without deleting files; explicit archive & verify work cleanly', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);
  const n1 = insertNote(db, { path: '10 노트/old-repo.md', kind: 'repo' });
  const fusionNotePath = '30 아이디어/융합/fusion-stale.md';
  await writeFusionNote(env.vault, fusionNotePath);

  const fid = insertFusion(db, {
    sig: 'sig-stale-90',
    status: 'active',
    members: [n1],
    notePath: fusionNotePath,
    halfLifeDays: 60,
    lastVerifiedAt: '2026-08-01T00:00:00.000Z',
  });
  db.close();

  const auditRes = await auditFusions({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-01T00:00:00.000Z'), // 122 days elapsed
  });
  assert.equal(auditRes.auto_delete, false);
  assert.equal(auditRes.archive_proposed.length, 1);
  assert.equal(auditRes.archive_proposed[0].fusion_id, fid);
  assert.equal(auditRes.fusions[0].status, 'stale');
  assert.equal(existsSync(path.join(env.vault, fusionNotePath)), true);

  // Explicit archive updates status and frontmatter without deleting file
  const arch = await archiveFusion({
    fusionId: fid,
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(arch.status, 'archived');
  assert.equal(arch.file_deleted, false);
  assert.equal(arch.note_updated, true);
  assert.equal(existsSync(path.join(env.vault, fusionNotePath)), true);
  const archivedMd = await readFile(path.join(env.vault, fusionNotePath), 'utf8');
  assert.equal(validateNote(archivedMd).data.status, 'archived');
  assert.match(archivedMd, /사람이 정교하게 다듬은 본문 문장/);

  // Verify with --evergreen restores evergreen status and freshness=1.0
  const ver = await verifyFusion({
    fusionId: fid,
    evergreen: true,
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-03T00:00:00.000Z'),
  });
  assert.equal(ver.status, 'evergreen');
  assert.equal(ver.freshness, 1.0);
  assert.equal(ver.next_review_due, null);
  const verifiedMd = await readFile(path.join(env.vault, fusionNotePath), 'utf8');
  assert.equal(validateNote(verifiedMd).data.synapse_status, 'evergreen');
});

test('privacy redaction hides local_only / LORE / 90 검토 / Second Brain paths and titles in audit JSON', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);

  const priv1 = insertNote(db, {
    path: 'LORE/비공개메모.md',
    title: 'PRIVATE_ALPHA_DIARY',
    kind: 'repo',
    localOnly: 1,
    bodyHash: 'bh_p1',
    vec: [0.85, 0.52, 0, 0, 0, 0, 0, 0],
    indexedAt: '2026-10-01T00:00:00.000Z',
  });
  const priv2 = insertNote(db, {
    path: 'Second Brain/journal.md',
    title: 'CONFIDENTIAL_BETA_REFLECTION',
    localOnly: 1,
    bodyHash: 'bh_p2',
    vec: [0.85, 0, 0.52, 0, 0, 0, 0, 0],
    indexedAt: '2026-10-01T00:00:00.000Z',
  });
  // Trigger path_healed + drift + challenger + archive_proposed on local_only fusion
  insertFusion(db, {
    sig: 'sig-priv',
    members: [
      { ...priv1, source_path: '90 검토/이전경로.md' },
      priv2,
    ],
    centroid: centroidBuf([[0.85, 0.52, 0, 0, 0, 0, 0, 0], [0.85, 0, 0.52, 0, 0, 0, 0, 0]]),
    notePath: 'LORE/fusion-secret.md',
    halfLifeDays: 60,
    lastVerifiedAt: '2026-08-01T00:00:00.000Z',
  });
  db.prepare(`UPDATE note SET body_hash = 'bh_p2_changed', note_vec = NULL WHERE id = ?`).run(priv2.id);
  insertNote(db, {
    path: 'Second Brain/SECRET_CHALLENGER.md',
    title: 'HIDDEN_GAMMA_SYNTHESIS',
    localOnly: 1,
    vec: [0.85, 0, 0, 0.52, 0, 0, 0, 0],
    indexedAt: '2026-11-01T00:00:00.000Z',
  });
  db.close();

  const res = await auditFusions({
    config: env.cfg,
    stateRoot: env.state,
    apply: false,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const serialized = JSON.stringify(res);
  for (const secret of [
    'LORE/',
    '90 검토/',
    'Second Brain/',
    'PRIVATE_ALPHA_DIARY',
    'CONFIDENTIAL_BETA_REFLECTION',
    'SECRET_CHALLENGER',
    'HIDDEN_GAMMA_SYNTHESIS',
    '비공개메모',
    '이전경로',
    'fusion-secret',
  ]) {
    assert.equal(serialized.includes(secret), false, `Audit leaked sensitive string: ${secret}`);
  }
  assert.ok(res.path_healed.length === 1 && res.path_healed[0].old_path === '(local_only)');
  assert.ok(res.source_drifts.length === 1 && res.source_drifts[0].source_path === '(local_only)');
  assert.ok(res.expansion_ready.length === 1 && res.expansion_ready[0].title === '(local_only)');
  assert.ok(res.archive_proposed.length === 1 && res.archive_proposed[0].note_path === '(local_only)');
});

test('L1 heals by matching body_hash when note_id changed, and L4 skips body write when sentinel is missing', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);
  const newMoved = insertNote(db, {
    path: '10 노트/moved-by-hash.md',
    title: 'Moved By Hash',
    bodyHash: 'bh_unique_move',
    vec: [1, 0, 0, 0, 0, 0, 0, 0],
  });
  const noSentinelPath = '30 아이디어/융합/no-sentinel.md';
  const noSentinelMd = '---\ntype: fusion-bridge\nstatus: active\n---\n# 수동 노트\n센티넬 없는 본문입니다.\n';
  await writeFile(path.join(env.vault, noSentinelPath), noSentinelMd, 'utf8');
  db.close();

  const rawDb = new DatabaseSync(env.dbPath);
  rawDb.exec('PRAGMA foreign_keys = OFF;');
  const fid = rawDb.prepare(`
    INSERT INTO fusion(cluster_signature, status, signal, member_count, score, freshness_score, half_life_days, note_path, created_at, last_verified_at)
    VALUES ('sig-hash-heal', 'active', 'cross_topic_bridge', 1, 0.7, 1.0, 180, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    RETURNING id
  `).get(noSentinelPath).id;
  rawDb.prepare(`
    INSERT INTO fusion_member(fusion_id, note_id, role_label, source_path, source_body_hash)
    VALUES (?, 88888, 'method', '00 수집함/old-hash.md', 'bh_unique_move')
  `).run(fid);
  rawDb.close();

  const healed = await auditFusions({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-05T00:00:00.000Z'),
  });
  assert.equal(healed.path_healed.length, 1);
  assert.equal(healed.path_healed[0].matched_by, 'body_hash');
  assert.equal(healed.path_healed[0].note_id, newMoved.id);
  assert.equal(healed.path_healed[0].new_path, '10 노트/moved-by-hash.md');

  const ref = await refreshFusionNote({
    fusionId: fid,
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    now: () => new Date('2026-12-05T00:00:00.000Z'),
  });
  assert.equal(ref.sentinel_found, false);
  assert.equal(ref.reason, 'sentinel_missing');
  assert.equal(ref.note_updated, false);
  assert.equal(await readFile(path.join(env.vault, noSentinelPath), 'utf8'), noSentinelMd);
});

test('guide fusion_counts includes full decay breakdown and CLI routes audit/refresh/verify/archive', async (t) => {
  const env = await createFixture(t);
  const db = openSynapseDb(env.dbPath);
  const repo = insertNote(db, { path: '10 노트/r.md', kind: 'repo' });
  const paper = insertNote(db, { path: '10 노트/p.md', kind: 'paper' });
  const now = new Date('2026-12-20T00:00:00.000Z');
  const daysAgoIso = (d) => new Date(now.getTime() - d * 86_400_000).toISOString();

  const fFresh = insertFusion(db, { sig: 'g-fresh', status: 'active', members: [paper], lastVerifiedAt: daysAgoIso(10) });
  insertFusion(db, { sig: 'g-aging', status: 'active', members: [repo], lastVerifiedAt: daysAgoIso(60) });
  insertFusion(db, { sig: 'g-stale', status: 'active', members: [repo], lastVerifiedAt: daysAgoIso(120) });
  insertFusion(db, { sig: 'g-review', status: 'needs_review', members: [paper], lastVerifiedAt: daysAgoIso(5) });
  insertFusion(db, { sig: 'g-ever', status: 'evergreen', members: [repo], lastVerifiedAt: daysAgoIso(300) });
  insertFusion(db, { sig: 'g-arch', status: 'archived', members: [repo], lastVerifiedAt: daysAgoIso(200) });
  insertFusion(db, { sig: 'g-pend', status: 'pending_synthesis', members: [paper], lastVerifiedAt: daysAgoIso(1) });
  db.close();

  const guide = buildSynapseGuide({ config: env.cfg, stateRoot: env.state, dbPath: env.dbPath, now });
  assert.deepEqual(guide.fusion_counts, {
    total: 7,
    active: 3,
    pending_synthesis: 1,
    fresh: 1,
    aging: 1,
    stale: 1,
    needs_review: 1,
    evergreen: 1,
    archived: 1,
    archive_proposed: 1,
  });

  // CLI routing tests
  const runCliCap = async (args) => {
    const out = [];
    const code = await cli.runCli(args, {
      deps: { load: async () => env.cfg, stateRoot: () => env.state },
      write: (s) => out.push(s),
      writeError: () => {},
    });
    return { code, out };
  };

  const auditCli = await runCliCap(['synapse', 'fusion', 'audit', '--json']);
  assert.equal(auditCli.code, 0);
  assert.equal(JSON.parse(auditCli.out[0]).fusions_audited, 7);

  const refreshCli = await runCliCap(['synapse', 'fusion', 'refresh', String(fFresh), '--json']);
  assert.equal(refreshCli.code, 0);
  assert.equal(JSON.parse(refreshCli.out[0]).fusion_id, fFresh);

  const verifyCli = await runCliCap(['synapse', 'fusion', 'verify', String(fFresh), '--evergreen', '--apply', '--json']);
  assert.equal(verifyCli.code, 0);
  assert.equal(JSON.parse(verifyCli.out[0]).status, 'evergreen');

  const archiveCli = await runCliCap(['synapse', 'fusion', 'archive', String(fFresh), '--apply', '--json']);
  assert.equal(archiveCli.code, 0);
  assert.equal(JSON.parse(archiveCli.out[0]).status, 'archived');
  assert.equal(JSON.parse(archiveCli.out[0]).file_deleted, false);

  // Invalid CLI invocations return exit code 2
  assert.equal((await runCliCap(['synapse', 'fusion', 'audit', '--dry-run', '--apply'])).code, 2);
  assert.equal((await runCliCap(['synapse', 'fusion', 'refresh'])).code, 2);
  assert.equal((await runCliCap(['synapse', 'fusion', 'verify', 'abc'])).code, 2);
  assert.equal((await runCliCap(['synapse', 'fusion', 'archive', '0'])).code, 2);
});
