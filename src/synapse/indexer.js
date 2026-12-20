import { statSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { resolveSafeVaultPath } from '../paths.js';
import { recordSynapseRun } from './activity.js';
import { createEmbedClient } from './embed-client.js';
import { parseVaultNote } from './parser.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8, int8ToBuffer, meanNoteVector } from './vectors.js';

const SCOPE_TO_PATH = {
  inbox: (config) => config?.paths?.inbox ?? '00 수집함',
  notes: (config) => config?.paths?.notes ?? '10 노트',
  lore: () => 'LORE',
  review: (config) => config?.paths?.review ?? '90 검토',
};

export async function resolveSynapseRoots(config) {
  const scopes = Array.isArray(config?.synapse?.scopes) && config.synapse.scopes.length
    ? config.synapse.scopes
    : ['inbox', 'notes', 'lore'];
  const resolved = [];
  for (const scope of scopes) {
    const mapper = SCOPE_TO_PATH[scope];
    if (!mapper) continue;
    const relativeRoot = mapper(config);
    const nfcRoot = String(relativeRoot).normalize('NFC').replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
    if (nfcRoot === '20 첨부' || nfcRoot.startsWith('20 첨부/')) continue;
    const absoluteRoot = await resolveSafeVaultPath(config.vault_path, relativeRoot);
    try {
      const info = await lstat(absoluteRoot);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      resolved.push({ scope, relativeRoot: relativeRoot.normalize('NFC'), absoluteRoot });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
  }
  return resolved;
}

async function walkMarkdownFiles(vaultRoot, dir, prefix, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const nfcName = entry.name.normalize('NFC');
    if (nfcName === '20 첨부') continue;
    const rel = prefix && prefix !== '.' ? `${prefix}/${entry.name}` : entry.name;
    const nfcRel = rel.normalize('NFC');
    if (nfcRel === '20 첨부' || nfcRel.startsWith('20 첨부/')) continue;
    const abs = path.join(dir, entry.name);
    const info = await lstat(abs);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await walkMarkdownFiles(vaultRoot, abs, nfcRel, out);
    } else if (info.isFile() && entry.name.endsWith('.md')) {
      out.push({ relativePath: nfcRel, absolutePath: abs });
    }
  }
}

function normalizeTargetKey(raw) {
  return String(raw ?? '')
    .split('|')[0]
    .split('#')[0]
    .trim()
    .replace(/\.md$/iu, '')
    .normalize('NFC');
}

function buildTargetResolver(rows) {
  const byPathNoExt = new Map();
  const byBase = new Map();
  const ambiguous = new Set();

  for (const row of rows) {
    const noExt = row.path.replace(/\.md$/iu, '').normalize('NFC');
    byPathNoExt.set(noExt, row.id);
    const base = path.posix.basename(noExt);
    if (byBase.has(base)) ambiguous.add(base);
    else byBase.set(base, row.id);
  }
  for (const base of ambiguous) byBase.delete(base);

  return (rawTarget) => {
    const key = normalizeTargetKey(rawTarget);
    if (!key) return null;
    if (byPathNoExt.has(key)) return byPathNoExt.get(key);
    const base = path.posix.basename(key);
    return byBase.get(base) ?? null;
  };
}

