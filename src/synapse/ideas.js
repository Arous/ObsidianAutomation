import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

import { kstDateString } from '../jev-shadow.js';
import { stateRoot as defaultStateRoot } from '../config.js';
import { validateNote } from '../note.js';
import { resolveSafeVaultPath, validateFolderPath } from '../paths.js';
import { applyTransaction } from '../vault.js';
import { recordSynapseRun } from './activity.js';
import { formatWikilinkTarget } from './linker.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8 } from './vectors.js';

export const IDEA_SIGNALS = Object.freeze([
  'cross_topic_bridge',
  'concept_triangle',
  'limitation_solution',
  'paper_repo_gap',
]);

const SIGNAL_SET = new Set(IDEA_SIGNALS);
const LIMITATION_ROLES = new Set(['limitation', 'problem']);
const SOLUTION_ROLES = new Set(['method', 'result', 'mechanism']);
const GOOD_LIM_SOL_JEV_RELATIONS = new Set(['complements', 'alternative', 'extends']);
const FLOAT_EPS = 1e-9;
const MAX_EXCERPT_CHARS = 220;

const SIGNAL_LABELS = Object.freeze({
  cross_topic_bridge: '교차 주제 브리지',
  concept_triangle: '개념 삼각 연결',
  limitation_solution: '한계-해법 연결',
  paper_repo_gap: '논문-구현 브리지',
});

function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  if (detail) error.detail = detail;
  return error;
}

function hasTable(db, tableName) {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return Boolean(row);
}

