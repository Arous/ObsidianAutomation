import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as cli from '../src/cli.js';
import { defaultConfig } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { queuePublicInput } from '../src/public-input.js';
import {
  formatWikilinkTarget,
  getSynapseActivity,
  indexVault,
  int8ToBuffer,
  isSkipLinkNote,
  linkVault,
  openSynapseDb,
  quantizeInt8,
} from '../src/synapse/index.js';

function basisVec(entries, dim = 768) {
  const arr = new Float32Array(dim);
  for (const [idx, val] of entries) {
    arr[idx] = val;
  }
  return int8ToBuffer(quantizeInt8(arr));
}

function pairVec(cosWithAxis0, orthoAxis, dim = 768) {
  const sinVal = Math.sqrt(Math.max(0, 1 - cosWithAxis0 * cosWithAxis0));
  return basisVec([[0, cosWithAxis0], [orthoAxis, sinVal]], dim);
}

function createTempLinkerEnv(t) {
  return mkdtemp(path.join(tmpdir(), 'synapse-linker-')).then(async (root) => {
    t.after(() => rm(root, { recursive: true, force: true }));
    const vault = path.join(root, 'vault');
    const state = path.join(root, 'state');
    await mkdir(path.join(vault, '00 수집함'), { recursive: true });
    await mkdir(path.join(vault, '10 노트'), { recursive: true });
    await mkdir(path.join(vault, '90 검토'), { recursive: true });
    const cfg = defaultConfig({ home: root, stateRoot: state });
    cfg.vault_path = vault;
    return { root, vault, state, cfg, dbPath: path.join(state, 'synapse.db') };
  });
}

function insertTestNote(db, {
  notePath,
  title = path.posix.basename(notePath, '.md'),
  kind = 'other',
  summary = '요약 테스트 문장입니다.',
  localOnly = 0,
  synapseExternal = null,
  classificationLocked = 0,
  vec = null,
  bodyHash = `b-${notePath}`,
  metaHash = `m-${notePath}`,
}) {
  const row = db.prepare(`
    INSERT INTO note(
      path, meta_hash, body_hash, title, kind, summary,
      local_only, synapse_external, classification_locked, note_vec, indexed_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    RETURNING id
  `).get(
    notePath,
    metaHash,
    bodyHash,
    title,
    kind,
    summary,
    localOnly ? 1 : 0,
    synapseExternal,
    classificationLocked ? 1 : 0,
    vec,
    '2026-12-16T00:00:00.000Z',
  );
  return row.id;
}

test('formatWikilinkTarget strips .md and normalizes NFD to NFC', () => {
  const nfd = '10 \u1102\u1169\u1110\u1173/\u1109\u1162\u11B7\u1111\u1173\u11AF.MD';
  assert.equal(formatWikilinkTarget(nfd), '[[10 노트/샘플]]');
  assert.equal(formatWikilinkTarget('LORE/memo.md'), '[[LORE/memo]]');
});

test('isSkipLinkNote identifies classification_locked, review_folder, and missing_vector', () => {
  const cfg = defaultConfig({ home: '/tmp/home' });
  const vec = basisVec([[0, 1]]);
  assert.equal(isSkipLinkNote({ path: '10 노트/a.md', classification_locked: 1, note_vec: vec }, cfg), 'classification_locked');
  assert.equal(isSkipLinkNote({ path: '90 검토/draft.md', classification_locked: 0, note_vec: vec }, cfg), 'review_folder');
  assert.equal(isSkipLinkNote({ path: '90 \u1100\u1165\u11B7\u1110\u1169/nfd.md', classification_locked: 0, note_vec: vec }, cfg), 'review_folder');
  assert.equal(isSkipLinkNote({ path: '90 검토2/not-review.md', classification_locked: 0, note_vec: vec }, cfg), null);
  assert.equal(isSkipLinkNote({ path: '10 노트/novec.md', classification_locked: 0, note_vec: null }, cfg), 'missing_vector');
  assert.equal(isSkipLinkNote({ path: '10 노트/ok.md', classification_locked: 0, note_vec: vec }, cfg), null);
});

test('linkVault throws synapse_db_missing when synapse.db does not exist', async (t) => {
  const { state, cfg } = await createTempLinkerEnv(t);
  await assert.rejects(
    () => linkVault({ config: cfg, stateRoot: state }),
    (err) => err?.code === 'synapse_db_missing',
  );
});

