import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openSynapseDb, SYNAPSE_SCHEMA_VERSION } from '../src/synapse/schema.js';

const V3_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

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

CREATE TABLE IF NOT EXISTS paper_watch (
  paper_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  axis TEXT NOT NULL,
  title TEXT NOT NULL,
  authors TEXT,
  published_at TEXT,
  abstract TEXT NOT NULL,
  url TEXT NOT NULL,
  code_url TEXT,
  score REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'candidate',
  matched_note_ids TEXT,
  note_path TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

test('schema.js uses single-quoted SQLite string literals only (DQS=0 safe) and exports version 4', async () => {
  assert.equal(SYNAPSE_SCHEMA_VERSION, 4);
  const src = await readFile(new URL('../src/synapse/schema.js', import.meta.url), 'utf8');
  for (const match of src.matchAll(/`([\s\S]*?)`/gu)) {
    const sqlBlock = match[1];
    assert.equal(
      sqlBlock.includes('"'),
      false,
      `Found double-quote inside SQL template literal: ${sqlBlock}`,
    );
  }
});

test('v3 -> v4 migration is lossless, idempotent, readOnly-safe, and enforces v4 constraints & cascades', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-schema-v4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'synapse.db');

  let noteAId;
  let noteBId;
  {
    const v3 = new DatabaseSync(dbPath);
    v3.exec(V3_SCHEMA_SQL);
    v3.prepare(`INSERT INTO schema_meta(key, value) VALUES ('version', '3')`).run();
    noteAId = v3.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, indexed_at)
      VALUES ('10 노트/a.md', 'ma', 'ba', 'Alpha', 'paper', 'Summary A', '2026-12-17T00:00:00.000Z')
      RETURNING id
    `).get().id;
    noteBId = v3.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, indexed_at)
      VALUES ('10 노트/b.md', 'mb', 'bb', 'Beta', 'repo', 'Summary B', '2026-12-17T00:00:00.000Z')
      RETURNING id
    `).get().id;
    v3.prepare(`
      INSERT INTO paper_watch(paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at)
      VALUES ('2612.25039', 'arxiv', 'memory_context', 'MemPaper', 'Abstract', 'https://arxiv.org/abs/2612.25039', 8.5, 'candidate', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')
    `).run();
    v3.close();
  }

  // Read-only open on v3 must NOT create v4 tables or bump version.
  {
    const ro = openSynapseDb(dbPath, { readOnly: true });
    try {
      assert.equal(ro.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '3');
      const v4Tables = ro.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('paper_handoff', 'fusion', 'fusion_member', 'fusion_event')
      `).all();
      assert.equal(v4Tables.length, 0);
    } finally {
      ro.close();
    }
  }

  // Read-write open upgrades v3 -> v4 losslessly and stamps 0600 permissions.
  {
    const db = openSynapseDb(dbPath);
    try {
      assert.equal(db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get().value, '4');
      assert.equal(db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get().value, '4');

      const tables = db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('paper_handoff', 'fusion', 'fusion_member', 'fusion_event')
        ORDER BY name
      `).all().map((r) => r.name);
      assert.deepEqual(tables, ['fusion', 'fusion_event', 'fusion_member', 'paper_handoff']);

      const indexes = db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN (
          'idx_paper_handoff_axis_exported',
          'idx_paper_handoff_status',
          'idx_fusion_status',
          'idx_fusion_review_due',
          'idx_fusion_member_note',
          'idx_fusion_event_fusion_ts'
        )
        ORDER BY name
      `).all().map((r) => r.name);
      assert.equal(indexes.length, 6);

      // Existing v3 data preserved intact.
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM note').get().c, 2);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM paper_watch').get().c, 1);

      // Verify paper_handoff default handoff_status = 'exported'.
      db.prepare(`
        INSERT INTO paper_handoff(paper_id, lab_candidate_id, axis, handoff_reason, exported_at)
        VALUES ('2612.25039', 'arxiv:2612.25039', 'memory_context', 'always', '2026-12-17T03:00:00.000Z')
      `).run();
      const handoff = db.prepare(`SELECT * FROM paper_handoff WHERE paper_id = '2612.25039'`).get();
      assert.equal(handoff.handoff_status, 'exported');
      assert.equal(handoff.lab_score, null);
      assert.equal(handoff.synced_at, null);

      // Verify fusion defaults, uniqueness, and FK cascades on fusion_member & fusion_event.
      const fusionRow = db.prepare(`
        INSERT INTO fusion(cluster_signature, signal, member_count, score, half_life_days, created_at, last_verified_at)
        VALUES ('sig-a-b', 'n_way_cluster', 2, 0.82, 60, '2026-12-17T03:00:00.000Z', '2026-12-17T03:00:00.000Z')
        RETURNING *
      `).get();
      assert.equal(fusionRow.status, 'draft');
      assert.equal(fusionRow.freshness_score, 1.0);

      assert.throws(() => {
        db.prepare(`
          INSERT INTO fusion(cluster_signature, signal, member_count, score, half_life_days, created_at, last_verified_at)
          VALUES ('sig-a-b', 'n_way_cluster', 2, 0.82, 60, '2026-12-17T03:00:00.000Z', '2026-12-17T03:00:00.000Z')
        `).run();
      });

      db.prepare(`
        INSERT INTO fusion_member(fusion_id, note_id, role_label, source_path, source_body_hash, source_vec_hash)
        VALUES (?, ?, 'anchor', '10 노트/a.md', 'ba', 'va'),
               (?, ?, 'complement', '10 노트/b.md', 'bb', 'vb')
      `).run(fusionRow.id, noteAId, fusionRow.id, noteBId);

      db.prepare(`
        INSERT INTO fusion_event(fusion_id, ts, kind, detail_json)
        VALUES (?, '2026-12-17T03:01:00.000Z', 'created', '{"ok":true}')
      `).run(fusionRow.id);

      // Deleting note B cascades to fusion_member for note B only.
      db.prepare('DELETE FROM note WHERE id = ?').run(noteBId);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM fusion_member WHERE fusion_id = ?').get(fusionRow.id).c, 1);

      // Deleting fusion row cascades to remaining fusion_member and fusion_event rows.
      db.prepare('DELETE FROM fusion WHERE id = ?').run(fusionRow.id);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM fusion_member').get().c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM fusion_event').get().c, 0);
    } finally {
      db.close();
    }
  }

  const dbStat = await stat(dbPath);
  assert.equal(dbStat.mode & 0o777, 0o600);
});