function parseBoundedInt(raw, min, max, fallback, code) {
  if (raw === undefined) return fallback;
  const isIntInput = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/u.test(raw.trim()));
  const parsed = isIntInput ? Number(raw) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw codedError(code, `must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function validateSignal(signal) {
  if (signal === undefined || signal === 'all') return 'all';
  if (typeof signal === 'string' && SIGNAL_SET.has(signal)) return signal;
  throw codedError('invalid_signal', `unsupported signal: ${String(signal)}`);
}

function normalizeFolderRel(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/gu, '');
}

function normalizeNoteRel(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '');
}

function pairKey(idA, idB) {
  return idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
}

function addToMapSet(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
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

function isExcludedNote(note, reviewRoot, includeLocalOnly = true) {
  if (!note) return true;
  if (Boolean(note.classification_locked)) return true;
  if (!includeLocalOnly && Boolean(note.local_only)) return true;
  const notePathNfc = normalizeNoteRel(note.path);
  if (reviewRoot && (notePathNfc === reviewRoot || notePathNfc.startsWith(`${reviewRoot}/`))) {
    return true;
  }
  return !note.vec || note.vec.length === 0;
}

function boundExcerpt(text, maxLength = MAX_EXCERPT_CHARS) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (maxLength <= 0) return '';
  if (clean.length <= maxLength) return clean;
  if (maxLength === 1) return clean.slice(0, 1);
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

function computeSharedIds(setA, setB) {
  if (!setA?.size || !setB?.size) return [];
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  const out = [];
  for (const item of small) {
    if (large.has(item)) out.push(item);
  }
  return out;
}

function loadDiscoveryGraph(db, config, signal, { includeLocalOnly = true } = {}) {
  const reviewRoot = normalizeFolderRel(config?.paths?.review ?? '90 검토');

  const allNotes = db.prepare(`
    SELECT id, path, title, kind, primary_topic, summary, local_only, classification_locked, note_vec
    FROM note
  `).all().map((row) => {
    const vec = row.note_vec ? bufferToInt8(row.note_vec) : null;
    const validVec = vec && vec.length > 0 ? vec : null;
    return {
      ...row,
      path: normalizeNoteRel(row.path),
      primary_topic: typeof row.primary_topic === 'string' && row.primary_topic.trim() ? row.primary_topic.trim() : null,
      vec: validVec,
      norm: validVec ? vectorNorm(validVec) : 0,
    };
  });

  const visibleNotes = includeLocalOnly ? allNotes : allNotes.filter((n) => !Boolean(n.local_only));
  const notesById = new Map(visibleNotes.map((n) => [n.id, n]));
  const eligibleNotes = visibleNotes
    .filter((n) => !isExcludedNote(n, reviewRoot, includeLocalOnly))
    .sort((a, b) => a.id - b.id);

  const linkedPairs = new Set();
  const paperCodePairs = new Set();
  const graphNeighbors = new Map();
  const jevByPair = new Map();

  for (const edge of db.prepare(`
    SELECT src_id, dst_id, kind, weight, reason
    FROM edge
    WHERE kind IN ('wikilink', 'synapse_link', 'legacy_related', 'paper_code', 'jev_judge')
  `).all()) {
    if (edge.src_id === edge.dst_id) continue;
    if (!includeLocalOnly && (!notesById.has(edge.src_id) || !notesById.has(edge.dst_id))) continue;
    const key = pairKey(edge.src_id, edge.dst_id);
    if (edge.kind === 'wikilink' || edge.kind === 'synapse_link') {
      linkedPairs.add(key);
      addToMapSet(graphNeighbors, edge.src_id, edge.dst_id);
      addToMapSet(graphNeighbors, edge.dst_id, edge.src_id);
    } else if (edge.kind === 'legacy_related') {
      addToMapSet(graphNeighbors, edge.src_id, edge.dst_id);
      addToMapSet(graphNeighbors, edge.dst_id, edge.src_id);
    } else if (edge.kind === 'paper_code') {
      paperCodePairs.add(key);
    } else if (edge.kind === 'jev_judge') {
      let relation = null;
      if (typeof edge.reason === 'string' && edge.reason.trim()) {
        try {
          const parsed = JSON.parse(edge.reason);
          if (typeof parsed?.relation === 'string') relation = parsed.relation;
        } catch {
          relation = null;
        }
      }
      if (relation) {
        const weight = Number.isFinite(Number(edge.weight)) ? Number(edge.weight) : 0;
        const prev = jevByPair.get(key);
        const isGood = GOOD_LIM_SOL_JEV_RELATIONS.has(relation);
        const prevGood = prev ? GOOD_LIM_SOL_JEV_RELATIONS.has(prev.relation) : false;
        if (!prev || (isGood && !prevGood) || (isGood === prevGood && weight > prev.weight)) {
          jevByPair.set(key, { weight, relation });
        }
      }
    }
  }

  const termInfoById = new Map(
    db.prepare('SELECT id, canonical, display, df FROM term').all().map((row) => [row.id, row]),
  );
  const termsByNote = new Map();
  for (const row of db.prepare('SELECT note_id, term_id FROM note_term').all()) {
    addToMapSet(termsByNote, row.note_id, row.term_id);
  }

  const entityInfoById = new Map(
    db.prepare('SELECT id, kind, value FROM entity').all().map((row) => [row.id, row]),
  );
  const entitiesByNote = new Map();
  for (const row of db.prepare('SELECT note_id, entity_id FROM note_entity').all()) {
    addToMapSet(entitiesByNote, row.note_id, row.entity_id);
  }

  const limChunksByNote = new Map();
  const solChunksByNote = new Map();
  if (signal === 'all' || signal === 'limitation_solution') {
    const eligibleSet = new Set(eligibleNotes.map((n) => n.id));
    for (const row of db.prepare(`
      SELECT id, note_id, ord, section, role, vec
      FROM chunk
      WHERE role IN ('limitation', 'problem', 'method', 'result', 'mechanism')
      ORDER BY note_id ASC, ord ASC
    `).all()) {
      if (!eligibleSet.has(row.note_id)) continue;
      const vec = row.vec ? bufferToInt8(row.vec) : null;
      const validVec = vec && vec.length > 0 ? vec : null;
      const item = {
        id: row.id,
        note_id: row.note_id,
        ord: row.ord,
        section: row.section,
        role: row.role,
        vec: validVec,
        norm: validVec ? vectorNorm(validVec) : 0,
      };
      if (LIMITATION_ROLES.has(row.role)) {
        let list = limChunksByNote.get(row.note_id);
        if (!list) {
          list = [];
          limChunksByNote.set(row.note_id, list);
        }
        list.push(item);
      } else if (SOLUTION_ROLES.has(row.role)) {
        let list = solChunksByNote.get(row.note_id);
        if (!list) {
          list = [];
          solChunksByNote.set(row.note_id, list);
        }
        list.push(item);
      }
    }
  }

  return {
    allNotes,
    visibleNotes,
    notesById,
    eligibleNotes,
    linkedPairs,
    paperCodePairs,
    graphNeighbors,
    jevByPair,
    termInfoById,
    termsByNote,
    entityInfoById,
    entitiesByNote,
    limChunksByNote,
    solChunksByNote,
  };
}

function evaluateLimitationSolutionDirection(limChunks, solChunks) {
  if (!limChunks?.length || !solChunks?.length) return null;
  let best = null;
  for (const lc of limChunks) {
    if (!lc.vec) continue;
    for (const sc of solChunks) {
      if (!sc.vec) continue;
      const chunkCos = cosineWithNorms(lc.vec, lc.norm, sc.vec, sc.norm);
      if (!best || chunkCos > best.crossChunkCos) {
        best = {
          crossChunkCos: chunkCos,
          limChunkId: lc.id,
          solChunkId: sc.id,
        };
      }
    }
  }
  if (best) return best;
  return {
    crossChunkCos: 0,
    limChunkId: limChunks[0].id,
    solChunkId: solChunks[0].id,
  };
}

function scoreCandidates(graph, config, signal) {
  const ideasCfg = config?.synapse?.ideas ?? {};
  const dupCosine = config?.synapse?.links?.dup_cosine ?? 0.97;
  const minBridgeCos = ideasCfg.min_bridge_cos ?? 0.58;
  const minPaperRepoCos = ideasCfg.min_paper_repo_cos ?? 0.60;
  const minLimitationCos = ideasCfg.min_limitation_cos ?? 0.58;

  const {
    eligibleNotes,
    linkedPairs,
    paperCodePairs,
    graphNeighbors,
    jevByPair,
    termInfoById,
    termsByNote,
    entityInfoById,
    entitiesByNote,
    limChunksByNote,
    solChunksByNote,
  } = graph;

  const wantBridge = signal === 'all' || signal === 'cross_topic_bridge';
  const wantTriangle = signal === 'all' || signal === 'concept_triangle';
  const wantLimSol = signal === 'all' || signal === 'limitation_solution';
  const wantPaperRepo = signal === 'all' || signal === 'paper_repo_gap';

  const candidatesByDedupKey = new Map();

  for (let i = 0; i < eligibleNotes.length; i += 1) {
    const a = eligibleNotes[i];
    const aTerms = termsByNote.get(a.id);
    const aEntities = entitiesByNote.get(a.id);
    const aNeighbors = graphNeighbors.get(a.id);
    const aLim = limChunksByNote.get(a.id);
    const aSol = solChunksByNote.get(a.id);

    for (let j = i + 1; j < eligibleNotes.length; j += 1) {
      const b = eligibleNotes[j];
      const key = `${a.id}:${b.id}`;
      if (linkedPairs.has(key)) continue;

      const cos = cosineWithNorms(a.vec, a.norm, b.vec, b.norm);
      if (cos >= dupCosine - FLOAT_EPS) continue;

      const sharedTermIds = computeSharedIds(aTerms, termsByNote.get(b.id));
      const sharedEntityIds = computeSharedIds(aEntities, entitiesByNote.get(b.id));

      let termAdamicAdar = 0;
      for (const tid of sharedTermIds) {
        const df = termInfoById.get(tid)?.df ?? 1;
        termAdamicAdar += 1 / Math.log(1 + Math.max(1, df));
      }

      const pushCandidate = (sig, score, meta = {}) => {
        const dedupKey = `${key}:${sig}`;
        const prev = candidatesByDedupKey.get(dedupKey);
        if (prev && prev.score >= score) return;
        candidatesByDedupKey.set(dedupKey, {
          a,
          b,
          signal: sig,
          score,
          cos,
          sharedTermIds,
          sharedEntityIds,
          ...meta,
        });
      };

      if (wantBridge && a.primary_topic && b.primary_topic && a.primary_topic !== b.primary_topic) {
        if (cos >= minBridgeCos - FLOAT_EPS) {
          const boost = (sharedEntityIds.length > 0 ? 0.04 : 0) + Math.min(0.04, termAdamicAdar * 0.01);
          pushCandidate('cross_topic_bridge', cos + boost);
        }
      }

      if (wantTriangle && aNeighbors?.size) {
        const bNeighbors = graphNeighbors.get(b.id);
        if (bNeighbors?.size) {
          const commonIds = [];
          for (const nid of aNeighbors) {
            if (nid !== a.id && nid !== b.id && bNeighbors.has(nid)) {
              commonIds.push(nid);
            }
          }
          if (commonIds.length >= 2) {
            let neighborAA = 0;
            for (const nid of commonIds) {
              const deg = graphNeighbors.get(nid)?.size ?? 1;
              neighborAA += 1 / Math.log(1 + Math.max(1, deg));
            }
            const normalizedAA = 0.7 * (neighborAA / (neighborAA + 2.0));
            const triScore = normalizedAA + 0.3 * Math.max(0, cos);
            pushCandidate('concept_triangle', triScore, { commonNeighborIds: commonIds });
          }
        }
      }

      if (wantLimSol) {
        const bLim = limChunksByNote.get(b.id);
        const bSol = solChunksByNote.get(b.id);
        const dirAB = evaluateLimitationSolutionDirection(aLim, bSol);
        const dirBA = evaluateLimitationSolutionDirection(bLim, aSol);

        let chosenDir = null;
        let limSide = null;
        if (dirAB && (!dirBA || dirAB.crossChunkCos >= dirBA.crossChunkCos)) {
          chosenDir = dirAB;
          limSide = 'a';
        } else if (dirBA) {
          chosenDir = dirBA;
          limSide = 'b';
        }

        if (chosenDir) {
          const jevInfo = jevByPair.get(key) ?? null;
          const hasHighChunkCos = chosenDir.crossChunkCos >= minLimitationCos - FLOAT_EPS;
          const hasGoodJev = Boolean(jevInfo && GOOD_LIM_SOL_JEV_RELATIONS.has(jevInfo.relation));
          if (hasHighChunkCos || hasGoodJev) {
            const jevProb = jevInfo?.weight ?? 0;
            const limScore = hasHighChunkCos
              ? chosenDir.crossChunkCos + (hasGoodJev ? 0.08 * jevProb + 0.02 : 0)
              : Math.max(chosenDir.crossChunkCos, 0.65 * jevProb) + (hasGoodJev ? 0.08 * jevProb + 0.02 : 0);
            pushCandidate('limitation_solution', limScore, {
              limSide,
              limChunkId: chosenDir.limChunkId,
              solChunkId: chosenDir.solChunkId,
              crossChunkCos: chosenDir.crossChunkCos,
              jevInfo,
            });
          }
        }
      }

      if (wantPaperRepo && !paperCodePairs.has(key)) {
        const isPaperRepo = (a.kind === 'paper' && b.kind === 'repo')
          || (a.kind === 'repo' && b.kind === 'paper');
        if (isPaperRepo && cos >= minPaperRepoCos - FLOAT_EPS) {
          pushCandidate('paper_repo_gap', cos);
        }
      }
    }
  }

  const ranked = [...candidatesByDedupKey.values()].sort((x, y) => {
    const scoreDiff = y.score - x.score;
    if (Math.abs(scoreDiff) > FLOAT_EPS) return scoreDiff;
    return x.signal.localeCompare(y.signal)
      || x.a.path.localeCompare(y.a.path)
      || x.b.path.localeCompare(y.b.path);
  });

  return {
    candidatesConsidered: ranked.length,
    ranked,
    termInfoById,
    entityInfoById,
  };
}

function loadChunksForNotes(db, noteIds) {
  const chunksByNote = new Map();
  if (!noteIds.length) return chunksByNote;
  const placeholders = noteIds.map(() => '?').join(',');
  for (const row of db.prepare(`
    SELECT id, note_id, ord, section, role, text, vec
    FROM chunk
    WHERE note_id IN (${placeholders})
    ORDER BY note_id ASC, ord ASC
  `).all(...noteIds)) {
    const vec = row.vec ? bufferToInt8(row.vec) : null;
    const validVec = vec && vec.length > 0 ? vec : null;
    let list = chunksByNote.get(row.note_id);
    if (!list) {
      list = [];
      chunksByNote.set(row.note_id, list);
    }
    list.push({
      ...row,
      vec: validVec,
      norm: validVec ? vectorNorm(validVec) : 0,
    });
  }
  return chunksByNote;
}

function selectBestChunkForNote(note, otherNote, noteChunks, preferredChunkId = null) {
  if (!noteChunks?.length) {
    return {
      section: '_summary',
      role: 'general',
      text: note.summary || note.title,
    };
  }
  if (preferredChunkId != null) {
    const match = noteChunks.find((c) => c.id === preferredChunkId);
    if (match) return match;
  }
  const nonTerms = noteChunks.filter((c) => c.role !== 'terms');
  const pool = nonTerms.length > 0 ? nonTerms : noteChunks;
  let best = pool[0];
  let bestCos = -Infinity;
  for (const chunk of pool) {
    if (!chunk.vec || !otherNote.vec) continue;
    const cos = cosineWithNorms(chunk.vec, chunk.norm, otherNote.vec, otherNote.norm);
    if (cos > bestCos) {
      bestCos = cos;
      best = chunk;
    }
  }
  return best;
}

function buildEvidence(cand, chunksByNote, graph) {
  const aChunks = chunksByNote.get(cand.a.id) ?? [];
  const bChunks = chunksByNote.get(cand.b.id) ?? [];
  let prefChunkA = null;
  let prefChunkB = null;
  if (cand.signal === 'limitation_solution') {
    if (cand.limSide === 'a') {
      prefChunkA = cand.limChunkId;
      prefChunkB = cand.solChunkId;
    } else {
      prefChunkA = cand.solChunkId;
      prefChunkB = cand.limChunkId;
    }
  }
  const chunkA = selectBestChunkForNote(cand.a, cand.b, aChunks, prefChunkA);
  const chunkB = selectBestChunkForNote(cand.b, cand.a, bChunks, prefChunkB);

  const sharedTerms = cand.sharedTermIds
    .map((id) => graph.termInfoById.get(id)?.display)
    .filter(Boolean)
    .sort((x, y) => x.localeCompare(y))
    .slice(0, 10);

  const sharedEntities = cand.sharedEntityIds
    .map((id) => {
      const ent = graph.entityInfoById.get(id);
      return ent ? `${ent.kind}:${ent.value}` : null;
    })
    .filter(Boolean)
    .sort((x, y) => x.localeCompare(y))
    .slice(0, 10);

  const commonNeighbors = (cand.commonNeighborIds ?? [])
    .map((id) => graph.notesById.get(id)?.path)
    .filter(Boolean)
    .sort((x, y) => x.localeCompare(y))
    .slice(0, 8);

  return {
    a: {
      note_id: cand.a.id,
      path: cand.a.path,
      title: cand.a.title,
      section: chunkA.section,
      role: chunkA.role,
      excerpt: boundExcerpt(chunkA.text, MAX_EXCERPT_CHARS),
    },
    b: {
      note_id: cand.b.id,
      path: cand.b.path,
      title: cand.b.title,
      section: chunkB.section,
      role: chunkB.role,
      excerpt: boundExcerpt(chunkB.text, MAX_EXCERPT_CHARS),
    },
    shared_terms: sharedTerms,
    ...(sharedEntities.length > 0 ? { shared_entities: sharedEntities } : {}),
    ...(commonNeighbors.length > 0 ? { common_neighbors: commonNeighbors } : {}),
    signal_metrics: {
      cos: Number(cand.cos.toFixed(4)),
      ...(cand.crossChunkCos != null ? { cross_chunk_cos: Number(cand.crossChunkCos.toFixed(4)) } : {}),
      ...(cand.jevInfo ? { jev_relation: cand.jevInfo.relation, jev_prob: Number(cand.jevInfo.weight.toFixed(4)) } : {}),
      ...(cand.commonNeighborIds?.length ? { common_neighbors_count: cand.commonNeighborIds.length } : {}),
    },
  };
}

function synthesizeGroundedOffline(cand, evidence) {
  const label = SIGNAL_LABELS[cand.signal] ?? cand.signal;
  const title = `[${label}] ${cand.a.title} × ${cand.b.title}`;
  const cosStr = Number(cand.cos.toFixed(2)).toFixed(2);
  const termsClause = evidence.shared_terms.length > 0
    ? ` 공통 용어(${evidence.shared_terms.slice(0, 4).join(', ')})를 매개로 결합 가능합니다.`
    : '';

  let thesis;
  if (cand.signal === 'cross_topic_bridge') {
    thesis = `[${cand.signal}] '${cand.a.title}'(${cand.a.primary_topic ?? '미분류'}, 섹션 '${evidence.a.section}')와 '${cand.b.title}'(${cand.b.primary_topic ?? '미분류'}, 섹션 '${evidence.b.section}')는 서로 다른 주제를 다루지만 의미 유사도 ${cosStr}로 교차 연결됩니다.${termsClause}`;
  } else if (cand.signal === 'concept_triangle') {
    const count = cand.commonNeighborIds?.length ?? 2;
    thesis = `[${cand.signal}] '${cand.a.title}'(섹션 '${evidence.a.section}')와 '${cand.b.title}'(섹션 '${evidence.b.section}')는 직접 링크가 없으나 ${count}개의 공통 이웃 노트를 공유해 삼각 연결 후보가 됩니다.${termsClause}`;
  } else if (cand.signal === 'limitation_solution') {
    const limEv = cand.limSide === 'a' ? evidence.a : evidence.b;
    const solEv = cand.limSide === 'a' ? evidence.b : evidence.a;
    const detail = cand.jevInfo
      ? ` (Jev 관계: ${cand.jevInfo.relation}, 청크 유사도 ${Number((cand.crossChunkCos ?? 0).toFixed(2)).toFixed(2)})`
      : ` (교차 청크 유사도 ${Number((cand.crossChunkCos ?? 0).toFixed(2)).toFixed(2)})`;
    thesis = `[${cand.signal}] '${limEv.title}'(섹션 '${limEv.section}')의 한계/문제와 '${solEv.title}'(섹션 '${solEv.section}')의 방법/해법이 직접 연결됩니다${detail}.${termsClause}`;
  } else {
    const paperEv = cand.a.kind === 'paper' ? evidence.a : evidence.b;
    const repoEv = cand.a.kind === 'paper' ? evidence.b : evidence.a;
    thesis = `[${cand.signal}] 논문 '${paperEv.title}'(섹션 '${paperEv.section}')과 구현체 '${repoEv.title}'(섹션 '${repoEv.section}') 사이에 paper_code/wikilink 연결이 없으며 유사도 ${cosStr}를 보입니다.${termsClause}`;
  }

  return {
    title,
    thesis,
    synthesis_mode: 'grounded_offline',
  };
}

function normalizeCitePath(raw) {
  return String(raw ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '')
    .trim();
}

function matchEvidenceSide(rawPath, evidence) {
  const norm = normalizeCitePath(rawPath);
  if (!norm) return null;
  const noExt = norm.replace(/\.md$/iu, '');
  const aFull = normalizeCitePath(evidence.a.path);
  const bFull = normalizeCitePath(evidence.b.path);
  const aNoExt = aFull.replace(/\.md$/iu, '');
  const bNoExt = bFull.replace(/\.md$/iu, '');
  const aBase = path.posix.basename(aNoExt);
  const bBase = path.posix.basename(bNoExt);

  const matchesA = norm === aFull || noExt === aNoExt || (aBase !== bBase && (norm === `${aBase}.md` || noExt === aBase));
  const matchesB = norm === bFull || noExt === bNoExt || (aBase !== bBase && (norm === `${bBase}.md` || noExt === bBase));
  if (matchesA && !matchesB) return 'a';
  if (matchesB && !matchesA) return 'b';
  if (matchesA && matchesB) return 'both';
  return null;
}

function matchSectionOnSide(rawSection, side, evidence) {
  const sec = String(rawSection ?? '').normalize('NFC').trim();
  if (!sec) return false;
  if (side === 'a') return sec === evidence.a.section;
  if (side === 'b') return sec === evidence.b.section;
  return sec === evidence.a.section || sec === evidence.b.section;
}

function verifyCustomSynthesis(result, evidence) {
  if (!result || typeof result !== 'object') return false;
  if (typeof result.title !== 'string' || !result.title.trim()) return false;
  if (typeof result.thesis !== 'string' || !result.thesis.trim()) return false;

  if (Object.hasOwn(result, 'citations') && result.citations !== undefined) {
    if (!Array.isArray(result.citations)) return false;
    for (const item of result.citations) {
      if (typeof item === 'string') {
        const inner = item.trim().replace(/^\[\[|\]\]$/gu, '').split('|')[0];
        const hashIdx = inner.indexOf('#');
        const rawPath = hashIdx === -1 ? inner : inner.slice(0, hashIdx);
        const rawSec = hashIdx === -1 ? null : inner.slice(hashIdx + 1);
        if (!rawPath.trim() && !(rawSec && rawSec.trim())) return false;
        let side = 'both';
        if (rawPath.trim()) {
          side = matchEvidenceSide(rawPath, evidence);
          if (!side) return false;
        }
        if (rawSec !== null && !matchSectionOnSide(rawSec, side, evidence)) return false;
      } else if (item && typeof item === 'object') {
        const rawPath = item.path ?? item.note_path ?? item.source ?? null;
        const rawSec = item.section ?? null;
        const hasPath = typeof rawPath === 'string' && rawPath.trim().length > 0;
        const hasSec = typeof rawSec === 'string' && rawSec.trim().length > 0;
        if (!hasPath && !hasSec) return false;
        let side = 'both';
        if (hasPath) {
          side = matchEvidenceSide(rawPath, evidence);
          if (!side) return false;
        }
        if (hasSec && !matchSectionOnSide(rawSec, side, evidence)) return false;
      } else {
        return false;
      }
    }
  }

  if (Object.hasOwn(result, 'cited_paths') && result.cited_paths !== undefined) {
    if (!Array.isArray(result.cited_paths)) return false;
    for (const p of result.cited_paths) {
      if (typeof p !== 'string' || !matchEvidenceSide(p, evidence)) return false;
    }
  }

  if (Object.hasOwn(result, 'cited_sections') && result.cited_sections !== undefined) {
    if (!Array.isArray(result.cited_sections)) return false;
    for (const s of result.cited_sections) {
      if (typeof s !== 'string' || !matchSectionOnSide(s, 'both', evidence)) return false;
    }
  }

  const combinedText = `${result.title}\n${result.thesis}`;
  for (const match of combinedText.matchAll(/\[\[([^\]\n]+)\]\]/gu)) {
    const inner = match[1].split('|')[0];
    const hashIdx = inner.indexOf('#');
    const rawTarget = (hashIdx === -1 ? inner : inner.slice(0, hashIdx)).trim();
    const rawSec = hashIdx === -1 ? null : inner.slice(hashIdx + 1).trim();
    let side = 'both';
    if (rawTarget) {
      side = matchEvidenceSide(rawTarget, evidence);
      if (!side) return false;
    }
    if (rawSec !== null && !matchSectionOnSide(rawSec, side, evidence)) return false;
  }

  const withoutWikilinks = combinedText.replace(/\[\[[^\]\n]+\]\]/gu, ' ');
  let residual = withoutWikilinks;
  for (const [side, sidePath] of [['a', evidence.a.path], ['b', evidence.b.path]]) {
    const normPath = normalizeCitePath(sidePath);
    if (!normPath) continue;
    const escaped = normPath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const pathRe = new RegExp(`(^|[\\s(['"])${escaped}(#[^\\n)\\]'"]*)?`, 'gu');
    for (const m of withoutWikilinks.matchAll(pathRe)) {
      const hashPart = m[2];
      if (hashPart !== undefined) {
        const afterHash = hashPart.slice(1);
        const expectedSec = evidence[side].section;
        if (!afterHash.startsWith(expectedSec)) return false;
        const tail = afterHash.slice(expectedSec.length);
        if (tail && !/^[\s,.;:!?]/u.test(tail)) return false;
      }
    }
    residual = residual.replace(new RegExp(`(^|[\\s(['"])${escaped}`, 'gu'), '$1 ');
  }
  for (const match of residual.matchAll(/(?:^|[\s(['"])([^\s()[\]'"]+\.md)(?:#([^\s()[\]'"]+))?/gu)) {
    const side = matchEvidenceSide(match[1], evidence);
    if (!side) return false;
    if (match[2] !== undefined && !matchSectionOnSide(match[2], side, evidence)) return false;
  }

  return true;
}

async function resolveSynthesis(cand, evidence, synthesizeIdea) {
  const offline = synthesizeGroundedOffline(cand, evidence);
  const isLocalOnly = Boolean(cand.a.local_only || cand.b.local_only);
  const synthFn = typeof synthesizeIdea === 'function'
    ? synthesizeIdea
    : typeof synthesizeIdea?.synthesize === 'function'
      ? synthesizeIdea.synthesize
      : null;
  const allowExternal = Boolean(synthesizeIdea?.allowExternal);

  if (!synthFn || (isLocalOnly && allowExternal)) {
    return offline;
  }

  try {
    const custom = await synthFn({
      a: {
        id: cand.a.id,
        path: cand.a.path,
        title: cand.a.title,
        kind: cand.a.kind,
        primary_topic: cand.a.primary_topic,
        local_only: Boolean(cand.a.local_only),
        summary: cand.a.summary,
      },
      b: {
        id: cand.b.id,
        path: cand.b.path,
        title: cand.b.title,
        kind: cand.b.kind,
        primary_topic: cand.b.primary_topic,
        local_only: Boolean(cand.b.local_only),
        summary: cand.b.summary,
      },
      signal: cand.signal,
      score: Number(cand.score.toFixed(4)),
      local_only: isLocalOnly,
      evidence,
    });
    if (!verifyCustomSynthesis(custom, evidence)) {
      return offline;
    }
    return {
      title: custom.title.trim(),
      thesis: custom.thesis.trim(),
      synthesis_mode: typeof custom.synthesis_mode === 'string' && custom.synthesis_mode.trim()
        ? custom.synthesis_mode.trim()
        : 'custom',
    };
  } catch {
    return offline;
  }
}

async function assertNoSymlinkSegments(vaultRoot, relativePath) {
  const root = await realpath(path.resolve(vaultRoot));
  let current = root;
  for (const segment of String(relativePath).split('/')) {
    if (!segment) continue;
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

function slugifyIdeaTitle(title, fallbackSignal) {
  const cleaned = String(title ?? '')
    .normalize('NFC')
    .replace(/^\[[^\]]+\]\s*/u, '')
    .toLowerCase()
    .replace(/[\\/:?#^\[\]|*`"<>.\s\0-\x1f\x7f]+/gu, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '');
  const base = cleaned || String(fallbackSignal ?? 'idea').replaceAll('_', '-');
  let out = '';
  let bytes = 0;
  for (const ch of base) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > 80) break;
    out += ch;
    bytes += chBytes;
  }
  return out.replace(/^-+|-+$/gu, '') || 'idea';
}

function buildIdeaNoteMarkdown(idea, todayKst, maxBytes) {
  const renderWithLimits = (thesisLimit, excerptLimit) => {
    const title = boundExcerpt(idea.title, 200);
    const thesis = boundExcerpt(idea.thesis, thesisLimit);
    const exA = boundExcerpt(idea.evidence.a.excerpt, excerptLimit);
    const exB = boundExcerpt(idea.evidence.b.excerpt, excerptLimit);
    const fm = YAML.stringify({
      title,
      tags: ['synapse-idea'],
      signal: idea.signal,
      score: idea.score,
      local_only: Boolean(idea.local_only),
      sources: [formatWikilinkTarget(idea.a_path), formatWikilinkTarget(idea.b_path)],
      created: todayKst,
    }, { lineWidth: 0 }).trimEnd();

    const lines = [
      `# ${title}`,
      '',
      '## 핵심 가설',
      thesis,
      '',
      '## 근거',
      `- A: ${formatWikilinkTarget(idea.a_path)} — 섹션 \`${idea.evidence.a.section}\`${exA ? `: ${exA}` : ''}`,
      `- B: ${formatWikilinkTarget(idea.b_path)} — 섹션 \`${idea.evidence.b.section}\`${exB ? `: ${exB}` : ''}`,
    ];
    if (idea.evidence.shared_terms.length > 0 && excerptLimit > 0) {
      lines.push(`- 공통 용어: ${idea.evidence.shared_terms.join(', ')}`);
    }
    if (idea.evidence.shared_entities?.length > 0 && excerptLimit > 0) {
      lines.push(`- 공통 엔티티: ${idea.evidence.shared_entities.join(', ')}`);
    }
    lines.push(
      '',
      '## 연결 메타데이터',
      `- 시그널: \`${idea.signal}\``,
      `- 점수: ${idea.score}`,
      `- 생성 방식: \`${idea.synthesis_mode}\``,
      '',
    );
    return `---\n${fm}\n---\n${lines.join('\n')}`;
  };

  for (const [thesisLimit, excerptLimit] of [[2000, MAX_EXCERPT_CHARS], [800, 120], [300, 40], [160, 0]]) {
    const candidate = renderWithLimits(thesisLimit, excerptLimit);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      validateNote(candidate, { maxBytes });
      return candidate;
    }
  }
  const minimal = renderWithLimits(80, 0);
  validateNote(minimal, { maxBytes });
  return minimal;
}

function resolveNowDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function prepareDiscoveryCandidates(db, {
  config = null,
  limit = 20,
  signal = 'all',
  includeLocalOnly = true,
} = {}) {
  const validSignal = validateSignal(signal);
  const validLimit = parseBoundedInt(limit, 1, 100, 20, 'invalid_limit');
  const graph = loadDiscoveryGraph(db, config, validSignal, { includeLocalOnly });
  const { candidatesConsidered, ranked } = scoreCandidates(graph, config, validSignal);
  const topCandidates = ranked.slice(0, validLimit);

  const neededNoteIds = [];
  const seenNoteIds = new Set();
  for (const cand of topCandidates) {
    for (const id of [cand.a.id, cand.b.id]) {
      if (!seenNoteIds.has(id)) {
        seenNoteIds.add(id);
        neededNoteIds.push(id);
      }
    }
  }
  const chunksByNote = loadChunksForNotes(db, neededNoteIds);
  const findExistingIdeaStmt = hasTable(db, 'idea')
    ? db.prepare('SELECT id, status, note_path, created_at FROM idea WHERE a_id = ? AND b_id = ? AND signal = ?')
    : null;

  return {
    validSignal,
    validLimit,
    graph,
    candidatesConsidered,
    topCandidates,
    chunksByNote,
    findExistingIdeaStmt,
  };
}

function assembleIdeaRecord(cand, evidence, synthesis, existing, nowIso) {
  return {
    id: existing?.id ?? `${cand.a.id}:${cand.b.id}:${cand.signal}`,
    a_id: cand.a.id,
    b_id: cand.b.id,
    a_path: cand.a.path,
    b_path: cand.b.path,
    a_title: cand.a.title,
    b_title: cand.b.title,
    a_kind: cand.a.kind,
    b_kind: cand.b.kind,
    a_topic: cand.a.primary_topic ?? null,
    b_topic: cand.b.primary_topic ?? null,
    signal: cand.signal,
    score: Number(cand.score.toFixed(4)),
    cos: Number(cand.cos.toFixed(4)),
    status: existing?.status ?? 'new',
    local_only: Boolean(cand.a.local_only || cand.b.local_only),
    title: synthesis.title,
    thesis: synthesis.thesis,
    synthesis_mode: synthesis.synthesis_mode,
    evidence,
    note_path: existing?.note_path ?? null,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };
}

/**
 * Run 4-signal idea discovery and grounded offline synthesis on an already-opened
 * database handle without writing to the database or vault.
 */
export function discoverIdeasReadOnly(db, {
  config = null,
  limit = 20,
  signal = 'all',
  includeLocalOnly = true,
  now = () => new Date(),
} = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  const t0 = performance.now();
  const validNow = resolveNowDate(now);
  const nowIso = validNow.toISOString();

  const {
    validSignal,
    graph,
    candidatesConsidered,
    topCandidates,
    chunksByNote,
    findExistingIdeaStmt,
  } = prepareDiscoveryCandidates(db, { config, limit, signal, includeLocalOnly });

  const ideas = topCandidates.map((cand) => {
    const evidence = buildEvidence(cand, chunksByNote, graph);
    const synthesis = synthesizeGroundedOffline(cand, evidence);
    const existing = findExistingIdeaStmt ? findExistingIdeaStmt.get(cand.a.id, cand.b.id, cand.signal) : null;
    return assembleIdeaRecord(cand, evidence, synthesis, existing, nowIso);
  });

  return {
    mode: 'read_only',
    signal: validSignal,
    scanned_notes: graph.visibleNotes.length,
    candidates_considered: candidatesConsidered,
    ideas_count: ideas.length,
    written_notes_count: 0,
    ideas,
    errors: [],
    duration_ms: Math.round(performance.now() - t0),
  };
}

export async function discoverIdeas({
  config = null,
  stateRoot = null,
  dbPath = null,
  limit = 20,
  signal = 'all',
  writeNotes = false,
  apply = false,
  synthesizeIdea = null,
  applyTx = applyTransaction,
  now = () => new Date(),
} = {}) {
  const t0 = performance.now();
  const validSignal = validateSignal(signal);
  const validLimit = parseBoundedInt(limit, 1, 100, 20, 'invalid_limit');

  const targetDbPath = dbPath ?? config?.synapse?.db_path ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);
  if (!targetDbPath || (targetDbPath !== ':memory:' && !existsSync(targetDbPath))) {
    throw codedError(
      'synapse_db_missing',
      targetDbPath ? `Run "obsidian-automation synapse index" first (${targetDbPath})` : 'synapse.db path is not configured',
    );
  }
  if (apply && writeNotes && !config?.vault_path) {
    throw codedError('vault_path_missing', 'config.vault_path is required when writeNotes=true');
  }

  const validNow = resolveNowDate(now);
  const nowIso = validNow.toISOString();
  const todayKst = kstDateString(validNow);

  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());

  const db = openSynapseDb(targetDbPath);
  try {
    const {
      graph,
      candidatesConsidered,
      topCandidates,
      chunksByNote,
      findExistingIdeaStmt,
    } = prepareDiscoveryCandidates(db, {
      config,
      limit: validLimit,
      signal: validSignal,
      includeLocalOnly: true,
    });

    const preparedIdeas = [];
    for (const cand of topCandidates) {
      const evidence = buildEvidence(cand, chunksByNote, graph);
      const synthesis = await resolveSynthesis(cand, evidence, synthesizeIdea);
      const existing = findExistingIdeaStmt ? findExistingIdeaStmt.get(cand.a.id, cand.b.id, cand.signal) : null;
      preparedIdeas.push(assembleIdeaRecord(cand, evidence, synthesis, existing, nowIso));
    }

    const errors = [];
    let writtenNotesCount = 0;

    if (apply && preparedIdeas.length > 0) {
      const updateIdeaStmt = db.prepare('UPDATE idea SET score = ? WHERE id = ?');
      const insertIdeaStmt = db.prepare(`
        INSERT INTO idea(a_id, b_id, signal, score, status, note_path, created_at)
        VALUES (?, ?, ?, ?, 'new', NULL, ?)
        RETURNING id
      `);
      const upsertCardStmt = db.prepare(`
        INSERT INTO idea_card(idea_id, title, thesis, evidence_json, local_only, synthesis_mode, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(idea_id) DO UPDATE SET
          title = excluded.title,
          thesis = excluded.thesis,
          evidence_json = excluded.evidence_json,
          local_only = excluded.local_only,
          synthesis_mode = excluded.synthesis_mode,
          updated_at = excluded.updated_at
      `);

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const idea of preparedIdeas) {
          const existing = findExistingIdeaStmt.get(idea.a_id, idea.b_id, idea.signal);
          let ideaId;
          if (existing) {
            updateIdeaStmt.run(idea.score, existing.id);
            ideaId = existing.id;
            idea.status = existing.status;
            idea.note_path = existing.note_path;
            idea.created_at = existing.created_at;
          } else {
            const inserted = insertIdeaStmt.get(idea.a_id, idea.b_id, idea.signal, idea.score, nowIso);
            ideaId = inserted.id;
          }
          idea.id = ideaId;
          upsertCardStmt.run(
            ideaId,
            idea.title,
            idea.thesis,
            JSON.stringify(idea.evidence),
            idea.local_only ? 1 : 0,
            idea.synthesis_mode,
            nowIso,
          );
        }
        db.exec('COMMIT');
      } catch (dbErr) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw dbErr;
      }

      if (writeNotes) {
        const folder = normalizeFolderRel(config?.synapse?.ideas?.folder ?? '30 아이디어');
        validateFolderPath(folder);
        await resolveSafeVaultPath(config.vault_path, folder);
        await assertNoSymlinkSegments(config.vault_path, folder);

        const maxBytes = config?.max_note_bytes ?? 102_400;
        const updateIdeaNotePathStmt = db.prepare('UPDATE idea SET note_path = ? WHERE id = ?');

        for (const idea of preparedIdeas) {
          const slug = slugifyIdeaTitle(idea.title, idea.signal);
          const candidatePath = `${folder}/synapse-idea-${idea.id}-${slug}.md`;
          const notePath = idea.note_path && (idea.note_path === folder || idea.note_path.startsWith(`${folder}/`))
            ? idea.note_path
            : candidatePath;
          try {
            const markdown = buildIdeaNoteMarkdown(idea, todayKst, maxBytes);
            const targetAbs = await resolveSafeVaultPath(config.vault_path, notePath);
            await assertNoSymlinkSegments(config.vault_path, notePath);

            let existingOnDisk = null;
            try {
              existingOnDisk = await readFile(targetAbs, 'utf8');
            } catch (readErr) {
              if (readErr.code !== 'ENOENT') throw readErr;
            }

            if (existingOnDisk !== null) {
              if (existingOnDisk === markdown) {
                if (idea.note_path !== notePath) {
                  updateIdeaNotePathStmt.run(notePath, idea.id);
                  idea.note_path = notePath;
                }
                continue;
              }
              throw codedError('destination_exists', notePath);
            }

            await applyTx({
              vaultRoot: config.vault_path,
              stateRoot: effectiveStateRoot,
              writes: new Map([[notePath, markdown]]),
              expected: new Map([[notePath, null]]),
              validate: async () => {
                const recheckedAbs = await resolveSafeVaultPath(config.vault_path, notePath);
                await assertNoSymlinkSegments(config.vault_path, notePath);
                try {
                  await readFile(recheckedAbs, 'utf8');
                  throw codedError('stale_transaction', notePath);
                } catch (err) {
                  if (err.code !== 'ENOENT') throw err;
                }
              },
            });

            updateIdeaNotePathStmt.run(notePath, idea.id);
            idea.note_path = notePath;
            writtenNotesCount += 1;
          } catch (noteErr) {
            errors.push({
              idea_id: idea.id,
              path: notePath,
              code: noteErr?.code ?? 'write_failed',
            });
          }
        }
      }

      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }

    const durationMs = Math.round(performance.now() - t0);
    recordSynapseRun(db, {
      ts: nowIso,
      kst_date: todayKst,
      command: 'ideas',
      mode: apply ? 'apply' : 'dry_run',
      ok: errors.length === 0 ? 1 : 0,
      duration_ms: durationMs,
      notes_scanned: graph.allNotes.length,
      notes_changed: apply ? writtenNotesCount : 0,
      errors_count: errors.length,
      summary_json: {
        signal: validSignal,
        candidates_considered: candidatesConsidered,
        ideas_count: preparedIdeas.length,
        written_notes_count: writtenNotesCount,
        apply,
        write_notes: writeNotes,
      },
    });

    return {
      mode: apply ? 'apply' : 'dry_run',
      signal: validSignal,
      scanned_notes: graph.allNotes.length,
      candidates_considered: candidatesConsidered,
      ideas_count: preparedIdeas.length,
      written_notes_count: writtenNotesCount,
      ideas: preparedIdeas,
      errors,
      duration_ms: durationMs,
    };
  } finally {
    db.close();
  }
}