test('linkVault enforces Jev prefilter, public/local thresholds, duplicates, and body wikilinks', async (t) => {
  const { state, cfg, dbPath } = await createTempLinkerEnv(t);
  const db = openSynapseDb(dbPath);
  let ids;
  try {
    const srcId = insertTestNote(db, { notePath: '10 노트/src.md', vec: basisVec([[0, 1]]) });
    const dupId = insertTestNote(db, { notePath: '10 노트/dup.md', vec: pairVec(0.985, 1) });
    const bodyId = insertTestNote(db, { notePath: '10 노트/body.md', vec: pairVec(0.90, 2) });
    const jevPassId = insertTestNote(db, { notePath: '10 노트/jev-pass.md', vec: pairVec(0.60, 3) });
    const jevRejectId = insertTestNote(db, { notePath: '10 노트/jev-reject.md', vec: pairVec(0.66, 4) });
    const localPassId = insertTestNote(db, { notePath: '10 노트/local-pass.md', localOnly: 1, vec: pairVec(0.70, 5) });
    const localFailId = insertTestNote(db, { notePath: '10 노트/local-fail.md', localOnly: 1, vec: pairVec(0.64, 6) });
    const prefilterOutId = insertTestNote(db, { notePath: '10 노트/below-prefilter.md', vec: pairVec(0.45, 7) });
    ids = { srcId, dupId, bodyId, jevPassId, jevRejectId, localPassId, localFailId, prefilterOutId };

    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'wikilink', 1.0, 'body', '2026-12-16T00:00:00Z')`)
      .run(srcId, bodyId);
  } finally {
    db.close();
  }

  const seenJevPairs = [];
  const res = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    apply: false,
    judgeBatch: async ({ pairs }) => {
      const results = new Map();
      for (const { noteA, noteB } of pairs) {
        const key = `${noteA.id}:${noteB.id}`;
        seenJevPairs.push(noteB.path);
        if (noteB.id === ids.jevPassId) {
          results.set(key, { ok: true, skipped: false, fallback: false, policy: { allowed: true, tier: 'public' }, prob: 0.70, relation: 'complements', cached: false, input_tokens: 100, cost_usd: 0.001, errorCode: null });
        } else if (noteB.id === ids.jevRejectId) {
          results.set(key, { ok: true, skipped: false, fallback: false, policy: { allowed: true, tier: 'public' }, prob: 0.01, relation: 'unrelated', cached: false, input_tokens: 100, cost_usd: 0.001, errorCode: null });
        } else {
          results.set(key, { ok: false, skipped: true, fallback: false, policy: { allowed: false, tier: 'L0', reason: 'local_only_disabled' }, prob: null, relation: null, cached: false, input_tokens: 0, cost_usd: 0, errorCode: 'local_only_disabled' });
        }
      }
      return {
        results,
        stats: {
          total: pairs.length,
          evaluated: 2,
          cached: 0,
          api_calls: 2,
          fallbacks: 0,
          input_tokens: 200,
          cost_usd: 0.002,
          l1_allowed: 0,
          l1_blocked_disabled: 2,
          l1_blocked_opt_out: 0,
          l1_blocked_deny_path: 0,
          l1_blocked_secret: 0,
          errors_count: 0,
          error_codes: [],
        },
      };
    },
  });

  assert.equal(res.mode, 'dry_run');
  assert.equal(res.scanned, 1);
  assert.equal(res.eligible, 1);
  assert.equal(res.changed_notes, 1);
  assert.equal(res.applied_notes, 0);
  assert.ok(!seenJevPairs.includes('10 노트/below-prefilter.md'), 'prefilter skips cos < 0.52');
  assert.ok(!seenJevPairs.includes('10 노트/dup.md'), 'duplicates not sent to jev');
  assert.ok(!seenJevPairs.includes('10 노트/body.md'), 'body-linked notes not sent to jev');

  const change = res.changes[0];
  assert.deepEqual(change.desired_links, ['10 노트/jev-pass.md', '10 노트/local-pass.md']);
  assert.deepEqual(change.desired_wikilinks, ['[[10 노트/jev-pass]]', '[[10 노트/local-pass]]']);
  assert.deepEqual(change.duplicates.map((d) => d.path), ['10 노트/dup.md']);

  // Verify --no-jev does not call judgeBatch and relies on local_cos_min (0.68).
  let called = false;
  const noJevRes = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    noJev: true,
    judgeBatch: async () => { called = true; throw new Error('must not call judgeBatch'); },
  });
  assert.equal(called, false);
  assert.deepEqual(noJevRes.changes[0].desired_links, ['10 노트/local-pass.md']);
});

test('linkVault enforces global hub_cap, max_per_note, and non-recomputed incoming seed', async (t) => {
  const { state, cfg, dbPath } = await createTempLinkerEnv(t);
  cfg.synapse.links.hub_cap = 3;
  cfg.synapse.links.max_per_note = 2;

  const db = openSynapseDb(dbPath);
  try {
    const hubId = insertTestNote(db, { notePath: '10 노트/hub.md', vec: basisVec([[0, 1]]) });
    // Locked note already holds 1 incoming synapse_link to hub (non-recomputed seed).
    const lockedId = insertTestNote(db, { notePath: '10 노트/locked.md', classificationLocked: 1, vec: pairVec(0.85, 1) });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'synapse_link', 0.85, 'synapse_links', '2026-12-16T00:00:00Z')`)
      .run(lockedId, hubId);

    // 4 eligible sources that strongly match hub (cos ~0.80) but weakly match each other (cos ~0.64 < 0.68).
    for (let i = 1; i <= 4; i += 1) {
      insertTestNote(db, { notePath: `10 노트/s${i}.md`, vec: pairVec(0.80, i + 1) });
    }
    // Note with 3 candidates on orthogonal axes to verify max_per_note = 2.
    insertTestNote(db, { notePath: '10 노트/multi-src.md', vec: basisVec([[100, 1]]) });
    insertTestNote(db, { notePath: '10 노트/multi-1.md', vec: basisVec([[100, 0.90], [101, Math.sqrt(1 - 0.81)]]) });
    insertTestNote(db, { notePath: '10 노트/multi-2.md', vec: basisVec([[100, 0.85], [102, Math.sqrt(1 - 0.7225)]]) });
    insertTestNote(db, { notePath: '10 노트/multi-3.md', vec: basisVec([[100, 0.80], [103, 0.60]]) });
  } finally {
    db.close();
  }

  const res = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: false });
  assert.equal(res.skipped, 1);
  assert.equal(res.skipped_reasons.classification_locked, 1);

  // hub already has 1 incoming from locked.md -> only 2 more of s1..s4 can link to hub (total 3 = hub_cap).
  const hubInboundFromChanges = res.changes.filter((c) => c.desired_links.includes('10 노트/hub.md'));
  assert.equal(hubInboundFromChanges.length, 2);

  // multi-src only receives top 2 (max_per_note = 2).
  const multiChange = res.changes.find((c) => c.path === '10 노트/multi-src.md');
  assert.deepEqual(multiChange.desired_links, ['10 노트/multi-1.md', '10 노트/multi-2.md']);
});