export async function indexVault({
  config,
  stateRoot,
  dbPath = null,
  full = false,
  noEmbed = false,
  embedder = null,
  onProgress = null,
  now = null,
} = {}) {
  const t0 = performance.now();
  const targetDbPath = dbPath ?? config?.synapse?.db_path ?? path.join(stateRoot, 'synapse.db');
  const db = openSynapseDb(targetDbPath);

  const embCfg = config?.synapse?.embedder ?? {};
  const dim = embCfg.dim ?? 768;
  const runtimeDir = embCfg.runtime_dir ?? path.join(stateRoot, 'synapse-runtime');
  const modelPath = embCfg.model_path ?? path.join(stateRoot, 'models', 'embeddinggemma-300M-Q8_0.gguf');

  let ownEmbedder = null;
  try {
    const roots = await resolveSynapseRoots(config);
    const files = [];
    for (const r of roots) {
      await walkMarkdownFiles(config.vault_path, r.absoluteRoot, r.relativeRoot, files);
    }

    const existingNotes = new Map(
      db.prepare('SELECT id, path, meta_hash, body_hash FROM note').all()
        .map((row) => [row.path, row]),
    );
    const scannedPaths = new Set(files.map((f) => f.relativePath));
    const removedIds = [];
    for (const [notePath, row] of existingNotes.entries()) {
      if (!scannedPaths.has(notePath)) removedIds.push(row.id);
    }

    const errors = [];
    const changed = [];
    const toEmbed = [];
    let skipped = 0;
    let chunksTotal = 0;

    const getChunkVecsStmt = db.prepare('SELECT content_hash, vec FROM chunk WHERE note_id = ? AND vec IS NOT NULL');

    for (const file of files) {
      let rawText;
      try {
        rawText = await readFile(file.absolutePath, 'utf8');
      } catch (error) {
        errors.push({ path: file.relativePath, code: error.code ?? 'read_failed' });
        continue;
      }

      const parsed = parseVaultNote(file.relativePath, rawText, {
        localOnlyRoots: config?.local_only_folders ?? [],
        maxChunkChars: embCfg.max_chunk_chars ?? 1200,
        minChunkChars: embCfg.min_chunk_chars ?? 80,
      });
      chunksTotal += parsed.chunks.length;

      const existing = existingNotes.get(parsed.path);
      if (!full && existing && existing.body_hash === parsed.bodyHash && existing.meta_hash === parsed.metaHash) {
        skipped += 1;
        continue;
      }

      const cachedVecs = new Map();
      if (!full && existing) {
        for (const row of getChunkVecsStmt.all(existing.id)) {
          if (row.vec) cachedVecs.set(row.content_hash, Uint8Array.from(row.vec));
        }
      }

      const noteIndex = changed.length;
      for (let chunkIndex = 0; chunkIndex < parsed.chunks.length; chunkIndex += 1) {
        const chunk = parsed.chunks[chunkIndex];
        const cached = cachedVecs.get(chunk.contentHash);
        if (cached) {
          chunk.vecBuf = Buffer.from(cached.buffer);
        } else if (!noEmbed) {
          toEmbed.push({ noteIndex, chunkIndex, title: parsed.title, text: chunk.text });
        }
      }
      changed.push(parsed);
    }

    if (toEmbed.length > 0 && !noEmbed) {
      const client = embedder ?? (ownEmbedder = createEmbedClient({
        runtimeDir,
        modelPath,
        idleTimeoutMs: embCfg.idle_timeout_ms ?? 60_000,
        maxTokens: embCfg.max_tokens ?? 500,
        gpu: embCfg.gpu ?? 'auto',
      }));
      const embeddedVecs = await client.embedDocuments(
        toEmbed.map((item) => ({ title: item.title, text: item.text })),
        { onBatch: onProgress },
      );
      for (let i = 0; i < toEmbed.length; i += 1) {
        const { noteIndex, chunkIndex } = toEmbed[i];
        changed[noteIndex].chunks[chunkIndex].vecBuf = int8ToBuffer(embeddedVecs[i]);
      }
    }

    const rawNow = typeof now === 'function' ? now() : now;
    const nowDate = rawNow != null ? (rawNow instanceof Date ? rawNow : new Date(rawNow)) : new Date();
    const nowIso = Number.isFinite(nowDate.getTime()) ? nowDate.toISOString() : new Date().toISOString();
    const deleteNoteStmt = db.prepare('DELETE FROM note WHERE id = ?');
    const upsertNoteStmt = db.prepare(`
      INSERT INTO note(
        path, meta_hash, body_hash, title, kind, primary_topic, summary,
        local_only, synapse_external, classification_locked, paper_id, code_url,
        github_stars, note_vec, indexed_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET
        meta_hash = excluded.meta_hash,
        body_hash = excluded.body_hash,
        title = excluded.title,
        kind = excluded.kind,
        primary_topic = excluded.primary_topic,
        summary = excluded.summary,
        local_only = excluded.local_only,
        synapse_external = excluded.synapse_external,
        classification_locked = excluded.classification_locked,
        paper_id = excluded.paper_id,
        code_url = excluded.code_url,
        github_stars = excluded.github_stars,
        note_vec = excluded.note_vec,
        indexed_at = excluded.indexed_at
      RETURNING id
    `);
    const deleteChunksStmt = db.prepare('DELETE FROM chunk WHERE note_id = ?');
    const insertChunkStmt = db.prepare(`
      INSERT INTO chunk(note_id, ord, section, role, content_hash, text, tokens_ko_en, vec)
      VALUES (?,?,?,?,?,?,?,?)
    `);
    const deleteNoteTermsStmt = db.prepare('DELETE FROM note_term WHERE note_id = ?');
    const upsertTermStmt = db.prepare(`
      INSERT INTO term(canonical, display, df) VALUES (?,?,0)
      ON CONFLICT(canonical) DO UPDATE SET display = excluded.display
      RETURNING id
    `);
    const insertNoteTermStmt = db.prepare('INSERT OR IGNORE INTO note_term(note_id, term_id) VALUES (?,?)');
    const deleteNoteEntitiesStmt = db.prepare('DELETE FROM note_entity WHERE note_id = ?');
    const upsertEntityStmt = db.prepare(`
      INSERT INTO entity(kind, value) VALUES (?,?)
      ON CONFLICT(kind, value) DO UPDATE SET value = excluded.value
      RETURNING id
    `);
    const insertNoteEntityStmt = db.prepare('INSERT OR IGNORE INTO note_entity(note_id, entity_id) VALUES (?,?)');
    const deleteOutgoingEdgesStmt = db.prepare(`
      DELETE FROM edge WHERE src_id = ? AND kind IN ('wikilink', 'legacy_related', 'synapse_link', 'paper_code')
    `);
    const insertEdgeStmt = db.prepare(`
      INSERT OR IGNORE INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
      VALUES (?,?,?,?,?,?)
    `);

    const changedIds = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of removedIds) {
        deleteNoteStmt.run(id);
      }

      for (const note of changed) {
        const chunkInt8s = note.chunks.map((c) => bufferToInt8(c.vecBuf));
        const noteVec = meanNoteVector(chunkInt8s, dim);
        const noteVecBuf = int8ToBuffer(noteVec);
        const { id: noteId } = upsertNoteStmt.get(
          note.path,
          note.metaHash,
          note.bodyHash,
          note.title,
          note.kind,
          note.primaryTopic,
          note.summary,
          note.localOnly ? 1 : 0,
          note.synapseExternal,
          note.classificationLocked ? 1 : 0,
          note.paperId,
          note.codeUrl,
          note.githubStars,
          noteVecBuf,
          nowIso,
        );
        note.id = noteId;
        changedIds.push(noteId);

        deleteChunksStmt.run(noteId);
        for (const chunk of note.chunks) {
          insertChunkStmt.run(
            noteId,
            chunk.ord,
            chunk.section,
            chunk.role,
            chunk.contentHash,
            chunk.text,
            chunk.tokensKoEn,
            chunk.vecBuf ?? null,
          );
        }

        deleteNoteTermsStmt.run(noteId);
        for (const t of note.terms) {
          const { id: termId } = upsertTermStmt.get(t.canonical, t.display);
          insertNoteTermStmt.run(noteId, termId);
        }

        deleteNoteEntitiesStmt.run(noteId);
        for (const ent of note.entities) {
          const { id: entityId } = upsertEntityStmt.get(ent.kind, ent.value);
          insertNoteEntityStmt.run(noteId, entityId);
        }
      }

      if (changed.length > 0 || removedIds.length > 0) {
        db.exec(`
          UPDATE term SET df = (SELECT COUNT(*) FROM note_term WHERE term_id = term.id);
          DELETE FROM term WHERE df = 0;
        `);

        const allNoteRows = db.prepare('SELECT id, path FROM note').all();
        const resolveTarget = buildTargetResolver(allNoteRows);
        for (const note of changed) {
          deleteOutgoingEdgesStmt.run(note.id);
          for (const target of note.bodyLinks) {
            const dstId = resolveTarget(target);
            if (dstId && dstId !== note.id) insertEdgeStmt.run(note.id, dstId, 'wikilink', 1.0, 'body', nowIso);
          }
          for (const target of note.legacyRelated) {
            const dstId = resolveTarget(target);
            if (dstId && dstId !== note.id) insertEdgeStmt.run(note.id, dstId, 'legacy_related', 1.0, 'related_notes', nowIso);
          }
          for (const target of note.synapseLinks) {
            const dstId = resolveTarget(target);
            if (dstId && dstId !== note.id) insertEdgeStmt.run(note.id, dstId, 'synapse_link', 1.0, 'synapse_links', nowIso);
          }
        }

        // Rebuild paper_code edges via shared github entities across paper <-> repo pairs.
        db.exec(`DELETE FROM edge WHERE kind = 'paper_code';`);
        db.prepare(`
          INSERT OR IGNORE INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
          SELECT n1.id, n2.id, 'paper_code', 1.0, e.value, ?
          FROM note_entity ne1
          JOIN note_entity ne2 ON ne1.entity_id = ne2.entity_id AND ne1.note_id != ne2.note_id
          JOIN entity e ON e.id = ne1.entity_id AND e.kind = 'github'
          JOIN note n1 ON n1.id = ne1.note_id AND n1.kind = 'paper'
          JOIN note n2 ON n2.id = ne2.note_id AND n2.kind = 'repo'
        `).run(nowIso);
      }

      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }

    if (changed.length > 0 || removedIds.length > 0) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }

    const dbBytes = targetDbPath === ':memory:' ? 0 : statSync(targetDbPath).size;
    const durationMs = Math.round(performance.now() - t0);
    recordSynapseRun(db, {
      ts: nowIso,
      command: 'index',
      mode: full ? 'full' : 'incremental',
      ok: errors.length === 0 ? 1 : 0,
      duration_ms: durationMs,
      notes_scanned: files.length,
      notes_changed: changed.length,
      notes_skipped: skipped,
      chunks_embedded: toEmbed.length,
      errors_count: errors.length,
      summary_json: {
        embed_mode: noEmbed ? 'none' : 'local_metal',
        removed: removedIds.length,
        chunks_total: chunksTotal,
        db_bytes: dbBytes,
        error_codes: [...new Set(errors.map((e) => e.code))],
      },
    });
    return {
      db_path: targetDbPath,
      scanned: files.length,
      indexed: changed.length,
      skipped,
      removed: removedIds.length,
      errors,
      chunks_total: chunksTotal,
      chunks_embedded: toEmbed.length,
      embed_mode: noEmbed ? 'none' : 'local_metal',
      duration_ms: durationMs,
      db_bytes: dbBytes,
    };
  } finally {
    if (ownEmbedder) await ownEmbedder.close();
    db.close();
  }
}
