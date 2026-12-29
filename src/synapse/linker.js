import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import { kstDateString } from '../jev-shadow.js';
import { updateFrontmatter, validateNote } from '../note.js';
import { readNoteFile } from '../note-update.js';
import { resolveSafeVaultPath } from '../paths.js';
import { listVaultPublicInputs } from '../public-input.js';
import { applyTransaction } from '../vault.js';
import { getDailyAppliedNoteCount, recordSynapseRun } from './activity.js';
import { judgePairsBatch } from './jev.js';
import { parseVaultNote } from './parser.js';
import { resolveNoteRow } from './query.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8 } from './vectors.js';

const DEFAULT_LINK_CONFIG = Object.freeze({
  candidate_pool: 12,
  max_per_note: 5,
  hub_cap: 25,
  daily_write_cap: 50,
  dup_cosine: 0.97,
  hysteresis: 0.03,
  public_score_min: 0.67,
  public_jev_min: 0.03,
  public_jev_weight: 0.15,
  local_cos_min: 0.68,
});

const FLOAT_EPS = 1e-9;
const MAX_RETURNED_CHANGES = 1000;

function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  if (detail) error.detail = detail;
  return error;
}

export function formatWikilinkTarget(relativePath) {
  return `[[${String(relativePath ?? '').replace(/\.md$/iu, '').normalize('NFC')}]]`;
}

export function isSkipLinkNote(note, config = null) {
  if (!note) return null;
  if (Boolean(note.classification_locked ?? note.classificationLocked)) {
    return 'classification_locked';
  }
  const reviewRoot = String(config?.paths?.review ?? '90 검토')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/gu, '');
  const notePathNfc = String(note.path ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '');
  if (reviewRoot && (notePathNfc === reviewRoot || notePathNfc.startsWith(`${reviewRoot}/`))) {
    return 'review_folder';
  }
  const vec = note.note_vec ?? note.noteVec;
  if (!vec || (vec.length !== undefined && vec.length === 0)) {
    return 'missing_vector';
  }
  return null;
}

// The worker classifies a queued note only while its bytes still match the queued hash.
async function pendingClassificationPaths({ config, stateRoot }) {
  if (!stateRoot) return new Set();
  const inputs = await listVaultPublicInputs({ config, stateRoot });
  return new Set(inputs.map((input) => input.record.path.normalize('NFC')));
}

function emptyJevStats() {
  return {
    total: 0,
    evaluated: 0,
    cached: 0,
    api_calls: 0,
    fallbacks: 0,
    input_tokens: 0,
    cost_usd: 0,
    l1_allowed: 0,
    l1_blocked_disabled: 0,
    l1_blocked_opt_out: 0,
    l1_blocked_deny_path: 0,
    l1_blocked_secret: 0,
    errors_count: 0,
    error_codes: [],
  };
}

function resolveLinkConfig(config) {
  const raw = config?.synapse?.links ?? {};
  return {
    candidate_pool: raw.candidate_pool ?? DEFAULT_LINK_CONFIG.candidate_pool,
    max_per_note: raw.max_per_note ?? DEFAULT_LINK_CONFIG.max_per_note,
    hub_cap: raw.hub_cap ?? DEFAULT_LINK_CONFIG.hub_cap,
    daily_write_cap: raw.daily_write_cap ?? DEFAULT_LINK_CONFIG.daily_write_cap,
    dup_cosine: raw.dup_cosine ?? DEFAULT_LINK_CONFIG.dup_cosine,
    hysteresis: raw.hysteresis ?? DEFAULT_LINK_CONFIG.hysteresis,
    public_score_min: raw.public_score_min ?? DEFAULT_LINK_CONFIG.public_score_min,
    public_jev_min: raw.public_jev_min ?? DEFAULT_LINK_CONFIG.public_jev_min,
    public_jev_weight: raw.public_jev_weight ?? DEFAULT_LINK_CONFIG.public_jev_weight,
    local_cos_min: raw.local_cos_min ?? DEFAULT_LINK_CONFIG.local_cos_min,
  };
}

