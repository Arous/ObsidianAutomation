import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defaultConfig } from '../src/config.js';
import {
  getDailyAppliedNoteCount,
  getSynapseActivity,
  recordSynapseRun,
} from '../src/synapse/activity.js';
import {
  buildJevPairInput,
  computeJevCacheKey,
  computePairAuditHash,
  DEFAULT_JEV_CONCURRENCY,
  DEFAULT_JEV_TIMEOUT_MS,
  JEV_FALLBACK_COST_PER_M_INPUT_USD,
  JEV_PROMPT_VERSION,
  JEV_RELATIONS,
  JEV_V2_PREDICATE,
  judgePairsBatch,
  judgePairWithJev,
} from '../src/synapse/jev.js';
import { openSynapseDb, SYNAPSE_SCHEMA_VERSION } from '../src/synapse/schema.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const V1_SCHEMA_SQL = `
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
CREATE TABLE IF NOT EXISTS edge (
  src_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  dst_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  reason TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (src_id, dst_id, kind)
);
CREATE TABLE IF NOT EXISTS external_audit (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  pair_hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL,
  fields TEXT NOT NULL,
  bytes INTEGER NOT NULL
);
`;

function insertSampleNotes(db) {
  const stmt = db.prepare(`
    INSERT INTO note(path, meta_hash, body_hash, title, kind, primary_topic, summary, local_only, synapse_external, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `);
  const a = stmt.get(
    '10 노트/a.md',
    'ma',
    'ba1',
    'Note Alpha',
    'paper',
    '에이전트 실행·관리',
    'Alpha solves prompt firewall leakage using PreToolUse hooks.',
    0,
    null,
    '2026-12-16T00:00:00.000Z',
  );
  const b = stmt.get(
    '10 노트/b.md',
    'mb',
    'bb1',
    'Note Beta',
    'repo',
    '에이전트 실행·관리',
    'Beta implements a deterministic PreToolUse policy gate.',
    0,
    null,
    '2026-12-16T00:00:00.000Z',
  );
  const loSafe = stmt.get(
    '10 노트/local-safe.md',
    'mlo',
    'blo1',
    'Local Design',
    'other',
    '개발 워크플로',
    'Uses deterministic PreToolUse hooks for local gate checks.',
    1,
    null,
    '2026-12-16T00:00:00.000Z',
  );
  const loOptOut = stmt.get(
    '10 노트/local-optout.md',
    'mopt',
    'bopt1',
    'Opt Out Note',
    'other',
    '개발 워크플로',
    'Safe summary text but opted out via frontmatter.',
    1,
    'never',
    '2026-12-16T00:00:00.000Z',
  );
  const lore = stmt.get(
    'LORE/diary.md',
    'mlore',
    'blore1',
    'LORE Private',
    'other',
    null,
    'Private reflections.',
    1,
    null,
    '2026-12-16T00:00:00.000Z',
  );
  const secret = stmt.get(
    '10 노트/secret.md',
    'msec',
    'bsec1',
    'Leaky Note',
    'other',
    null,
    'Contains token sk-abcdefghijklmnop1234 in summary.',
    1,
    null,
    '2026-12-16T00:00:00.000Z',
  );

  return {
    a: { id: a.id, path: '10 노트/a.md', body_hash: 'ba1', title: 'Note Alpha', summary: 'Alpha solves prompt firewall leakage using PreToolUse hooks.', local_only: 0, synapse_external: null },
    b: { id: b.id, path: '10 노트/b.md', body_hash: 'bb1', title: 'Note Beta', summary: 'Beta implements a deterministic PreToolUse policy gate.', local_only: 0, synapse_external: null },
    loSafe: { id: loSafe.id, path: '10 노트/local-safe.md', body_hash: 'blo1', title: 'Local Design', summary: 'Uses deterministic PreToolUse hooks for local gate checks.', local_only: 1, synapse_external: null },
    loOptOut: { id: loOptOut.id, path: '10 노트/local-optout.md', body_hash: 'bopt1', title: 'Opt Out Note', summary: 'Safe summary text but opted out via frontmatter.', local_only: 1, synapse_external: 'never' },
    lore: { id: lore.id, path: 'LORE/diary.md', body_hash: 'blore1', title: 'LORE Private', summary: 'Private reflections.', local_only: 1, synapse_external: null },
    secret: { id: secret.id, path: '10 노트/secret.md', body_hash: 'bsec1', title: 'Leaky Note', summary: 'Contains token sk-abcdefghijklmnop1234 in summary.', local_only: 1, synapse_external: null },
  };
}

test('schema bumps to v4, migrates v1 DB idempotently, and keeps readOnly v1 DB untouched', async (t) => {
  assert.equal(SYNAPSE_SCHEMA_VERSION, 4);
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-schema-v2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');

  // Create a v1 database explicitly without synapse_run_log or v2 indexes.
  {
    const v1 = new DatabaseSync(dbPath);
    v1.exec(V1_SCHEMA_SQL);
    v1.prepare(`INSERT INTO schema_meta(key, value) VALUES ('version', '1')`).run();
    const notes = insertSampleNotes(v1);
    v1.prepare(`
      INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
      VALUES (?, ?, 'synapse_link', 0.85, 'test', '2026-12-16T01:00:00.000Z')
    `).run(notes.a.id, notes.b.id);
    v1.prepare(`
      INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
      VALUES ('2026-12-16T02:00:00.000Z', 'abc123', 'opengateway', 'public', 'title,summary', 128)
    `).run();
    v1.close();
  }

  // Opening readOnly on v1 must NOT mutate schema or add tables.
  {
    const ro = openSynapseDb(dbPath, { readOnly: true });
    try {
      const ver = ro.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value;
      assert.equal(ver, '1');
      const hasRunLog = ro.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'synapse_run_log'`).get();
      assert.equal(hasRunLog, undefined);

      assert.equal(getDailyAppliedNoteCount(ro, '2026-12-16'), 0);
      const act = getSynapseActivity({ db: ro, days: 7, now: new Date('2026-12-16T12:00:00.000Z') });
      assert.equal(act.schema_version, 1);
      assert.equal(act.totals.runs, 0);
      assert.equal(act.daily.length, 7);
      assert.equal(act.recent_runs.length, 0);
      assert.equal(act.audit_summary.total_records, 1);
      assert.equal(act.audit_summary.total_bytes, 128);
      assert.equal(act.vault_snapshot.notes_total, 6);
      assert.equal(act.vault_snapshot.notes_local_only, 4);
      assert.equal(act.vault_snapshot.notes_linked, 1);
      assert.equal(act.vault_snapshot.synapse_links_total, 1);
    } finally {
      ro.close();
    }
  }

  // Opening read-write migrates v1 -> v2 cleanly and idempotently while keeping existing data.
  {
    const rw1 = openSynapseDb(dbPath);
    try {
      const ver = rw1.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value;
      assert.equal(ver, '4');
      const tables = rw1.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'synapse_run_log'`).all();
      assert.equal(tables.length, 1);
      const indexes = rw1.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN ('idx_run_log_ts', 'idx_run_log_kst_date', 'idx_external_audit_ts')
        ORDER BY name
      `).all().map((r) => r.name);
      assert.deepEqual(indexes, ['idx_external_audit_ts', 'idx_run_log_kst_date', 'idx_run_log_ts']);
      assert.equal(rw1.prepare('SELECT COUNT(*) AS c FROM note').get().c, 6);
    } finally {
      rw1.close();
    }

    // Re-opening read-write is idempotent.
    const rw2 = openSynapseDb(dbPath);
    try {
      assert.equal(rw2.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '4');
    } finally {
      rw2.close();
    }
  }
});