export function listSynapseIdeas({ db, status = null, limit = 20 } = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  const validLimit = parseBoundedInt(limit, 1, 100, 20, 'invalid_limit');
  if (!hasTable(db, 'idea')) {
    return { ideas_total: 0, ideas: [] };
  }

  const hasCardTable = hasTable(db, 'idea_card');
  const hasNoteTable = hasTable(db, 'note');
  const cleanStatus = typeof status === 'string' && status.trim() ? status.trim() : null;
  const whereClause = cleanStatus ? 'WHERE i.status = ?' : '';
  const whereParams = cleanStatus ? [cleanStatus] : [];

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS c FROM idea i ${whereClause}`)
    .get(...whereParams);
  const ideasTotal = Number.isFinite(Number(totalRow?.c)) ? Number(totalRow.c) : 0;

  const selectCols = [
    'i.id',
    'i.a_id',
    'i.b_id',
    'i.signal',
    'i.score',
    'i.status',
    'i.note_path',
    'i.created_at',
  ];
  const joins = [];

  if (hasNoteTable) {
    selectCols.push(
      'na.path AS a_path',
      'na.title AS a_title',
      'na.kind AS a_kind',
      'na.primary_topic AS a_topic',
      'na.local_only AS a_local_only',
      'nb.path AS b_path',
      'nb.title AS b_title',
      'nb.kind AS b_kind',
      'nb.primary_topic AS b_topic',
      'nb.local_only AS b_local_only',
    );
    joins.push('LEFT JOIN note na ON na.id = i.a_id', 'LEFT JOIN note nb ON nb.id = i.b_id');
  }
  if (hasCardTable) {
    selectCols.push(
      'ic.title AS card_title',
      'ic.thesis AS card_thesis',
      'ic.evidence_json AS card_evidence_json',
      'ic.local_only AS card_local_only',
      'ic.synthesis_mode AS card_synthesis_mode',
      'ic.updated_at AS card_updated_at',
    );
    joins.push('LEFT JOIN idea_card ic ON ic.idea_id = i.id');
  }

  const rows = db.prepare(`
    SELECT ${selectCols.join(', ')}
    FROM idea i
    ${joins.join('\n    ')}
    ${whereClause}
    ORDER BY i.score DESC, i.id ASC
    LIMIT ?
  `).all(...whereParams, validLimit);

  const ideas = rows.map((row) => {
    let evidence = null;
    if (typeof row.card_evidence_json === 'string' && row.card_evidence_json.trim()) {
      try {
        evidence = JSON.parse(row.card_evidence_json);
      } catch {
        evidence = null;
      }
    }
    return {
      id: row.id,
      a_id: row.a_id,
      b_id: row.b_id,
      a_path: row.a_path ?? null,
      b_path: row.b_path ?? null,
      a_title: row.a_title ?? null,
      b_title: row.b_title ?? null,
      a_kind: row.a_kind ?? null,
      b_kind: row.b_kind ?? null,
      a_topic: row.a_topic ?? null,
      b_topic: row.b_topic ?? null,
      signal: row.signal,
      score: row.score,
      status: row.status,
      local_only: Boolean(row.card_local_only ?? (row.a_local_only || row.b_local_only)),
      title: row.card_title ?? null,
      thesis: row.card_thesis ?? null,
      synthesis_mode: row.card_synthesis_mode ?? null,
      evidence,
      note_path: row.note_path ?? null,
      created_at: row.created_at,
      updated_at: row.card_updated_at ?? null,
    };
  });

  return { ideas_total: ideasTotal, ideas };
}
