import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { createEmbedClient } from './embed-client.js';
import { evaluateExternalPolicy } from './policy.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8, cosineInt8 } from './vectors.js';

function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

function escapeLikeLiteral(value) {
  return String(value).replace(/[\\%_]/gu, '\\$&');
}

export function resolveNoteRow(db, notePath) {
  const normalized = String(notePath ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '');
  if (!normalized) throw codedError('note_not_found', notePath);

  const exact = db.prepare('SELECT * FROM note WHERE path = ?').get(normalized)
    ?? (!normalized.endsWith('.md') ? db.prepare('SELECT * FROM note WHERE path = ?').get(`${normalized}.md`) : null);
  if (exact) return exact;

  const base = path.posix.basename(normalized);
  const baseMd = base.endsWith('.md') ? base : `${base}.md`;
  const matches = db
    .prepare(`SELECT * FROM note WHERE path = ? OR path LIKE ? ESCAPE '\\'`)
    .all(baseMd, `%/${escapeLikeLiteral(baseMd)}`);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw codedError('note_ambiguous', `${notePath} (${matches.length} matches)`);
  throw codedError('note_not_found', notePath);
}

export function findRelatedNotes({
  db,
  notePath,
  k = 8,
  explain = false,
  includeBodyLinked = false,
  config = null,
} = {}) {
  const src = resolveNoteRow(db, notePath);
  const srcVec = bufferToInt8(src.note_vec);
  const linkCfg = config?.synapse?.links ?? {};
  const dupCosine = linkCfg.dup_cosine ?? 0.97;
  const localCosMin = linkCfg.local_cos_min ?? 0.68;

  const bodyLinkedIds = new Set(
    db.prepare(`SELECT dst_id FROM edge WHERE src_id = ? AND kind = 'wikilink'`).all(src.id).map((r) => r.dst_id),
  );
  const legacyIds = new Set(
    db.prepare(`
      SELECT dst_id AS id FROM edge WHERE src_id = ? AND kind = 'legacy_related'
      UNION
      SELECT src_id AS id FROM edge WHERE dst_id = ? AND kind = 'legacy_related'
    `).all(src.id, src.id).map((r) => r.id),
  );

  const sharedEntitiesMap = new Map();
  for (const row of db.prepare(`
    SELECT ne2.note_id, e.kind, e.value
    FROM note_entity ne1
    JOIN note_entity ne2 ON ne1.entity_id = ne2.entity_id AND ne2.note_id != ne1.note_id
    JOIN entity e ON e.id = ne1.entity_id
    WHERE ne1.note_id = ?
  `).all(src.id)) {
    const list = sharedEntitiesMap.get(row.note_id) ?? [];
    list.push(`${row.kind}:${row.value}`);
    sharedEntitiesMap.set(row.note_id, list);
  }

  const sharedTermsMap = new Map();
  for (const row of db.prepare(`
    SELECT nt2.note_id, t.display, t.df
    FROM note_term nt1
    JOIN note_term nt2 ON nt1.term_id = nt2.term_id AND nt2.note_id != nt1.note_id
    JOIN term t ON t.id = nt1.term_id
    WHERE nt1.note_id = ?
  `).all(src.id)) {
    const list = sharedTermsMap.get(row.note_id) ?? [];
    list.push({ display: row.display, df: row.df });
    sharedTermsMap.set(row.note_id, list);
  }

  const allOthers = db.prepare(`
    SELECT id, path, title, kind, primary_topic, summary, local_only, synapse_external, note_vec
    FROM note WHERE id != ?
  `).all(src.id);

  const duplicates = [];
  const candidates = [];

  for (const dst of allOthers) {
    const dstVec = bufferToInt8(dst.note_vec);
    const cos = srcVec && dstVec ? cosineInt8(srcVec, dstVec) : null;
    const sharedEntities = sharedEntitiesMap.get(dst.id) ?? [];
    const sharedTerms = sharedTermsMap.get(dst.id) ?? [];
    const isLegacy = legacyIds.has(dst.id);
    const isBodyLinked = bodyLinkedIds.has(dst.id);

    let termAdamicAdar = 0;
    for (const term of sharedTerms) {
      termAdamicAdar += 1 / Math.log(1 + Math.max(1, term.df));
    }

    if (cos !== null && cos >= dupCosine) {
      duplicates.push({
        path: dst.path,
        title: dst.title,
        kind: dst.kind,
        cos: Number(cos.toFixed(4)),
      });
      continue;
    }
    if (!includeBodyLinked && isBodyLinked) continue;

    let score;
    if (cos !== null) {
      score = cos
        + (sharedEntities.length ? 0.04 : 0)
        + (isLegacy ? 0.04 : 0)
        + Math.min(0.02, termAdamicAdar * 0.005);
    } else {
      score = termAdamicAdar + sharedEntities.length * 1.5 + (isLegacy ? 1.0 : 0);
      if (score <= 0) continue;
    }

    const crossTopic = Boolean(src.primary_topic && dst.primary_topic && src.primary_topic !== dst.primary_topic);
    const paperLink = (src.kind === 'paper' && dst.kind !== 'paper')
      || (src.kind !== 'paper' && dst.kind === 'paper');
    const externalPolicy = evaluateExternalPolicy(src, dst, config);

    const item = {
      path: dst.path,
      title: dst.title,
      kind: dst.kind,
      primary_topic: dst.primary_topic ?? null,
      local_only: Boolean(dst.local_only),
      score: Number(score.toFixed(4)),
      cos: cos !== null ? Number(cos.toFixed(4)) : null,
      passes_local_threshold: cos !== null ? cos >= localCosMin : false,
      external_policy: externalPolicy,
    };

    if (explain) {
      item.reasons = {
        cos: item.cos,
        score: item.score,
        shared_terms: sharedTerms.map((t) => t.display),
        shared_entities: sharedEntities,
        is_legacy: isLegacy,
        cross_topic: crossTopic,
        paper_link: paperLink,
        external_policy: externalPolicy,
      };
    }
    candidates.push(item);
  }

  candidates.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
  duplicates.sort((a, b) => b.cos - a.cos);

  return {
    note: {
      id: src.id,
      path: src.path,
      title: src.title,
      kind: src.kind,
      primary_topic: src.primary_topic ?? null,
      local_only: Boolean(src.local_only),
    },
    mode: srcVec ? 'hybrid_vector' : 'lexical_graph',
    candidates: candidates.slice(0, k),
    duplicates,
  };
}