test('activity records runs with KST boundary, sanitizes summary_json, counts daily applied notes, and aggregates window', () => {
  const db = openSynapseDb(':memory:');
  try {
    const notes = insertSampleNotes(db);

    // 2026-12-15T16:00:00Z is 2026-12-16 01:00 KST!
    const r1 = recordSynapseRun(db, {
      ts: '2026-12-15T16:00:00.000Z',
      command: 'link',
      mode: 'apply',
      ok: true,
      duration_ms: 420.9,
      notes_scanned: 10,
      notes_changed: 3,
      notes_skipped: -4,
      links_written: 6,
      links_added: 6,
      links_removed: 1,
      links_kept: 2,
      jev_calls: 4,
      jev_cache_hits: 2,
      jev_input_tokens: 800,
      jev_cost_usd: 0.00001008,
      l1_allowed: 1,
      l1_blocked_disabled: 2,
      summary_json: {
        daily_cap: 50,
        title: 'LEAK_TITLE_MUST_BE_STRIPPED',
        summary: 'LEAK_SUMMARY_MUST_BE_STRIPPED',
        path: 'LORE/secret.md',
        nested: {
          note_path: '/Users/alice/vault/private.md',
          safe_flag: true,
          leaked_token: 'sk-1234567890abcdef1234',
        },
        changes: [{ path: 'LORE/secret.md', title: 'Bad' }],
      },
    });
    assert.equal(r1.kst_date, '2026-12-16');

    // Dry-run and index runs on 2026-12-16 KST must NOT count toward getDailyAppliedNoteCount.
    recordSynapseRun(db, {
      ts: '2026-12-16T02:00:00.000Z',
      command: 'link',
      mode: 'dry_run',
      notes_scanned: 10,
      notes_changed: 5,
      links_added: 0,
      jev_calls: 1,
      jev_fallbacks: 1,
      errors_count: 1,
      ok: false,
    });
    recordSynapseRun(db, {
      ts: '2026-12-16T03:00:00.000Z',
      command: 'index',
      mode: 'local_metal',
      notes_scanned: 12,
      notes_changed: 4,
      notes_skipped: 8,
      chunks_embedded: 18,
    });
    // Second link apply on same KST day adds cumulatively.
    recordSynapseRun(db, {
      ts: '2026-12-16T14:59:59.000Z', // 23:59:59 KST on 2026-12-16
      command: 'link',
      mode: 'apply',
      notes_changed: 2,
      links_written: 3,
      links_added: 3,
      l1_blocked_opt_out: 1,
      l1_blocked_deny_path: 1,
      l1_blocked_secret: 1,
    });
    // Out-of-window old run (2026-12-01 KST)
    recordSynapseRun(db, {
      ts: '2026-12-01T05:00:00.000Z',
      command: 'link',
      mode: 'apply',
      notes_changed: 99,
      links_added: 99,
    });

    assert.equal(getDailyAppliedNoteCount(db, '2026-12-16'), 5);
    assert.equal(getDailyAppliedNoteCount(db, '2026-12-17'), 0);

    // Add audit rows inside and outside the 7-day KST window (2026-12-10..2026-12-16 KST).
    db.prepare(`
      INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
      VALUES (?, ?, ?, ?, 'title,summary', ?)
    `).run('2026-12-16T04:00:00.000Z', 'h1', 'opengateway', 'public', 200);
    db.prepare(`
      INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
      VALUES (?, ?, ?, ?, 'title,summary', ?)
    `).run('2026-12-10T00:00:00.000Z', 'h2', 'opengateway', 'L1', 150);
    db.prepare(`
      INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
      VALUES (?, ?, ?, ?, 'title,summary', ?)
    `).run('2026-12-09T14:59:59.000Z', 'old_hash', 'opengateway', 'public', 999); // 23:59:59 KST on 2026-12-09 (outside)

    // Add edges for vault_snapshot
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'synapse_link', 0.8, 'x', '2026-12-16T00:00:00Z')`)
      .run(notes.a.id, notes.b.id);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at) VALUES (?, ?, 'jev_judge', 0.9, '{}', '2026-12-16T00:00:00Z')`)
      .run(notes.a.id, notes.b.id);

    // Add 14 more runs to verify recent_runs caps at 15.
    for (let i = 0; i < 14; i += 1) {
      recordSynapseRun(db, {
        ts: `2026-12-16T05:${String(i).padStart(2, '0')}:00.000Z`,
        command: 'index',
        mode: 'none',
      });
    }

    const activity = getSynapseActivity({ db, days: 7, now: new Date('2026-12-16T12:00:00.000Z') });
    assert.equal(activity.schema_version, 4);
    assert.equal(activity.period_days, 7);
    assert.deepEqual(activity.kst_range, { from: '2026-12-10', to: '2026-12-16' });
    // Function form of `now` (e.g. () => Date) also resolves KST range accurately.
    const fnAct = getSynapseActivity({ db, days: 1, now: () => new Date('2026-12-16T15:05:00.000Z') });
    assert.deepEqual(fnAct.kst_range, { from: '2026-12-17', to: '2026-12-17' });
    assert.equal(activity.daily.length, 7);
    assert.equal(activity.recent_runs.length, 15);

    assert.equal(activity.totals.runs, 18);
    assert.equal(activity.totals.runs_ok, 17);
    assert.equal(activity.totals.runs_failed, 1);
    assert.equal(activity.totals.notes_skipped, 8); // negative -4 coerced to 0
    assert.equal(activity.totals.chunks_embedded, 18);
    assert.equal(activity.totals.links_written, 9);
    assert.equal(activity.totals.links_added, 9);
    assert.equal(activity.totals.jev_calls, 5);
    assert.equal(activity.totals.jev_cache_hits, 2);
    assert.equal(activity.totals.jev_fallbacks, 1);
    assert.equal(activity.totals.jev_input_tokens, 800);
    assert.equal(activity.totals.jev_cost_usd, 0.00001008);
    assert.equal(activity.totals.errors_count, 1);
    assert.equal(activity.totals.duration_ms, 420);

    assert.deepEqual(activity.by_command, {
      index: 15,
      link_dry_run: 1,
      link_apply: 2,
      ideas: 0,
      papers: 0,
    });

    assert.deepEqual(activity.l1_breakdown, {
      allowed: 1,
      blocked_disabled: 2,
      blocked_opt_out: 1,
      blocked_deny_path: 1,
      blocked_secret: 1,
    });

    const dec16 = activity.daily.find((d) => d.kst_date === '2026-12-16');
    assert.deepEqual(dec16, {
      kst_date: '2026-12-16',
      runs: 18,
      index_notes_changed: 4,
      link_apply_notes: 5,
      links_added: 9,
      jev_calls: 5,
      jev_cost_usd: 0.00001008,
      errors_count: 1,
    });

    assert.deepEqual(activity.audit_summary, {
      total_records: 2,
      total_bytes: 350,
      by_tier: { public: 1, L1: 1 },
      by_provider: { opengateway: 2 },
    });

    assert.deepEqual(activity.vault_snapshot, {
      notes_total: 6,
      notes_local_only: 4,
      notes_linked: 1,
      synapse_links_total: 1,
      jev_cached_pairs: 1,
      ideas_total: 0,
      ideas_new: 0,
      papers_candidate: 0,
      papers_triaged: 0,
    });

    const serialized = JSON.stringify(activity);
    assert.equal(serialized.includes('LEAK_TITLE_MUST_BE_STRIPPED'), false);
    assert.equal(serialized.includes('LEAK_SUMMARY_MUST_BE_STRIPPED'), false);
    assert.equal(serialized.includes('LORE/secret.md'), false);
    assert.equal(serialized.includes('/Users/alice'), false);
    assert.equal(serialized.includes('sk-1234567890abcdef1234'), false);

    // Validate days range enforcement
    for (const badDays of [0, -3, 91, 2.5, 'bad', null]) {
      assert.throws(() => getSynapseActivity({ db, days: badDays }), { code: 'invalid_days' });
    }
  } finally {
    db.close();
  }
});