function vectorNorm(int8Vec) {
  if (!int8Vec || int8Vec.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < int8Vec.length; i += 1) {
    const v = int8Vec[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

function cosineWithNorms(vecA, normA, vecB, normB) {
  if (!vecA || !vecB || vecA.length !== vecB.length || normA <= 0 || normB <= 0) return 0;
  let dot = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    dot += vecA[i] * vecB[i];
  }
  return dot / (normA * normB);
}

function hasSharedItem(setA, setB) {
  if (!setA?.size || !setB?.size) return false;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const item of small) {
    if (large.has(item)) return true;
  }
  return false;
}

function computeTermAdamicAdar(setA, setB, termDf) {
  if (!setA?.size || !setB?.size) return 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let sum = 0;
  for (const termId of small) {
    if (!large.has(termId)) continue;
    const df = termDf.get(termId) ?? 1;
    sum += 1 / Math.log(1 + Math.max(1, df));
  }
  return sum;
}

function addToMapSet(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function decodeNoteRow(row) {
  const vec = row.note_vec ? bufferToInt8(row.note_vec) : null;
  const validVec = vec && vec.length > 0 ? vec : null;
  return {
    ...row,
    note_vec: validVec ? row.note_vec : null,
    vec: validVec,
    norm: validVec ? vectorNorm(validVec) : 0,
  };
}

function loadLinkerGraph(db) {
  const notes = db.prepare(`
    SELECT id, path, title, kind, primary_topic, summary,
           body_hash, meta_hash, note_vec, local_only, synapse_external, classification_locked
    FROM note
  `).all().map(decodeNoteRow);

  const notesById = new Map(notes.map((n) => [n.id, n]));
  const bodyLinksBySrc = new Map();
  const legacyByNote = new Map();
  const existingSynapseOutgoing = new Map();

  for (const edge of db.prepare(`
    SELECT src_id, dst_id, kind FROM edge
    WHERE kind IN ('wikilink', 'legacy_related', 'synapse_link')
  `).all()) {
    if (edge.kind === 'wikilink') {
      addToMapSet(bodyLinksBySrc, edge.src_id, edge.dst_id);
    } else if (edge.kind === 'legacy_related') {
      addToMapSet(legacyByNote, edge.src_id, edge.dst_id);
      addToMapSet(legacyByNote, edge.dst_id, edge.src_id);
    } else if (edge.kind === 'synapse_link') {
      addToMapSet(existingSynapseOutgoing, edge.src_id, edge.dst_id);
    }
  }

  const entitiesByNote = new Map();
  for (const row of db.prepare('SELECT note_id, entity_id FROM note_entity').all()) {
    addToMapSet(entitiesByNote, row.note_id, row.entity_id);
  }

  const termDf = new Map(
    db.prepare('SELECT id, df FROM term').all().map((row) => [row.id, row.df]),
  );
  const termsByNote = new Map();
  for (const row of db.prepare('SELECT note_id, term_id FROM note_term').all()) {
    addToMapSet(termsByNote, row.note_id, row.term_id);
  }

  return {
    notes,
    notesById,
    bodyLinksBySrc,
    legacyByNote,
    existingSynapseOutgoing,
    entitiesByNote,
    termDf,
    termsByNote,
  };
}

function buildCandidatePool(src, graph, linkCfg) {
  const {
    notes,
    bodyLinksBySrc,
    legacyByNote,
    existingSynapseOutgoing,
    entitiesByNote,
    termDf,
    termsByNote,
  } = graph;

  const bodyLinked = bodyLinksBySrc.get(src.id);
  const incumbents = existingSynapseOutgoing.get(src.id);
  const srcLegacy = legacyByNote.get(src.id);
  const srcEntities = entitiesByNote.get(src.id);
  const srcTerms = termsByNote.get(src.id);

  const candidates = [];
  const duplicates = [];

  for (const dst of notes) {
    if (dst.id === src.id || !dst.vec) continue;
    const cos = cosineWithNorms(src.vec, src.norm, dst.vec, dst.norm);
    if (cos >= linkCfg.dup_cosine) {
      duplicates.push({ path: dst.path, cos: Number(cos.toFixed(4)) });
      continue;
    }
    if (bodyLinked?.has(dst.id)) continue;

    const sharedEntity = hasSharedItem(srcEntities, entitiesByNote.get(dst.id));
    const isLegacy = srcLegacy?.has(dst.id) ?? false;
    const termAdamicAdar = computeTermAdamicAdar(srcTerms, termsByNote.get(dst.id), termDf);
    const hybridScore = cos
      + (sharedEntity ? 0.04 : 0)
      + (isLegacy ? 0.04 : 0)
      + Math.min(0.02, termAdamicAdar * 0.005);

    candidates.push({
      dst,
      cos,
      hybridScore,
      isIncumbent: incumbents?.has(dst.id) ?? false,
    });
  }

  candidates.sort((a, b) => (b.hybridScore - a.hybridScore) || a.dst.path.localeCompare(b.dst.path));
  duplicates.sort((a, b) => (b.cos - a.cos) || a.path.localeCompare(b.path));

  const pool = candidates.slice(0, linkCfg.candidate_pool);
  const poolIds = new Set(pool.map((c) => c.dst.id));
  for (const cand of candidates) {
    if (cand.isIncumbent && !poolIds.has(cand.dst.id)) {
      pool.push(cand);
      poolIds.add(cand.dst.id);
    }
  }

  return { pool, duplicates };
}

function evaluateCandidateEdge({ cand, jevResult, noJev, linkCfg }) {
  const useJev = !noJev && Boolean(jevResult?.ok);
  const combinedScore = useJev
    ? cand.cos + linkCfg.public_jev_weight * jevResult.prob
    : cand.cos;
  const baseThreshold = useJev ? linkCfg.public_score_min : linkCfg.local_cos_min;
  const basePass = useJev
    ? combinedScore >= baseThreshold - FLOAT_EPS && jevResult.prob >= linkCfg.public_jev_min - FLOAT_EPS
    : combinedScore >= baseThreshold - FLOAT_EPS;
  const hysteresisPass = cand.isIncumbent
    && combinedScore >= (baseThreshold - linkCfg.hysteresis) - FLOAT_EPS;

  if (!basePass && !hysteresisPass) return null;

  return {
    dst: cand.dst,
    cos: cand.cos,
    combinedScore,
    effectiveScore: combinedScore + (cand.isIncumbent ? linkCfg.hysteresis : 0),
    isIncumbent: cand.isIncumbent,
    jevProb: useJev ? jevResult.prob : null,
    relation: useJev ? (jevResult.relation ?? 'unrelated') : null,
    source: useJev ? 'jev' : 'local_cosine',
  };
}

function selectGlobalEdges({ evaluations, existingSynapseOutgoing, recomputedIds, maxPerNote, hubCap }) {
  const incomingCount = new Map();
  for (const [srcId, dstIds] of existingSynapseOutgoing.entries()) {
    if (recomputedIds.has(srcId)) continue;
    for (const dstId of dstIds) {
      incomingCount.set(dstId, (incomingCount.get(dstId) ?? 0) + 1);
    }
  }

  const allPassing = [];
  for (const ev of evaluations) {
    for (const edge of ev.passingEdges) {
      allPassing.push({ src: ev.src, ...edge });
    }
  }

  // Incumbents win exact effectiveScore ties so challengers must beat them by > hysteresis.
  allPassing.sort((a, b) => {
    const scoreDiff = b.effectiveScore - a.effectiveScore;
    if (Math.abs(scoreDiff) > FLOAT_EPS) return scoreDiff;
    if (a.isIncumbent !== b.isIncumbent) return a.isIncumbent ? -1 : 1;
    return a.src.path.localeCompare(b.src.path) || a.dst.path.localeCompare(b.dst.path);
  });

  const outCount = new Map();
  const acceptedBySrc = new Map();

  for (const edge of allPassing) {
    const srcOut = outCount.get(edge.src.id) ?? 0;
    const dstIn = incomingCount.get(edge.dst.id) ?? 0;
    if (srcOut >= maxPerNote || dstIn >= hubCap) continue;
    outCount.set(edge.src.id, srcOut + 1);
    incomingCount.set(edge.dst.id, dstIn + 1);
    let list = acceptedBySrc.get(edge.src.id);
    if (!list) {
      list = [];
      acceptedBySrc.set(edge.src.id, list);
    }
    list.push(edge);
  }

  return acceptedBySrc;
}

async function assertNoSymlinkSegments(vaultRoot, relativePath) {
  const root = await realpath(path.resolve(vaultRoot));
  let current = root;
  for (const segment of String(relativePath).split('/')) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw codedError('symlink_not_supported', relativePath);
    }
  }
}