test('linkVault applies +0.03 hysteresis to protect incumbents and removes dropped incumbents', async (t) => {
  const { state, cfg, dbPath } = await createTempLinkerEnv(t);
  cfg.synapse.links.max_per_note = 1;
  cfg.synapse.links.candidate_pool = 2;

  const db = openSynapseDb(dbPath);
  try {
    // Source A has incumbent B (cos 0.66: passes 0.68 - 0.03 = 0.65, effective 0.69) and challenger C (cos 0.68: effective 0.68).
    // Incumbent B MUST survive!
    const aId = insertTestNote(db, { notePath: '10 노트/a.md', vec: basisVec([[0, 1]]) });
    const bId = insertTestNote(db, { notePath: '10 노트/b-incumbent.md', vec: pairVec(0.66, 1) });
    insertTestNote(db, { notePath: '10 노트/c-challenger-close.md', vec: pairVec(0.68, 2) });

    // Source X has incumbent Y (cos 0.68, effective 0.71) and strong challenger Z (cos 0.74 > 0.71).
    // Challenger Z beats Y by > 0.03 so Z replaces Y!
    const xId = insertTestNote(db, { notePath: '10 노트/x.md', vec: basisVec([[50, 1]]) });
    const yId = insertTestNote(db, { notePath: '10 노트/y-incumbent.md', vec: basisVec([[50, 0.68], [51, Math.sqrt(1 - 0.68 * 0.68)]]) });
    insertTestNote(db, { notePath: '10 노트/z-challenger-strong.md', vec: basisVec([[50, 0.74], [52, Math.sqrt(1 - 0.74 * 0.74)]]) });

    // Source P has incumbent Q that dropped to cos 0.62 (< 0.68 - 0.03 = 0.65).
    // Incumbent Q MUST be removed!
    const pId = insertTestNote(db, { notePath: '10 노트/p.md', vec: basisVec([[80, 1]]) });
    const qId = insertTestNote(db, { notePath: '10 노트/q-dropped.md', vec: basisVec([[80, 0.62], [81, Math.sqrt(1 - 0.62 * 0.62)]]) });

    const insertEdge = db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'synapse_link', 0.70, 'synapse_links', '2026-12-16T00:00:00Z')`);
    insertEdge.run(aId, bId);
    insertEdge.run(xId, yId);
    insertEdge.run(pId, qId);
  } finally {
    db.close();
  }

  const res = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: false });
  // a.md keeps b-incumbent.md (unchanged -> not in changes)
  assert.equal(res.changes.find((c) => c.path === '10 노트/a.md'), undefined);

  const xChange = res.changes.find((c) => c.path === '10 노트/x.md');
  assert.deepEqual(xChange.added, ['10 노트/z-challenger-strong.md']);
  assert.deepEqual(xChange.removed, ['10 노트/y-incumbent.md']);

  const pChange = res.changes.find((c) => c.path === '10 노트/p.md');
  assert.deepEqual(pChange.desired_links, []);
  assert.deepEqual(pChange.removed, ['10 노트/q-dropped.md']);
});

test('linkVault enforces cumulative daily KST cap across runs, preserves BOM/body, updates meta_hash, and skips locked/review', async (t) => {
  const { vault, state, cfg } = await createTempLinkerEnv(t);
  cfg.synapse.scopes = ['inbox', 'notes', 'review'];
  cfg.synapse.embedder.min_chunk_chars = 10;

  // Create 4 pairs? Better: 1 hub + 3 unlinked notes + 1 locked + 1 review note.
  const hubBody = '에이전트 툴 게이트와 권한 경계를 검증하는 공통 메커니즘 노트입니다.';
  await writeFile(path.join(vault, '10 노트', 'hub.md'), `---\ntitle: Hub\n---\n# Hub\n${hubBody}\n`);
  // Add BOM on n1.md!
  await writeFile(path.join(vault, '10 노트', 'n1.md'), `\uFEFF---\ntitle: Note 1\n---\n# Note 1\n${hubBody}\n추가 문장 1.\n`);
  await writeFile(path.join(vault, '10 노트', 'n2.md'), `---\ntitle: Note 2\n---\n# Note 2\n${hubBody}\n추가 문장 2.\n`);
  await writeFile(path.join(vault, '10 노트', 'n3.md'), `---\ntitle: Note 3\n---\n# Note 3\n${hubBody}\n추가 문장 3.\n`);
  await writeFile(path.join(vault, '10 노트', 'locked.md'), `---\ntitle: Locked\nclassification_locked: true\n---\n# Locked\n${hubBody}\n`);
  await writeFile(path.join(vault, '90 검토', 'review.md'), `---\ntitle: Review\n---\n# Review\n${hubBody}\n`);

  // Embed with controlled vectors so cos(n_i, hub) = 0.80, cos(n_i, n_j) = 0.64 (< 0.68).
  const vecMap = new Map([
    ['Hub', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)))],
    ['Note 1', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.80 : i === 1 ? 0.60 : 0)))],
    ['Note 2', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.80 : i === 2 ? 0.60 : 0)))],
    ['Note 3', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.80 : i === 3 ? 0.60 : 0)))],
    ['Locked', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.80 : i === 4 ? 0.60 : 0)))],
    ['Review', quantizeInt8(Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? 0.80 : i === 5 ? 0.60 : 0)))],
  ]);
  const mockEmbedder = {
    async embedDocuments(items) {
      return items.map((item) => vecMap.get(item.title));
    },
    async close() {},
  };

  // 2026-12-16 23:50 KST = 2026-12-16T14:50:00Z
  const kstDay1A = () => new Date('2026-12-16T14:50:00.000Z');
  const kstDay1B = () => new Date('2026-12-16T14:55:00.000Z');
  const kstDay2 = () => new Date('2026-12-16T15:05:00.000Z'); // 2026-12-17 00:05 KST

  await indexVault({ config: cfg, stateRoot: state, embedder: mockEmbedder, now: kstDay1A });

  // Dry-run does not modify files or consume daily cap.
  const dryRes = await linkVault({ config: cfg, stateRoot: state, dailyCap: 2, noJev: true, apply: false, now: kstDay1A });
  assert.equal(dryRes.kst_date, '2026-12-16');
  assert.equal(dryRes.skipped, 2); // locked + review
  assert.equal(dryRes.changed_notes, 4); // hub + n1 + n2 + n3
  assert.equal(dryRes.deferred_by_daily_cap, 2);
  assert.equal(dryRes.applied_notes, 0);
  const n1RawBefore = await readFile(path.join(vault, '10 노트', 'n1.md'), 'utf8');
  assert.ok(n1RawBefore.startsWith('\uFEFF'));
  assert.equal(parseNote(n1RawBefore).data.synapse_links, undefined);

  // Apply Run 1 on KST 2026-12-16 with dailyCap=2: writes first 2 (hub.md, n1.md), defers n2.md, n3.md.
  const apply1 = await linkVault({ config: cfg, stateRoot: state, dailyCap: 2, noJev: true, apply: true, now: kstDay1A });
  assert.equal(apply1.applied_notes, 2);
  assert.equal(apply1.deferred_by_daily_cap, 2);
  assert.equal(apply1.daily_used_before, 0);
  assert.deepEqual(apply1.errors, []);

  // Verify BOM, body, and frontmatter fields on n1.md!
  const n1After = await readFile(path.join(vault, '10 노트', 'n1.md'), 'utf8');
  assert.ok(n1After.startsWith('\uFEFF'), 'BOM preserved');
  const n1Parsed = parseNote(n1After);
  assert.equal(n1Parsed.data.title, 'Note 1');
  assert.deepEqual(n1Parsed.data.synapse_links, ['[[10 노트/hub]]']);
  assert.equal(n1Parsed.data.synapse_checked, '2026-12-16');
  assert.equal(n1Parsed.body, parseNote(n1RawBefore).body);

  // Locked & review files remain untouched.
  assert.equal(parseNote(await readFile(path.join(vault, '10 노트', 'locked.md'), 'utf8')).data.synapse_links, undefined);
  assert.equal(parseNote(await readFile(path.join(vault, '90 검토', 'review.md'), 'utf8')).data.synapse_links, undefined);

  // Incremental re-index skips already-updated hub.md & n1.md because meta_hash & edges were updated!
  const reindexRes = await indexVault({ config: cfg, stateRoot: state, embedder: mockEmbedder, now: kstDay1B });
  assert.equal(reindexRes.indexed, 0);
  assert.equal(reindexRes.skipped, 6);

  // Apply Run 2 on SAME KST day (2026-12-16 23:55 KST): daily_used_before = 2 -> 0 written!
  const apply2 = await linkVault({ config: cfg, stateRoot: state, dailyCap: 2, noJev: true, apply: true, now: kstDay1B });
  assert.equal(apply2.daily_used_before, 2);
  assert.equal(apply2.applied_notes, 0);
  assert.equal(apply2.deferred_by_daily_cap, 2);
  assert.equal(parseNote(await readFile(path.join(vault, '10 노트', 'n2.md'), 'utf8')).data.synapse_links, undefined);

  // Apply Run 3 on NEXT KST day (2026-12-17 00:05 KST): daily_used_before = 0 -> applies remaining n2 & n3!
  const apply3 = await linkVault({ config: cfg, stateRoot: state, dailyCap: 2, noJev: true, apply: true, now: kstDay2 });
  assert.equal(apply3.kst_date, '2026-12-17');
  assert.equal(apply3.daily_used_before, 0);
  assert.equal(apply3.applied_notes, 2);
  assert.equal(apply3.deferred_by_daily_cap, 0);
  assert.deepEqual(parseNote(await readFile(path.join(vault, '10 노트', 'n2.md'), 'utf8')).data.synapse_links, ['[[10 노트/hub]]']);
  assert.deepEqual(parseNote(await readFile(path.join(vault, '10 노트', 'n3.md'), 'utf8')).data.synapse_links, ['[[10 노트/hub]]']);

  // Verify synapse_run_log has zero raw prose or private note paths in summary_json.
  const db = openSynapseDb(path.join(state, 'synapse.db'), { readOnly: true });
  try {
    const activity = getSynapseActivity({ db, days: 7, now: kstDay2 });
    assert.ok(activity.by_command.index >= 2);
    assert.equal(activity.by_command.link_dry_run, 1);
    assert.equal(activity.by_command.link_apply, 3);
    assert.equal(activity.vault_snapshot.notes_linked, 4);
    const dryRunLog = db.prepare(`SELECT notes_changed, summary_json FROM synapse_run_log WHERE command = 'link' AND mode = 'dry_run'`).get();
    assert.equal(dryRunLog.notes_changed, 0);
    assert.equal(JSON.parse(dryRunLog.summary_json).changed_notes, 4);
    const summaries = db.prepare('SELECT summary_json FROM synapse_run_log').all().map((r) => r.summary_json ?? '');
    for (const raw of summaries) {
      assert.ok(!raw.includes('n1.md'));
      assert.ok(!raw.includes('에이전트 툴 게이트'));
    }
  } finally {
    db.close();
  }
});