test('jev helpers build bounded L1 inputs, deterministic cache keys, and pair audit hashes', () => {
  assert.equal(JEV_PROMPT_VERSION, 'v2');
  assert.equal(DEFAULT_JEV_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_JEV_CONCURRENCY, 4);
  assert.deepEqual(JEV_RELATIONS, ['implements', 'alternative', 'complements', 'extends', 'same_area_only', 'unrelated']);

  const longA = { path: '10 노트/a.md', body_hash: 'ha1', title: 'A', summary: 'x'.repeat(600) };
  const longB = { path: '10 노트/b.md', body_hash: 'hb1', title: 'B', summary: 'y'.repeat(600) };
  const built = buildJevPairInput(longA, longB, { maxSummaryChars: 50 });
  assert.equal(built.fields, 'title,summary');
  assert.equal(built.input, `노트 A: A\n${'x'.repeat(50)}\n\n노트 B: B\n${'y'.repeat(50)}`);
  assert.equal(built.bytes, Buffer.byteLength(built.input, 'utf8'));

  const k1 = computeJevCacheKey(longA, longB);
  const k2 = computeJevCacheKey({ ...longA, body_hash: 'ha2' }, longB);
  const k3 = computeJevCacheKey(longA, longB, 'v3');
  assert.equal(k1, sha256('ha1:hb1:v2'));
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);

  assert.equal(computePairAuditHash(longA, longB), sha256('10 노트/a.md\x0010 노트/b.md'));
});