function isClassificationLockedData(data) {
  return data?.classification_locked === true || data?.classification_locked === 'true';
}

async function applySingleNoteUpdate({ db, config, stateRoot, item, todayKst, applyTx, now, stmts }) {
  const note = item.src;
  const maxBytes = config?.max_note_bytes ?? 102_400;
  const filePath = await resolveSafeVaultPath(config.vault_path, note.path);
  await assertNoSymlinkSegments(config.vault_path, note.path);
  const rawText = await readNoteFile(filePath);
  const parsedCurrent = validateNote(rawText, { maxBytes });
  if (isClassificationLockedData(parsedCurrent.data)) {
    throw codedError('classification_locked', note.path);
  }

  const patchedText = updateFrontmatter(rawText, {
    synapse_links: item.desiredWikilinks,
    synapse_checked: todayKst,
  });

  await applyTx({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[note.path, patchedText]]),
    expected: new Map([[note.path, rawText]]),
    validate: async () => {
      const pendingPaths = await pendingClassificationPaths({ config, stateRoot });
      if (pendingPaths.has(note.path.normalize('NFC'))) {
        throw codedError('pending_classification', note.path);
      }
      const currentPath = await resolveSafeVaultPath(config.vault_path, note.path);
      await assertNoSymlinkSegments(config.vault_path, note.path);
      const currentText = await readNoteFile(currentPath);
      if (currentText !== rawText) {
        throw codedError('stale_transaction', note.path);
      }
      const currentParsed = validateNote(currentText, { maxBytes });
      if (isClassificationLockedData(currentParsed.data)) {
        throw codedError('classification_locked', note.path);
      }
    },
  });

  const embCfg = config?.synapse?.embedder ?? {};
  const reparsed = parseVaultNote(note.path, patchedText, {
    localOnlyRoots: config?.local_only_folders ?? [],
    maxChunkChars: embCfg.max_chunk_chars ?? 1200,
    minChunkChars: embCfg.min_chunk_chars ?? 80,
  });
  const txIso = now().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    stmts.updateMetaHash.run(reparsed.metaHash, note.id);
    stmts.deleteEdges.run(note.id);
    for (const edge of item.desiredEdges) {
      stmts.insertEdge.run(
        note.id,
        edge.dst.id,
        Number(edge.combinedScore.toFixed(4)),
        edge.relation ?? edge.source,
        txIso,
      );
    }
    db.exec('COMMIT');
  } catch (dbErr) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw dbErr;
  }
}