test('linkVault catches per-note disk race / classification_locked without halting remaining notes', async (t) => {
  const { vault, state, cfg, dbPath } = await createTempLinkerEnv(t);
  await writeFile(path.join(vault, '10 노트', 'hub.md'), '---\ntitle: Hub\n---\n# Hub\n공통 주제 본문입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'a.md'), '---\ntitle: A\nclassification_locked: true\n---\n# A\n잠금 처리된 파일입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'b.md'), '---\ntitle: B\n---\n# B\n정상 파일입니다.\n');

  const db = openSynapseDb(dbPath);
  try {
    insertTestNote(db, { notePath: '10 노트/hub.md', vec: basisVec([[0, 1]]) });
    insertTestNote(db, { notePath: '10 노트/a.md', classificationLocked: 0, vec: pairVec(0.80, 1) });
    insertTestNote(db, { notePath: '10 노트/b.md', classificationLocked: 0, vec: pairVec(0.80, 2) });
  } finally {
    db.close();
  }

  const res = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: true });
  assert.equal(res.errors.length, 1);
  assert.deepEqual(res.errors[0], { path: '10 노트/a.md', code: 'classification_locked' });
  assert.equal(res.applied_notes, 2); // hub.md + b.md succeeded!
  assert.equal(parseNote(await readFile(path.join(vault, '10 노트', 'a.md'), 'utf8')).data.synapse_links, undefined);
  assert.deepEqual(parseNote(await readFile(path.join(vault, '10 노트', 'b.md'), 'utf8')).data.synapse_links, ['[[10 노트/hub]]']);
});