test('judgePairWithJev enforces L0/L1 privacy gates and defense-in-depth secret check before HTTP', async () => {
  const db = openSynapseDb(':memory:');
  try {
    const notes = insertSampleNotes(db);
    const cfgL0 = defaultConfig({ home: '/Users/test' });
    const cfgL1 = defaultConfig({ home: '/Users/test' });
    cfgL1.synapse.external_judge.local_only_tier = 'L1';

    let fetchCount = 0;
    const fetchImpl = async () => {
      fetchCount += 1;
      throw new Error('must never call fetch when blocked by policy');
    };

    const cases = [
      { noteA: notes.a, noteB: notes.loSafe, config: cfgL0, reason: 'local_only_disabled', tier: 'L0' },
      { noteA: notes.a, noteB: notes.loOptOut, config: cfgL1, reason: 'note_opt_out', tier: 'L1' },
      { noteA: notes.a, noteB: notes.lore, config: cfgL1, reason: 'deny_path', tier: 'L1' },
      { noteA: notes.a, noteB: notes.secret, config: cfgL1, reason: 'secret_detected', tier: 'L1' },
    ];

    for (const c of cases) {
      const res = await judgePairWithJev({
        db,
        noteA: c.noteA,
        noteB: c.noteB,
        config: c.config,
        apiKey: 'og_test_key',
        fetchImpl,
      });
      assert.equal(res.ok, false);
      assert.equal(res.skipped, true);
      assert.equal(res.fallback, false);
      assert.equal(res.errorCode, c.reason);
      assert.equal(res.policy.tier, c.tier);
      assert.equal(res.input_tokens, 0);
      assert.equal(res.cost_usd, 0);
    }

    assert.equal(fetchCount, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM external_audit').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM edge').get().c, 0);
  } finally {
    db.close();
  }
});