export async function linkVault({
  config,
  stateRoot,
  dbPath = null,
  targetPath = null,
  apply = false,
  dailyCap = null,
  noJev = false,
  refreshJev = false,
  judgeBatch = judgePairsBatch,
  applyTx = applyTransaction,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir,
  now = () => new Date(),
} = {}) {
  const t0 = performance.now();
  const targetDbPath = dbPath ?? config?.synapse?.db_path ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);
  if (!targetDbPath || (targetDbPath !== ':memory:' && !existsSync(targetDbPath))) {
    throw codedError(
      'synapse_db_missing',
      targetDbPath ? `Run "obsidian-automation synapse index" first (${targetDbPath})` : 'synapse.db path is not configured',
    );
  }

  const linkCfg = resolveLinkConfig(config);
  const effectiveDailyCap = dailyCap ?? linkCfg.daily_write_cap;
  if (!Number.isInteger(effectiveDailyCap) || effectiveDailyCap < 0) {
    throw codedError('invalid_daily_cap', String(effectiveDailyCap));
  }

  const db = openSynapseDb(targetDbPath);
  try {
    const graph = loadLinkerGraph(db);
    const isSingleTarget = targetPath !== null && targetPath !== undefined;
    let targetNotes;
    if (isSingleTarget) {
      const row = resolveNoteRow(db, targetPath);
      targetNotes = [graph.notesById.get(row.id) ?? decodeNoteRow(row)];
    } else {
      targetNotes = [...graph.notes].sort((a, b) => {
        const aUnlinked = (graph.existingSynapseOutgoing.get(a.id)?.size ?? 0) === 0 ? 0 : 1;
        const bUnlinked = (graph.existingSynapseOutgoing.get(b.id)?.size ?? 0) === 0 ? 0 : 1;
        if (aUnlinked !== bUnlinked) return aUnlinked - bUnlinked;
        return a.path.localeCompare(b.path);
      });
    }

    const pendingPaths = await pendingClassificationPaths({ config, stateRoot });
    const eligiblePools = [];
    const skippedReasons = {};
    let skipped = 0;

    for (const note of targetNotes) {
      const reason = isSkipLinkNote(note, config)
        ?? (pendingPaths.has(note.path.normalize('NFC')) ? 'pending_classification' : null);
      if (reason) {
        skipped += 1;
        skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
        continue;
      }
      const { pool, duplicates } = buildCandidatePool(note, graph, linkCfg);
      eligiblePools.push({ src: note, pool, duplicates });
    }

    let jevResults = new Map();
    let jevStats = emptyJevStats();

    if (!noJev) {
      const prefilterFloor = (linkCfg.public_score_min - linkCfg.public_jev_weight) - FLOAT_EPS;
      const pairMap = new Map();
      for (const item of eligiblePools) {
        for (const cand of item.pool) {
          if (cand.cos >= prefilterFloor) {
            const key = `${item.src.id}:${cand.dst.id}`;
            if (!pairMap.has(key)) pairMap.set(key, { noteA: item.src, noteB: cand.dst });
          }
        }
      }
      if (pairMap.size > 0) {
        const batch = await judgeBatch({
          db,
          pairs: [...pairMap.values()],
          config,
          refresh: refreshJev,
          fetchImpl,
          env,
          homeDir,
          now,
        });
        jevResults = batch?.results ?? new Map();
        jevStats = batch?.stats ?? emptyJevStats();
      }
    }

    const evaluations = eligiblePools.map((item) => {
      const passingEdges = [];
      for (const cand of item.pool) {
        const key = `${item.src.id}:${cand.dst.id}`;
        const evaluated = evaluateCandidateEdge({
          cand,
          jevResult: jevResults.get(key),
          noJev,
          linkCfg,
        });
        if (evaluated) passingEdges.push(evaluated);
      }
      return { src: item.src, duplicates: item.duplicates, passingEdges };
    });

    const recomputedIds = new Set(eligiblePools.map((item) => item.src.id));
    const acceptedBySrc = selectGlobalEdges({
      evaluations,
      existingSynapseOutgoing: graph.existingSynapseOutgoing,
      recomputedIds,
      maxPerNote: linkCfg.max_per_note,
      hubCap: linkCfg.hub_cap,
    });

    const changedList = [];
    for (const ev of evaluations) {
      const existingSet = graph.existingSynapseOutgoing.get(ev.src.id) ?? new Set();
      const desiredEdges = [...(acceptedBySrc.get(ev.src.id) ?? [])]
        .sort((a, b) => a.dst.path.localeCompare(b.dst.path));
      const desiredIds = new Set(desiredEdges.map((e) => e.dst.id));

      const addedPaths = desiredEdges
        .filter((e) => !existingSet.has(e.dst.id))
        .map((e) => e.dst.path);
      const removedPaths = [...existingSet]
        .filter((id) => !desiredIds.has(id))
        .map((id) => graph.notesById.get(id)?.path)
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      const keptPaths = desiredEdges
        .filter((e) => existingSet.has(e.dst.id))
        .map((e) => e.dst.path);

      if (addedPaths.length === 0 && removedPaths.length === 0) continue;

      const existingPaths = [...existingSet]
        .map((id) => graph.notesById.get(id)?.path)
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      const desiredPaths = desiredEdges.map((e) => e.dst.path);

      changedList.push({
        src: ev.src,
        desiredEdges,
        existingPaths,
        desiredPaths,
        desiredWikilinks: desiredPaths.map(formatWikilinkTarget),
        addedPaths,
        removedPaths,
        keptPaths,
        duplicates: ev.duplicates.slice(0, 5),
      });
    }

    const todayKst = kstDateString(now());
    const usedToday = getDailyAppliedNoteCount(db, todayKst);
    const remainingToday = Math.max(0, effectiveDailyCap - usedToday);
    const plannedNotes = changedList.slice(0, remainingToday);
    const deferredCount = Math.max(0, changedList.length - plannedNotes.length);

    const errors = [];
    const changes = [];
    let appliedNotes = 0;
    let linksAdded = 0;
    let linksRemoved = 0;
    let linksKept = 0;
    let linksWritten = 0;

    if (apply) {
      const stmts = {
        updateMetaHash: db.prepare('UPDATE note SET meta_hash = ? WHERE id = ?'),
        deleteEdges: db.prepare(`DELETE FROM edge WHERE src_id = ? AND kind = 'synapse_link'`),
        insertEdge: db.prepare(`
          INSERT OR IGNORE INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
          VALUES (?, ?, 'synapse_link', ?, ?, ?)
        `),
      };

      for (const item of plannedNotes) {
        let status = 'applied';
        let errorCode = null;
        try {
          await applySingleNoteUpdate({ db, config, stateRoot, item, todayKst, applyTx, now, stmts });
          appliedNotes += 1;
          linksAdded += item.addedPaths.length;
          linksRemoved += item.removedPaths.length;
          linksKept += item.keptPaths.length;
          linksWritten += item.desiredWikilinks.length;
        } catch (error) {
          status = 'error';
          errorCode = error?.code ?? 'apply_failed';
          errors.push({ path: item.src.path, code: errorCode });
        }
        changes.push({
          path: item.src.path,
          local_only: Boolean(item.src.local_only),
          status,
          existing_links: item.existingPaths,
          desired_links: item.desiredPaths,
          desired_wikilinks: item.desiredWikilinks,
          added: item.addedPaths,
          removed: item.removedPaths,
          kept: item.keptPaths,
          duplicates: item.duplicates,
          ...(errorCode ? { error: errorCode } : {}),
        });
      }

      for (const item of changedList.slice(remainingToday)) {
        changes.push({
          path: item.src.path,
          local_only: Boolean(item.src.local_only),
          status: 'deferred_by_daily_cap',
          existing_links: item.existingPaths,
          desired_links: item.desiredPaths,
          desired_wikilinks: item.desiredWikilinks,
          added: item.addedPaths,
          removed: item.removedPaths,
          kept: item.keptPaths,
          duplicates: item.duplicates,
        });
      }

      if (appliedNotes > 0) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } else {
      for (const item of plannedNotes) {
        linksAdded += item.addedPaths.length;
        linksRemoved += item.removedPaths.length;
        linksKept += item.keptPaths.length;
        changes.push({
          path: item.src.path,
          local_only: Boolean(item.src.local_only),
          status: 'planned',
          existing_links: item.existingPaths,
          desired_links: item.desiredPaths,
          desired_wikilinks: item.desiredWikilinks,
          added: item.addedPaths,
          removed: item.removedPaths,
          kept: item.keptPaths,
          duplicates: item.duplicates,
        });
      }
      for (const item of changedList.slice(remainingToday)) {
        changes.push({
          path: item.src.path,
          local_only: Boolean(item.src.local_only),
          status: 'deferred_by_daily_cap',
          existing_links: item.existingPaths,
          desired_links: item.desiredPaths,
          desired_wikilinks: item.desiredWikilinks,
          added: item.addedPaths,
          removed: item.removedPaths,
          kept: item.keptPaths,
          duplicates: item.duplicates,
        });
      }
    }

    const durationMs = Math.round(performance.now() - t0);
    recordSynapseRun(db, {
      ts: now().toISOString(),
      kst_date: todayKst,
      command: 'link',
      mode: apply ? 'apply' : 'dry_run',
      ok: errors.length === 0 ? 1 : 0,
      duration_ms: durationMs,
      notes_scanned: targetNotes.length,
      notes_changed: apply ? appliedNotes : 0,
      notes_skipped: skipped,
      chunks_embedded: 0,
      links_written: apply ? linksWritten : 0,
      links_added: linksAdded,
      links_removed: linksRemoved,
      links_kept: linksKept,
      jev_calls: jevStats.api_calls ?? 0,
      jev_cache_hits: jevStats.cached ?? 0,
      jev_fallbacks: jevStats.fallbacks ?? 0,
      jev_input_tokens: jevStats.input_tokens ?? 0,
      jev_cost_usd: jevStats.cost_usd ?? 0,
      l1_allowed: jevStats.l1_allowed ?? 0,
      l1_blocked_disabled: jevStats.l1_blocked_disabled ?? 0,
      l1_blocked_opt_out: jevStats.l1_blocked_opt_out ?? 0,
      l1_blocked_deny_path: jevStats.l1_blocked_deny_path ?? 0,
      l1_blocked_secret: jevStats.l1_blocked_secret ?? 0,
      errors_count: errors.length,
      summary_json: {
        target_mode: isSingleTarget ? 'single' : 'vault',
        no_jev: noJev,
        refresh_jev: refreshJev,
        eligible: eligiblePools.length,
        changed_notes: changedList.length,
        applied_notes: appliedNotes,
        deferred_by_daily_cap: deferredCount,
        daily_cap: effectiveDailyCap,
        daily_used_before: usedToday,
        skipped_reasons: skippedReasons,
        jev_evaluated: jevStats.evaluated ?? 0,
        error_codes: [...new Set([...(jevStats.error_codes ?? []), ...errors.map((e) => e.code)])],
      },
    });

    return {
      mode: apply ? 'apply' : 'dry_run',
      kst_date: todayKst,
      scanned: targetNotes.length,
      eligible: eligiblePools.length,
      skipped,
      skipped_reasons: skippedReasons,
      changed_notes: changedList.length,
      applied_notes: appliedNotes,
      deferred_by_daily_cap: deferredCount,
      daily_cap: effectiveDailyCap,
      daily_used_before: usedToday,
      links_added: linksAdded,
      links_removed: linksRemoved,
      links_kept: linksKept,
      jev_stats: jevStats,
      changes: changes.slice(0, MAX_RETURNED_CHANGES),
      errors,
      duration_ms: durationMs,
    };
  } finally {
    db.close();
  }
}