async function createPendingClassificationEnv(t) {
  const { vault, state, cfg, dbPath } = await createTempLinkerEnv(t);
  const texts = {
    '10 노트/hub.md': '---\ntitle: Hub\n---\n# Hub\n공통 주제 본문입니다.\n',
    '00 수집함/pending.md': '---\ntitle: Pending\n---\n# Pending\n분류를 기다리는 파일입니다.\n',
  };
  const db = openSynapseDb(dbPath);
  try {
    for (const [index, [notePath, text]] of Object.entries(texts).entries()) {
      await writeFile(path.join(vault, notePath), text);
      insertTestNote(db, { notePath, vec: index === 0 ? basisVec([[0, 1]]) : pairVec(0.80, index) });
    }
  } finally {
    db.close();
  }
  const queue = () => queuePublicInput({
    config: cfg,
    stateRoot: state,
    relativePath: '00 수집함/pending.md',
    source: 'https://github.com/example/pending',
    text: texts['00 수집함/pending.md'],
  });
  const readPending = () => readFile(path.join(vault, '00 수집함/pending.md'), 'utf8');
  return { state, cfg, texts, queue, readPending };
}

test('linkVault leaves notes awaiting classification byte-identical but still links to them', async (t) => {
  const { state, cfg, texts, queue, readPending } = await createPendingClassificationEnv(t);
  assert.ok(await queue());

  const res = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: true });
  assert.equal(await readPending(), texts['00 수집함/pending.md']);
  assert.equal(res.skipped_reasons.pending_classification, 1);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.changes.map((c) => [c.path, c.added]), [['10 노트/hub.md', ['00 수집함/pending.md']]]);

  await rm(path.join(state, 'public-inputs'), { recursive: true });
  const afterQueue = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: true });
  assert.equal(afterQueue.skipped_reasons.pending_classification, undefined);
  assert.deepEqual(parseNote(await readPending()).data.synapse_links, ['[[10 노트/hub]]']);
});

test('linkVault refuses to write a note queued for classification after the run started', async (t) => {
  const { state, cfg, texts, queue, readPending } = await createPendingClassificationEnv(t);
  const res = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '00 수집함/pending.md',
    noJev: true,
    apply: true,
    applyTx: async ({ validate }) => {
      assert.ok(await queue());
      await validate();
    },
  });
  assert.equal(res.applied_notes, 0);
  assert.deepEqual(res.errors, [{ path: '00 수집함/pending.md', code: 'pending_classification' }]);
  assert.equal(await readPending(), texts['00 수집함/pending.md']);
});

