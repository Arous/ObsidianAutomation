import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SYNAPSE_SCHEMA_VERSION = 1;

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

CREATE INDEX IF NOT EXISTS idx_chunk_note ON chunk(note_id);
CREATE INDEX IF NOT EXISTS idx_note_term_term ON note_term(term_id);
CREATE INDEX IF NOT EXISTS idx_note_entity_entity ON note_entity(entity_id);
CREATE INDEX IF NOT EXISTS idx_edge_dst ON edge(dst_id, kind);
CREATE INDEX IF NOT EXISTS idx_note_kind ON note(kind);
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