test('judgePairWithJev calls OpenGateway /decisions, writes non-leaking audit, caches edge, and invalidates on body_hash or refresh', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-jev-call-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');
  const db = openSynapseDb(dbPath);

  try {
    const notes = insertSampleNotes(db);
    const cfg = defaultConfig({ home: dir });
    const requests = [];
    const fixedNow = new Date('2026-12-16T06:00:00.000Z');

    const fetchImpl = async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      // Verify no SQLite transaction lock is held across await fetchImpl(...)
      const probe = openSynapseDb(dbPath);
      try {
        probe.exec('BEGIN IMMEDIATE; ROLLBACK;');
      } finally {
        probe.close();
      }
      return new Response(
        JSON.stringify({
          model: 'sionic-ai/jev-omni',
          answers: [
            { name: 'worth_linking', probability: 0.88 },
            { name: 'relation', choice: 'implements' },
          ],
          usage: { input_tokens: 1000 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res1 = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_secret_token',
      baseUrl: 'http://127.0.0.1:8787/v1',
      fetchImpl,
      now: () => fixedNow,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.skipped, false);
    assert.equal(res1.fallback, false);
    assert.equal(res1.cached, false);
    assert.equal(res1.prob, 0.88);
    assert.equal(res1.relation, 'implements');
    assert.equal(res1.input_tokens, 1000);
    assert.ok(Math.abs(res1.cost_usd - (1000 / 1e6) * JEV_FALLBACK_COST_PER_M_INPUT_USD) < 1e-12);
    assert.equal(res1.errorCode, null);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:8787/v1/decisions');
    assert.equal(requests[0].init.redirect, 'error');
    assert.equal(requests[0].init.headers.authorization, 'Bearer og_secret_token');
    assert.equal(requests[0].body.questions[0].instructions, JEV_V2_PREDICATE);
    assert.equal(requests[0].body.questions[1].choices.length, JEV_RELATIONS.length);

    // Check external_audit contains only metadata & hashed pair, ZERO prose/titles/paths
    const auditRows = db.prepare('SELECT * FROM external_audit').all();
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].pair_hash, computePairAuditHash(notes.a, notes.b));
    assert.equal(auditRows[0].provider, 'opengateway');
    assert.equal(auditRows[0].tier, 'public');
    assert.equal(auditRows[0].fields, 'title,summary');
    assert.ok(auditRows[0].bytes > 0);
    const auditJson = JSON.stringify(auditRows);
    assert.equal(auditJson.includes('Note Alpha'), false);
    assert.equal(auditJson.includes('10 노트/a.md'), false);
    assert.equal(auditJson.includes('PreToolUse'), false);

    // Second call hits SQLite cache: 0 HTTP calls, 0 new audit rows
    const res2 = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_secret_token',
      baseUrl: 'http://127.0.0.1:8787/v1',
      fetchImpl,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.cached, true);
    assert.equal(res2.prob, 0.88);
    assert.equal(res2.relation, 'implements');
    assert.equal(res2.input_tokens, 0);
    assert.equal(res2.cost_usd, 0);
    assert.equal(requests.length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM external_audit').get().c, 1);

    // Changing body_hash invalidates cache
    const res3 = await judgePairWithJev({
      db,
      noteA: { ...notes.a, body_hash: 'ba_updated' },
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_secret_token',
      baseUrl: 'http://127.0.0.1:8787/v1',
      fetchImpl,
    });
    assert.equal(res3.cached, false);
    assert.equal(requests.length, 2);

    // refresh: true bypasses cache even with unchanged body_hash
    const res4 = await judgePairWithJev({
      db,
      noteA: { ...notes.a, body_hash: 'ba_updated' },
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_secret_token',
      baseUrl: 'http://127.0.0.1:8787/v1',
      refresh: true,
      fetchImpl,
    });
    assert.equal(res4.cached, false);
    assert.equal(requests.length, 3);
  } finally {
    db.close();
  }
});