test('CLI routes synapse link and synapse activity and rejects invalid flags', async (t) => {
  const calls = [];
  const out = [];
  const deps = {
    load: async () => defaultConfig({ home: '/Users/test' }),
    stateRoot: () => '/state',
    synapseLink: async (req) => {
      calls.push(['link', req]);
      return {
        mode: req.apply ? 'apply' : 'dry_run',
        scanned: 2,
        eligible: 2,
        skipped: 0,
        changed_notes: 1,
        applied_notes: req.apply ? 1 : 0,
        deferred_by_daily_cap: 0,
        links_added: 1,
        links_removed: 0,
        links_kept: 0,
        jev_stats: { api_calls: 0, cost_usd: 0 },
        changes: [{ status: req.apply ? 'applied' : 'planned', path: '10 노트/a.md', added: ['10 노트/b.md'], removed: [], kept: [] }],
        duration_ms: 4,
      };
    },
    synapseActivity: async (req) => {
      calls.push(['activity', req]);
      return {
        period_days: req.days,
        totals: { runs: 3, links_added: 5, jev_calls: 2, jev_cost_usd: 0.0012 },
        by_command: { index: 1, link_dry_run: 1, link_apply: 1 },
        vault_snapshot: { notes_total: 10, notes_linked: 4 },
      };
    },
  };

  assert.equal(await cli.runCli(['synapse', 'link', '--path', '10 노트/a.md', '--apply', '--daily-cap', '25', '--no-jev', '--refresh-jev', '--json'], {
    deps,
    write: (s) => out.push(s),
    writeError: () => {},
  }), 0);
  assert.equal(await cli.runCli(['synapse', 'link'], {
    deps,
    write: (s) => out.push(s),
    writeError: () => {},
  }), 0);
  assert.equal(await cli.runCli(['synapse', 'activity', '--days', '14', '--json'], {
    deps,
    write: (s) => out.push(s),
    writeError: () => {},
  }), 0);
  assert.equal(await cli.runCli(['synapse', 'activity'], {
    deps,
    write: (s) => out.push(s),
    writeError: () => {},
  }), 0);

  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], ['link', {
    config: defaultConfig({ home: '/Users/test' }),
    stateRoot: '/state',
    targetPath: '10 노트/a.md',
    apply: true,
    dailyCap: 25,
    noJev: true,
    refreshJev: true,
  }]);
  assert.equal(calls[1][1].apply, false);
  assert.equal(calls[1][1].targetPath, null);
  assert.equal(calls[2][1].days, 14);
  assert.equal(calls[3][1].days, 7);
  assert.equal(JSON.parse(out[0]).applied_notes, 1);
  assert.match(out[1], /synapse_link mode=dry_run/u);
  assert.match(out[2], /^planned\t10 노트\/a\.md/u);
  assert.equal(JSON.parse(out[3]).period_days, 14);
  assert.match(out[4], /synapse_activity period_days=7/u);

  for (const bad of [
    ['synapse', 'link', '--dry-run', '--apply'],
    ['synapse', 'link', '--daily-cap', '0'],
    ['synapse', 'link', '--daily-cap', '501'],
    ['synapse', 'link', '--daily-cap', '1.5'],
    ['synapse', 'link', '--daily-cap'],
    ['synapse', 'link', '--path'],
    ['synapse', 'link', '--path', 'a.md', '--path', 'b.md'],
    ['synapse', 'link', '--no-jev', '--no-jev'],
    ['synapse', 'link', 'extra-pos.md'],
    ['synapse', 'link', '--bogus'],
    ['synapse', 'activity', '--days', '0'],
    ['synapse', 'activity', '--days', '91'],
    ['synapse', 'activity', '--days', 'abc'],
    ['synapse', 'activity', '--days'],
    ['synapse', 'activity', '--json', '--json'],
    ['synapse', 'activity', 'pos'],
  ]) {
    assert.equal(await cli.runCli(bad, { deps, write: () => {}, writeError: () => {} }), 2, bad.join(' '));
  }

  // Real temp DB integration through runCli without mocking synapseLink/synapseActivity.
  const { vault, state } = await createTempLinkerEnv(t);
  await writeFile(path.join(vault, '10 노트', 'x.md'), '---\ntitle: X\n---\n# X\n테스트 본문 내용입니다.\n');
  const realCfg = defaultConfig({ home: state, stateRoot: state });
  realCfg.vault_path = vault;
  const realOut = [];
  const realErr = [];
  const realDeps = {
    load: async () => realCfg,
    stateRoot: () => state,
  };
  assert.equal(await cli.runCli(['synapse', 'activity'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 1);
  assert.equal(realErr[0], 'synapse_db_missing');

  assert.equal(await cli.runCli(['synapse', 'index', '--no-embed', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  assert.equal(await cli.runCli(['synapse', 'link', '--dry-run', '--no-jev', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  assert.equal(await cli.runCli(['synapse', 'activity', '--days', '7', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  const actJson = JSON.parse(realOut.at(-1));
  assert.equal(actJson.period_days, 7);
  assert.equal(actJson.by_command.index, 1);
  assert.equal(actJson.by_command.link_dry_run, 1);
});

test('linkVault retains incumbent outside candidate_pool and inside-lock validate catches concurrent file edits', async (t) => {
  const { vault, state, cfg, dbPath } = await createTempLinkerEnv(t);
  cfg.synapse.links.candidate_pool = 1;
  cfg.synapse.links.max_per_note = 2;

  await writeFile(path.join(vault, '10 노트', 'src.md'), '---\ntitle: Src\n---\n# Src\n원본 본문입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'incumbent.md'), '---\ntitle: Inc\n---\n# Inc\n기존 링크 대상입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'top.md'), '---\ntitle: Top\n---\n# Top\n상위 후보입니다.\n');

  const db = openSynapseDb(dbPath);
  try {
    const srcId = insertTestNote(db, { notePath: '10 노트/src.md', vec: basisVec([[0, 1]]) });
    const incId = insertTestNote(db, { notePath: '10 노트/incumbent.md', vec: pairVec(0.70, 1) });
    insertTestNote(db, { notePath: '10 노트/top.md', vec: pairVec(0.85, 2) });
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'synapse_link', 0.70, 'synapse_links', '2026-12-16T00:00:00Z')`)
      .run(srcId, incId);
  } finally {
    db.close();
  }

  // With candidate_pool=1, top.md fills the pool of 1, yet incumbent.md is STILL evaluated and kept!
  // In full-vault mode, incumbent.md and top.md also link back to src.md (3 changed notes total).
  const dryRes = await linkVault({ config: cfg, stateRoot: state, noJev: true, apply: false });
  assert.equal(dryRes.changed_notes, 3);
  const srcChange = dryRes.changes.find((c) => c.path === '10 노트/src.md');
  assert.deepEqual(srcChange.kept, ['10 노트/incumbent.md']);
  assert.deepEqual(srcChange.added, ['10 노트/top.md']);

  // Simulate concurrent disk modification before inside-lock validate runs.
  const applyRes = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    noJev: true,
    apply: true,
    applyTx: async ({ vaultRoot, validate }) => {
      await writeFile(path.join(vaultRoot, '10 노트', 'src.md'), '---\ntitle: Src\n---\n# Src\n동시 수정됨.\n');
      await validate();
    },
  });
  assert.equal(applyRes.applied_notes, 0);
  assert.deepEqual(applyRes.errors, [{ path: '10 노트/src.md', code: 'stale_transaction' }]);
});

test('linkVault ranks candidate_pool with hybrid entity/legacy/term signals and protects public incumbents via hysteresis', async (t) => {
  const { state, cfg, dbPath } = await createTempLinkerEnv(t);
  cfg.synapse.links.candidate_pool = 1;
  cfg.synapse.links.max_per_note = 1;

  const db = openSynapseDb(dbPath);
  let ids;
  try {
    const srcId = insertTestNote(db, { notePath: '10 노트/src.md', vec: basisVec([[0, 1]]) });
    // Note c1 has lower cos (0.69) than c2 (0.71), yet shares entity + legacy_related + term (+0.04+0.04+boost > 0.71).
    const c1Id = insertTestNote(db, { notePath: '10 노트/c1-hybrid.md', vec: pairVec(0.69, 1) });
    const c2Id = insertTestNote(db, { notePath: '10 노트/c2-cos-only.md', vec: pairVec(0.71, 2) });
    // Incumbent incId has cos=0.61; with Jev prob=0.30, combined = 0.61 + 0.045 = 0.655 (>= 0.67 - 0.03 = 0.64),
    // effectiveScore = 0.685. c1 has cos=0.69; with Jev prob=0.05, combined = 0.6975 (> 0.685) -> challenger wins!
    // Wait: test incumbent surviving when challenger combined <= incumbent effective:
    // Give c1 Jev prob=0.02 (< public_jev_min 0.03) -> c1 fails Jev gate while inc survives via hysteresis!
    const incId = insertTestNote(db, { notePath: '10 노트/inc.md', vec: pairVec(0.61, 3) });

    const entId = db.prepare(`INSERT INTO entity(kind, value) VALUES ('github', 'org/shared') RETURNING id`).get().id;
    db.prepare('INSERT INTO note_entity(note_id, entity_id) VALUES (?, ?)').run(srcId, entId);
    db.prepare('INSERT INTO note_entity(note_id, entity_id) VALUES (?, ?)').run(c1Id, entId);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'legacy_related', 1.0, 'related_notes', '2026-12-16T00:00:00Z')`)
      .run(srcId, c1Id);
    const termId = db.prepare(`INSERT INTO term(canonical, display, df) VALUES ('dag', 'DAG', 2) RETURNING id`).get().id;
    db.prepare('INSERT INTO note_term(note_id, term_id) VALUES (?, ?)').run(srcId, termId);
    db.prepare('INSERT INTO note_term(note_id, term_id) VALUES (?, ?)').run(c1Id, termId);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'synapse_link', 0.67, 'synapse_links', '2026-12-16T00:00:00Z')`)
      .run(srcId, incId);

    ids = { srcId, c1Id, c2Id, incId };
  } finally {
    db.close();
  }

  const judgedPaths = [];
  const res = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    apply: false,
    judgeBatch: async ({ pairs }) => {
      const results = new Map();
      for (const { noteA, noteB } of pairs) {
        judgedPaths.push(noteB.path);
        const prob = noteB.id === ids.incId ? 0.30 : 0.02;
        results.set(`${noteA.id}:${noteB.id}`, {
          ok: true,
          skipped: false,
          fallback: false,
          policy: { allowed: true, tier: 'public' },
          prob,
          relation: 'complements',
          cached: false,
          input_tokens: 50,
          cost_usd: 0.0005,
          errorCode: null,
        });
      }
      return {
        results,
        stats: {
          total: pairs.length, evaluated: pairs.length, cached: 0, api_calls: pairs.length,
          fallbacks: 0, input_tokens: 100, cost_usd: 0.001,
          l1_allowed: 0, l1_blocked_disabled: 0, l1_blocked_opt_out: 0, l1_blocked_deny_path: 0, l1_blocked_secret: 0,
          errors_count: 0, error_codes: [],
        },
      };
    },
  });

  // candidate_pool=1 picked c1-hybrid.md over c2-cos-only.md because of hybrid boost, plus incumbent inc.md!
  assert.deepEqual(judgedPaths.sort(), ['10 노트/c1-hybrid.md', '10 노트/inc.md']);
  // inc.md survived via +0.03 hysteresis while c1-hybrid failed Jev min (0.02 < 0.03) -> unchanged!
  assert.equal(res.changed_notes, 0);
});

test('linkVault --apply persists Jev relation labels and local_cosine fallback in edge.reason and logs 0 notes_changed on dry-run', async (t) => {
  const { vault, state, cfg, dbPath } = await createTempLinkerEnv(t);
  await writeFile(path.join(vault, '10 노트', 'src.md'), '---\ntitle: Src\n---\n# Src\n원본 본문입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'impl.md'), '---\ntitle: Impl\n---\n# Impl\n구현 본문입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'comp.md'), '---\ntitle: Comp\n---\n# Comp\n보완 본문입니다.\n');
  await writeFile(path.join(vault, '10 노트', 'local.md'), '---\ntitle: Local\nlocal_only: true\n---\n# Local\n로컬 본문입니다.\n');

  const db = openSynapseDb(dbPath);
  let ids;
  try {
    const srcId = insertTestNote(db, { notePath: '10 노트/src.md', vec: basisVec([[0, 1]]) });
    const implId = insertTestNote(db, { notePath: '10 노트/impl.md', vec: pairVec(0.62, 1) });
    const compId = insertTestNote(db, { notePath: '10 노트/comp.md', vec: pairVec(0.61, 2) });
    const localId = insertTestNote(db, { notePath: '10 노트/local.md', localOnly: 1, vec: pairVec(0.72, 3) });
    ids = { srcId, implId, compId, localId };
  } finally {
    db.close();
  }

  const judgeBatch = async ({ pairs }) => {
    const results = new Map();
    for (const { noteA, noteB } of pairs) {
      const key = `${noteA.id}:${noteB.id}`;
      if (noteB.id === ids.implId) {
        results.set(key, {
          ok: true, skipped: false, fallback: false,
          policy: { allowed: true, tier: 'public' },
          prob: 0.80, relation: 'implements', cached: false,
          input_tokens: 40, cost_usd: 0.0004, errorCode: null,
        });
      } else if (noteB.id === ids.compId) {
        results.set(key, {
          ok: true, skipped: false, fallback: false,
          policy: { allowed: true, tier: 'public' },
          prob: 0.70, relation: 'complements', cached: false,
          input_tokens: 40, cost_usd: 0.0004, errorCode: null,
        });
      } else {
        results.set(key, {
          ok: false, skipped: true, fallback: false,
          policy: { allowed: false, tier: 'L0', reason: 'local_only_disabled' },
          prob: null, relation: null, cached: false,
          input_tokens: 0, cost_usd: 0, errorCode: 'local_only_disabled',
        });
      }
    }
    return {
      results,
      stats: {
        total: pairs.length, evaluated: 2, cached: 0, api_calls: 2,
        fallbacks: 0, input_tokens: 80, cost_usd: 0.0008,
        l1_allowed: 0, l1_blocked_disabled: 1, l1_blocked_opt_out: 0, l1_blocked_deny_path: 0, l1_blocked_secret: 0,
        errors_count: 0, error_codes: [],
      },
    };
  };

  const dryRes = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    apply: false,
    judgeBatch,
  });
  assert.equal(dryRes.changed_notes, 1);

  const applyRes = await linkVault({
    config: cfg,
    stateRoot: state,
    targetPath: '10 노트/src.md',
    apply: true,
    judgeBatch,
  });
  assert.equal(applyRes.applied_notes, 1);
  assert.deepEqual(applyRes.errors, []);

  const roDb = openSynapseDb(dbPath, { readOnly: true });
  try {
    const edges = roDb.prepare(`
      SELECT dst_id, reason
      FROM edge
      WHERE src_id = ? AND kind = 'synapse_link'
    `).all(ids.srcId);
    const reasonByDst = new Map(edges.map((row) => [row.dst_id, row.reason]));
    assert.equal(reasonByDst.get(ids.implId), 'implements');
    assert.equal(reasonByDst.get(ids.compId), 'complements');
    assert.equal(reasonByDst.get(ids.localId), 'local_cosine');
    assert.ok(!edges.some((row) => row.reason === 'jev'));

    const dryRow = roDb.prepare(`
      SELECT notes_changed, summary_json
      FROM synapse_run_log
      WHERE command = 'link' AND mode = 'dry_run'
      ORDER BY id DESC
      LIMIT 1
    `).get();
    assert.equal(dryRow.notes_changed, 0);
    assert.equal(JSON.parse(dryRow.summary_json).changed_notes, 1);

    const applyRow = roDb.prepare(`
      SELECT notes_changed, summary_json
      FROM synapse_run_log
      WHERE command = 'link' AND mode = 'apply'
      ORDER BY id DESC
      LIMIT 1
    `).get();
    assert.equal(applyRow.notes_changed, 1);
    assert.equal(JSON.parse(applyRow.summary_json).changed_notes, 1);
  } finally {
    roDb.close();
  }
});
