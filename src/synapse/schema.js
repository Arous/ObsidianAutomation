import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SYNAPSE_SCHEMA_VERSION = 3;

const SCHEMA_SQL = `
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

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  section,
  text,
  tokens_ko_en,
  content='chunk',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunk BEGIN
  INSERT INTO chunk_fts(rowid, section, text, tokens_ko_en)
  VALUES (new.id, new.section, new.text, new.tokens_ko_en);
END;

CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, section, text, tokens_ko_en)
  VALUES ('delete', old.id, old.section, old.text, old.tokens_ko_en);
END;

CREATE TRIGGER IF NOT EXISTS chunk_au AFTER UPDATE ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, section, text, tokens_ko_en)
  VALUES ('delete', old.id, old.section, old.text, old.tokens_ko_en);
  INSERT INTO chunk_fts(rowid, section, text, tokens_ko_en)
  VALUES (new.id, new.section, new.text, new.tokens_ko_en);
END;

CREATE TABLE IF NOT EXISTS term (
  id INTEGER PRIMARY KEY,
  canonical TEXT UNIQUE NOT NULL,
  display TEXT NOT NULL,
  df INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS note_term (
  note_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  term_id INTEGER NOT NULL REFERENCES term(id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, term_id)
);

CREATE TABLE IF NOT EXISTS entity (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  UNIQUE(kind, value)
);

CREATE TABLE IF NOT EXISTS note_entity (
  note_id INTEGER NOT NULL REFERENCES note(id) ON DELETE CASCADE,
  entity_id INTEGER NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, entity_id)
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

CREATE TABLE IF NOT EXISTS idea_card (
  idea_id INTEGER PRIMARY KEY REFERENCES idea(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  thesis TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  local_only INTEGER NOT NULL DEFAULT 0,
  synthesis_mode TEXT NOT NULL,
  updated_at TEXT NOT NULL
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

CREATE INDEX IF NOT EXISTS idx_chunk_note ON chunk(note_id);
CREATE INDEX IF NOT EXISTS idx_note_term_term ON note_term(term_id);
CREATE INDEX IF NOT EXISTS idx_note_entity_entity ON note_entity(entity_id);
CREATE INDEX IF NOT EXISTS idx_edge_dst ON edge(dst_id, kind);
CREATE INDEX IF NOT EXISTS idx_note_kind ON note(kind);
CREATE INDEX IF NOT EXISTS idx_run_log_ts ON synapse_run_log(ts);
CREATE INDEX IF NOT EXISTS idx_run_log_kst_date ON synapse_run_log(kst_date, command, mode);
CREATE INDEX IF NOT EXISTS idx_external_audit_ts ON external_audit(ts);
CREATE INDEX IF NOT EXISTS idx_idea_status ON idea(status, score DESC);
CREATE INDEX IF NOT EXISTS idx_paper_watch_status ON paper_watch(status, score DESC);
CREATE INDEX IF NOT EXISTS idx_paper_watch_axis ON paper_watch(axis, status);
`;

export function openSynapseDb(dbPath, { readOnly = false } = {}) {
  const isMemory = dbPath === ':memory:';
  if (readOnly) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }

  if (!isMemory) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  db.exec(SCHEMA_SQL);
  db.prepare(`
    INSERT INTO schema_meta(key, value) VALUES ('version', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(SYNAPSE_SCHEMA_VERSION));

  if (!isMemory) {
    try {
      chmodSync(dbPath, 0o600);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return db;
}