test('judgePairWithJev handles endpoint safety, key errors, retries on transient errors, and non-retryable fallbacks', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-jev-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openSynapseDb(':memory:');

  try {
    const notes = insertSampleNotes(db);
    const cfg = defaultConfig({ home: dir });

    // Unsafe endpoint rejected without fetch
    let called = 0;
    const dummyFetch = async () => {
      called += 1;
      return new Response('{}', { status: 200 });
    };
    const unsafeRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_key',
      baseUrl: 'https://evil.example/v1',
      fetchImpl: dummyFetch,
    });
    assert.equal(unsafeRes.fallback, true);
    assert.equal(unsafeRes.errorCode, 'unsafe_endpoint');
    assert.equal(called, 0);

    // 127.0.0.1 rejected when using default globalThis.fetch
    const localhostDefaultRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_key',
      baseUrl: 'http://127.0.0.1:8787/v1',
    });
    assert.equal(localhostDefaultRes.fallback, true);
    assert.equal(localhostDefaultRes.errorCode, 'unsafe_endpoint');

    // Missing API key -> fallback unconfigured, 0 audit rows
    const noKeyRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      env: {},
      homeDir: dir,
      fetchImpl: dummyFetch,
    });
    assert.equal(noKeyRes.fallback, true);
    assert.equal(noKeyRes.errorCode, 'unconfigured');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM external_audit').get().c, 0);

    // Symlinked credentials file -> symlink_refused
    await mkdir(path.join(dir, '.credentials'), { recursive: true });
    await writeFile(path.join(dir, 'outside-secret'), 'og_secret');
    await symlink(path.join(dir, 'outside-secret'), path.join(dir, '.credentials', 'opengateway.ai.agent'));
    const symKeyRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      env: {},
      homeDir: dir,
      fetchImpl: dummyFetch,
    });
    assert.equal(symKeyRes.fallback, true);
    assert.equal(symKeyRes.errorCode, 'symlink_refused');

    // Retry on 503 then succeed with header cost + unknown relation falling back to 'unrelated'
    let attempts = 0;
    const retryFetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('busy', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          answers: [
            { name: 'worth_linking', probability: 0.42 },
            { name: 'relation', choice: 'nonexistent_relation' },
          ],
          usage: { input_tokens: 500 },
        }),
        { status: 200, headers: { 'x-opengateway-cost': '0.00012' } },
      );
    };
    const retryRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_key',
      maxRetries: 1,
      retryDelayMs: 1,
      fetchImpl: retryFetch,
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.prob, 0.42);
    assert.equal(retryRes.relation, 'unrelated');
    assert.equal(retryRes.cost_usd, 0.00012);
    assert.equal(attempts, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM external_audit').get().c, 2);

    // Non-transient 401 does not retry; timeout falls back cleanly
    let authAttempts = 0;
    const authFailFetch = async () => {
      authAttempts += 1;
      return new Response('unauthorized', { status: 401 });
    };
    const authRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_key',
      refresh: true,
      maxRetries: 2,
      retryDelayMs: 1,
      fetchImpl: authFailFetch,
    });
    assert.equal(authRes.fallback, true);
    assert.equal(authRes.errorCode, 'http_401');
    assert.equal(authAttempts, 1);

    // Timeout retries once then falls back with jev_timeout
    let timeoutAttempts = 0;
    const slowFetch = (_url, init) => new Promise((_, reject) => {
      timeoutAttempts += 1;
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    const toRes = await judgePairWithJev({
      db,
      noteA: notes.a,
      noteB: notes.b,
      config: cfg,
      apiKey: 'og_key',
      refresh: true,
      timeoutMs: 15,
      maxRetries: 1,
      retryDelayMs: 1,
      fetchImpl: slowFetch,
    });
    assert.equal(toRes.fallback, true);
    assert.equal(toRes.errorCode, 'jev_timeout');
    assert.equal(timeoutAttempts, 2);
  } finally {
    db.close();
  }
});