function buildTrigramQueries(query) {
  const tokens = String(query ?? '')
    .trim()
    .split(/\s+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  const ftsTokens = tokens
    .filter((t) => t.length >= 3)
    .map((t) => `"${t.replaceAll('"', '""')}"`);
  const shortTokens = tokens.filter((t) => t.length < 3);
  return { tokens, ftsTokens, shortTokens };
}

function likeEscape(token) {
  return `%${escapeLikeLiteral(token.toLowerCase())}%`;
}

function shortClause(shortTokens, mode = 'AND') {
  const clauses = [];
  const params = [];
  for (const token of shortTokens) {
    const pattern = likeEscape(token);
    clauses.push(`(LOWER(c.text) LIKE ? ESCAPE '\\' OR LOWER(c.tokens_ko_en) LIKE ? ESCAPE '\\' OR LOWER(n.title) LIKE ? ESCAPE '\\')`);
    params.push(pattern, pattern, pattern);
  }
  return { sql: `(${clauses.join(` ${mode} `)})`, params };
}

function buildSnippet(text, tokens, maxLength = 220) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLength) return clean;
  const lower = clean.toLowerCase();
  let hit = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1) { hit = idx; break; }
  }
  if (hit <= 40) return `${clean.slice(0, maxLength)}…`;
  const start = Math.max(0, hit - 40);
  const slice = clean.slice(start, start + maxLength);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLength < clean.length ? '…' : ''}`;
}

export async function searchSynapse({
  db,
  query,
  k = 10,
  noEmbed = false,
  embedder = null,
  config = null,
  stateRoot = null,
} = {}) {
  const cleanQuery = String(query ?? '').trim();
  if (!cleanQuery) throw codedError('invalid_query', 'query must not be empty');

  const { tokens, ftsTokens, shortTokens } = buildTrigramQueries(cleanQuery);
  const candidateCap = Math.max(k * 8, 50);
  const bm25Rows = [];
  const seenChunkIds = new Set();

  const pushRows = (rows) => {
    for (const row of rows) {
      if (seenChunkIds.has(row.chunk_id)) continue;
      seenChunkIds.add(row.chunk_id);
      bm25Rows.push(row);
      if (bm25Rows.length >= candidateCap) break;
    }
  };

  if (ftsTokens.length > 0) {
    const andExpr = ftsTokens.join(' AND ');
    const orExpr = ftsTokens.join(' OR ');

    if (shortTokens.length > 0) {
      const shortAll = shortClause(shortTokens, 'AND');
      pushRows(db.prepare(`
        SELECT chunk_fts.rowid AS chunk_id, bm25(chunk_fts) AS bm25
        FROM chunk_fts
        JOIN chunk c ON c.id = chunk_fts.rowid
        JOIN note n ON n.id = c.note_id
        WHERE chunk_fts MATCH ? AND ${shortAll.sql}
        ORDER BY bm25
        LIMIT ?
      `).all(andExpr, ...shortAll.params, candidateCap));

      if (bm25Rows.length < candidateCap) {
        const shortAny = shortClause(shortTokens, 'OR');
        pushRows(db.prepare(`
          SELECT chunk_fts.rowid AS chunk_id, bm25(chunk_fts) AS bm25
          FROM chunk_fts
          JOIN chunk c ON c.id = chunk_fts.rowid
          JOIN note n ON n.id = c.note_id
          WHERE chunk_fts MATCH ? AND ${shortAny.sql}
          ORDER BY bm25
          LIMIT ?
        `).all(orExpr, ...shortAny.params, candidateCap));
      }
    }

    if (bm25Rows.length < candidateCap) {
      const ftsStmt = db.prepare(`
        SELECT rowid AS chunk_id, bm25(chunk_fts) AS bm25
        FROM chunk_fts
        WHERE chunk_fts MATCH ?
        ORDER BY bm25
        LIMIT ?
      `);
      pushRows(ftsStmt.all(andExpr, candidateCap));
      if (bm25Rows.length < candidateCap && ftsTokens.length > 1) {
        pushRows(ftsStmt.all(orExpr, candidateCap));
      }
    }
  } else if (shortTokens.length > 0) {
    const shortAll = shortClause(shortTokens, 'AND');
    pushRows(db.prepare(`
      SELECT c.id AS chunk_id, 0 AS bm25
      FROM chunk c
      JOIN note n ON n.id = c.note_id
      WHERE ${shortAll.sql}
      LIMIT ?
    `).all(...shortAll.params, candidateCap));
    if (bm25Rows.length < candidateCap && shortTokens.length > 1) {
      const shortAny = shortClause(shortTokens, 'OR');
      pushRows(db.prepare(`
        SELECT c.id AS chunk_id, 0 AS bm25
        FROM chunk c
        JOIN note n ON n.id = c.note_id
        WHERE ${shortAny.sql}
        LIMIT ?
      `).all(...shortAny.params, candidateCap));
    }
  }

  const bm25RankByChunk = new Map();
  bm25Rows.forEach((row, index) => {
    bm25RankByChunk.set(row.chunk_id, index + 1);
  });

  const vecRankByChunk = new Map();
  const cosByChunk = new Map();
  let usedVector = false;

  if (!noEmbed) {
    const hasVecs = db.prepare('SELECT 1 FROM chunk WHERE vec IS NOT NULL LIMIT 1').get();
    if (hasVecs) {
      let ownEmbedder = null;
      let client = embedder;
      if (!client && stateRoot) {
        const embCfg = config?.synapse?.embedder ?? {};
        const runtimeDir = embCfg.runtime_dir ?? path.join(stateRoot, 'synapse-runtime');
        const modelPath = embCfg.model_path ?? path.join(stateRoot, 'models', 'embeddinggemma-300M-Q8_0.gguf');
        if (existsSync(path.join(runtimeDir, 'node_modules', 'node-llama-cpp')) && existsSync(modelPath)) {
          client = ownEmbedder = createEmbedClient({
            runtimeDir,
            modelPath,
            idleTimeoutMs: embCfg.idle_timeout_ms ?? 60_000,
            maxTokens: embCfg.max_tokens ?? 500,
            gpu: embCfg.gpu ?? 'auto',
          });
        }
      }
      if (client) {
        try {
          const queryVec = await client.embedQuery(cleanQuery);
          usedVector = true;
          const scored = [];
          for (const row of db.prepare('SELECT id, vec FROM chunk WHERE vec IS NOT NULL').all()) {
            const cos = cosineInt8(queryVec, bufferToInt8(row.vec));
            scored.push([cos, row.id]);
          }
          scored.sort((a, b) => b[0] - a[0]);
          scored.slice(0, candidateCap).forEach(([cos, chunkId], idx) => {
            vecRankByChunk.set(chunkId, idx + 1);
            cosByChunk.set(chunkId, cos);
          });
        } finally {
          if (ownEmbedder) await ownEmbedder.close();
        }
      }
    }
  }

  const allChunkIds = new Set([...bm25RankByChunk.keys(), ...vecRankByChunk.keys()]);
  if (allChunkIds.size === 0) {
    return {
      query: cleanQuery,
      mode: usedVector ? 'hybrid_rrf' : 'fts5',
      results: [],
    };
  }

  const chunkQuery = db.prepare(`
    SELECT c.id, c.note_id, c.section, c.role, c.text,
           n.path, n.title, n.kind, n.primary_topic, n.local_only
    FROM chunk c
    JOIN note n ON n.id = c.note_id
    WHERE c.id = ?
  `);

  const bestByNote = new Map();
  for (const chunkId of allChunkIds) {
    const rBm25 = bm25RankByChunk.get(chunkId) ?? null;
    const rVec = vecRankByChunk.get(chunkId) ?? null;
    const rrf = (rBm25 ? 1 / (60 + rBm25) : 0) + (rVec ? 1 / (60 + rVec) : 0);
    const row = chunkQuery.get(chunkId);
    if (!row) continue;

    const existing = bestByNote.get(row.note_id);
    if (!existing || rrf > existing.score) {
      const cos = cosByChunk.get(chunkId);
      bestByNote.set(row.note_id, {
        path: row.path,
        title: row.title,
        kind: row.kind,
        primary_topic: row.primary_topic ?? null,
        local_only: Boolean(row.local_only),
        section: row.section,
        role: row.role,
        score: Number(rrf.toFixed(6)),
        bm25_rank: rBm25,
        vector_rank: rVec,
        cosine: cos != null ? Number(cos.toFixed(4)) : null,
        snippet: buildSnippet(row.text, tokens),
      });
    }
  }

  const results = [...bestByNote.values()]
    .sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path))
    .slice(0, k);

  return {
    query: cleanQuery,
    mode: usedVector ? 'hybrid_rrf' : 'fts5',
    results,
  };
}

export function synapseStatus({ dbPath, config, stateRoot }) {
  const embCfg = config?.synapse?.embedder ?? {};
  const extCfg = config?.synapse?.external_judge ?? {};
  const runtimeDir = embCfg.runtime_dir ?? path.join(stateRoot, 'synapse-runtime');
  const modelPath = embCfg.model_path ?? path.join(stateRoot, 'models', 'embeddinggemma-300M-Q8_0.gguf');
  const dbExists = existsSync(dbPath);
  const runtimePresent = existsSync(path.join(runtimeDir, 'node_modules', 'node-llama-cpp'));
  const modelPresent = existsSync(modelPath);

  const status = {
    db_path: dbPath,
    db_exists: dbExists,
    db_bytes: dbExists ? statSync(dbPath).size : 0,
    runtime_dir: runtimeDir,
    runtime_present: runtimePresent,
    model_path: modelPath,
    model_present: modelPresent,
    external_judge: {
      local_only_tier: extCfg.local_only_tier ?? 'L0',
      providers: extCfg.providers ?? [],
      deny_paths: extCfg.deny_paths ?? [],
      max_summary_chars: extCfg.max_summary_chars ?? 420,
    },
    counts: null,
  };

  if (!dbExists) return status;

  const db = openSynapseDb(dbPath, { readOnly: true });
  try {
    const schemaVersion = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get()?.value ?? null;
    const notesTotal = db.prepare('SELECT COUNT(*) AS c FROM note').get().c;
    const notesLocalOnly = db.prepare('SELECT COUNT(*) AS c FROM note WHERE local_only = 1').get().c;
    const notesWithVec = db.prepare('SELECT COUNT(*) AS c FROM note WHERE note_vec IS NOT NULL').get().c;
    const byKind = Object.fromEntries(
      db.prepare('SELECT kind, COUNT(*) AS c FROM note GROUP BY kind').all().map((r) => [r.kind, r.c]),
    );
    const chunksTotal = db.prepare('SELECT COUNT(*) AS c FROM chunk').get().c;
    const chunksWithVec = db.prepare('SELECT COUNT(*) AS c FROM chunk WHERE vec IS NOT NULL').get().c;
    const termsTotal = db.prepare('SELECT COUNT(*) AS c FROM term').get().c;
    const entitiesTotal = db.prepare('SELECT COUNT(*) AS c FROM entity').get().c;
    const edgesByKind = Object.fromEntries(
      db.prepare('SELECT kind, COUNT(*) AS c FROM edge GROUP BY kind').all().map((r) => [r.kind, r.c]),
    );
    status.counts = {
      schema_version: schemaVersion ? Number(schemaVersion) : null,
      notes_total: notesTotal,
      notes_local_only: notesLocalOnly,
      notes_with_vec: notesWithVec,
      notes_by_kind: byKind,
      chunks_total: chunksTotal,
      chunks_with_vec: chunksWithVec,
      terms_total: termsTotal,
      entities_total: entitiesTotal,
      edges_by_kind: edgesByKind,
    };
  } finally {
    db.close();
  }
  return status;
}