test('judgePairsBatch resolves model/key once, caps concurrency, aggregates stats, and preserves policy/cache/fallback counts', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-jev-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openSynapseDb(':memory:');

  try {
    const notes = insertSampleNotes(db);
    const cfg = defaultConfig({ home: dir });
    cfg.synapse.external_judge.local_only_tier = 'L1';
    cfg.synapse.external_judge.providers = ['opengateway:sionic-ai/jev-custom'];

    // Write credentials file and verify it is read by batch helper.
    await mkdir(path.join(dir, '.credentials'), { recursive: true });
    await writeFile(path.join(dir, '.credentials', 'opengateway.ai.agent'), 'OPENGATEWAY_API_KEY="og_file_key"\n');

    // Pre-cache pair (b -> a)
    db.prepare(`
      INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
      VALUES (?, ?, 'jev_judge', 0.77, ?, '2026-12-16T01:00:00.000Z')
    `).run(
      notes.b.id,
      notes.a.id,
      JSON.stringify({
        cache_key: computeJevCacheKey(notes.b, notes.a),
        relation: 'complements',
        prompt_version: 'v2',
      }),
    );

    // Extra public notes to test concurrency cap (concurrency=2 with 4 API pairs)
    const extraNotes = [];
    for (let i = 1; i <= 3; i += 1) {
      const row = db.prepare(`
        INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, local_only, indexed_at)
        VALUES (?, 'm', ?, ?, 'other', ?, 0, '2026-12-16T00:00:00Z')
        RETURNING id
      `).get(`10 노트/extra-${i}.md`, `be${i}`, `Extra ${i}`, `Summary ${i}`);
      extraNotes.push({ id: row.id, path: `10 노트/extra-${i}.md`, body_hash: `be${i}`, title: `Extra ${i}`, summary: `Summary ${i}`, local_only: 0 });
    }

    let inFlight = 0;
    let peakInFlight = 0;
    const seenModels = new Set();

    const fetchImpl = async (_url, init) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        const body = JSON.parse(init.body);
        seenModels.add(body.model);
        assert.equal(init.headers.authorization, 'Bearer og_file_key');
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (body.input.includes('Extra 3')) {
          return new Response('bad request', { status: 400 });
        }
        return new Response(
          JSON.stringify({
            answers: [
              { name: 'worth_linking', probability: 0.65 },
              { name: 'relation', choice: 'extends' },
            ],
            usage: { input_tokens: 200, cost: 0.00001 },
          }),
          { status: 200 },
        );
      } finally {
        inFlight -= 1;
      }
    };

    const pairs = [
      { noteA: notes.a, noteB: notes.b }, // fresh public ok
      { noteA: notes.b, noteB: notes.a }, // cached public ok
      { noteA: notes.a, noteB: notes.loSafe }, // fresh L1 allowed ok
      { noteA: notes.a, noteB: notes.loOptOut }, // L1 opt-out
      { noteA: notes.a, noteB: notes.lore }, // L1 deny_path
      { noteA: notes.a, noteB: notes.secret }, // L1 secret
      { noteA: notes.a, noteB: extraNotes[0] }, // fresh public ok
      { noteA: notes.a, noteB: extraNotes[1] }, // fresh public ok
      { noteA: notes.a, noteB: extraNotes[2] }, // fresh public -> HTTP 400 fallback
      { noteA: notes.a, noteB: notes.b }, // duplicate pair should be deduped
    ];

    const { results, stats } = await judgePairsBatch({
      db,
      pairs,
      config: cfg,
      concurrency: 2,
      retryDelayMs: 1,
      fetchImpl,
      env: {},
      homeDir: dir,
    });

    assert.equal(peakInFlight, 2);
    assert.deepEqual([...seenModels], ['sionic-ai/jev-custom']);
    assert.equal(results.size, 9);
    assert.equal(results.get(`${notes.b.id}:${notes.a.id}`).cached, true);
    assert.equal(results.get(`${notes.a.id}:${extraNotes[2].id}`).errorCode, 'http_400');

    assert.deepEqual(stats, {
      total: 9,
      evaluated: 5,
      cached: 1,
      api_calls: 5,
      fallbacks: 1,
      input_tokens: 800,
      cost_usd: 0.00004,
      l1_allowed: 1,
      l1_blocked_disabled: 0,
      l1_blocked_opt_out: 1,
      l1_blocked_deny_path: 1,
      l1_blocked_secret: 1,
      errors_count: 1,
      error_codes: ['http_400'],
    });
  } finally {
    db.close();
  }
});
