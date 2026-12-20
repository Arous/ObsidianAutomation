import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

import { stateRoot as defaultStateRoot } from '../config.js';
import { kstDateString } from '../jev-shadow.js';
import { updateFrontmatter, validateNote } from '../note.js';
import { readNoteFile } from '../note-update.js';
import { resolveSafeVaultPath, validateFolderPath } from '../paths.js';
import { applyTransaction } from '../vault.js';
import { recordSynapseRun } from './activity.js';
import {
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_TIMEOUT_SEC,
  synthesizeFusionCluster,
} from './fusion-synthesizer.js';
import { formatWikilinkTarget } from './linker.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8, int8ToBuffer, quantizeInt8 } from './vectors.js';

export const FUSION_STATUSES = Object.freeze([
  'draft',
  'active',
  'pending_synthesis',
  'evergreen',
  'needs_review',
  'stale',
  'superseded',
  'archived',
]);

export const DEFAULT_FUSION_CONFIG = Object.freeze({
  folder: '30 아이디어/융합',
  min_cos: 0.58,
  max_cos: 0.86,
  max_title_jaccard: 0.45,
  same_product_cos_cap: 0.78,
  min_member_pair_cos: 0.50,
  min_members: 2,
  max_members: 5,
  cluster_dedup_jaccard: 0.50,
  max_note_clusters: 2,
  daily_cap: 3,
  repo_half_life_days: 60,
  paper_half_life_days: 180,
});

const PROVENANCE_START = '<!-- synapse:provenance:start -->';
const PROVENANCE_END = '<!-- synapse:provenance:end -->';
const FLOAT_EPS = 1e-9;
const MAX_EXCERPT_CHARS = 240;

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'using', 'via', 'how', 'your',
  'agent', 'agents', 'ai', 'llm', 'tool', 'tools', 'cli', 'mcp', 'code', 'based', 'open', 'source',
  '에이전트', '기반', '도구', '로컬', '오픈소스', '코딩', '분석', '정리', '설계', '가이드', '사용', '방법', '위한', '대한', '다시',
]);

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

function resolveNowDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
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

function boundText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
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

function computeCentroidBuffer(members) {
  const firstVec = members.find((m) => m.vec && m.vec.length > 0)?.vec;
  if (!firstVec) return null;
  const dim = firstVec.length;
  const acc = new Float64Array(dim);
  let count = 0;
  for (const m of members) {
    if (!m.vec || m.vec.length !== dim) continue;
    for (let i = 0; i < dim; i += 1) {
      acc[i] += m.vec[i];
    }
    count += 1;
  }
  if (count === 0) return null;
  return int8ToBuffer(quantizeInt8(acc));
}

function tokenizeTitle(title) {
  const raw = String(title ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\b20\d{2}[-./]\d{1,2}(?:[-./]\d{1,2})?\b/gu, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  const tokens = new Set();
  for (const part of raw.split(/\s+/u)) {
    if (part.length < 2) continue;
    if (TITLE_STOPWORDS.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

function extractProductPrefix(title) {
  const clean = String(title ?? '').normalize('NFC').trim();
  const split = clean.split(/\s+[—–:]\s+|\s+-\s+/u)[0]?.trim() ?? clean;
  const normalized = split
    .toLowerCase()
    .replace(/\b(?:homepage|home|meet|my|docs|plugin|hooks|mods|20\d{2}[-./]\d{1,2}(?:[-./]\d{1,2})?)\b/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return normalized.length >= 3 ? normalized : '';
}

function jaccardSets(setA, setB) {
  if (!setA?.size || !setB?.size) return 0;
  let intersect = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const item of small) {
    if (large.has(item)) intersect += 1;
  }
  const union = setA.size + setB.size - intersect;
  return union > 0 ? intersect / union : 0;
}

function isNearDuplicatePair(a, b, cos, cfg) {
  if (cos > cfg.max_cos + FLOAT_EPS) return true;
  if (jaccardSets(a.titleTokens, b.titleTokens) >= cfg.max_title_jaccard - FLOAT_EPS) return true;
  if (a.productPrefix && b.productPrefix && cos >= cfg.same_product_cos_cap - FLOAT_EPS) {
    if (a.productPrefix === b.productPrefix) return true;
    const prefixTokensA = new Set(a.productPrefix.split(' ').filter((w) => w.length >= 3));
    const prefixTokensB = new Set(b.productPrefix.split(' ').filter((w) => w.length >= 3));
    if (prefixTokensA.size > 0 && prefixTokensB.size > 0 && jaccardSets(prefixTokensA, prefixTokensB) >= 0.5) {
      return true;
    }
  }
  return false;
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

function resolveFusionConfig(config) {
  const userCfg = config?.synapse?.fusion ?? {};
  return {
    ...DEFAULT_FUSION_CONFIG,
    ...userCfg,
    folder: normalizeFolderRel(userCfg.folder ?? DEFAULT_FUSION_CONFIG.folder),
    min_cos: Number.isFinite(Number(userCfg.min_cos)) ? Number(userCfg.min_cos) : DEFAULT_FUSION_CONFIG.min_cos,
    max_cos: Number.isFinite(Number(userCfg.max_cos)) ? Number(userCfg.max_cos) : DEFAULT_FUSION_CONFIG.max_cos,
    max_title_jaccard: Number.isFinite(Number(userCfg.max_title_jaccard))
      ? Number(userCfg.max_title_jaccard)
      : DEFAULT_FUSION_CONFIG.max_title_jaccard,
    same_product_cos_cap: Number.isFinite(Number(userCfg.same_product_cos_cap))
      ? Number(userCfg.same_product_cos_cap)
      : DEFAULT_FUSION_CONFIG.same_product_cos_cap,
    min_member_pair_cos: Number.isFinite(Number(userCfg.min_member_pair_cos))
      ? Number(userCfg.min_member_pair_cos)
      : DEFAULT_FUSION_CONFIG.min_member_pair_cos,
    min_members: Number.isInteger(userCfg.min_members) && userCfg.min_members >= 2
      ? userCfg.min_members
      : DEFAULT_FUSION_CONFIG.min_members,
    max_members: Number.isInteger(userCfg.max_members) && userCfg.max_members >= 2 && userCfg.max_members <= 8
      ? userCfg.max_members
      : DEFAULT_FUSION_CONFIG.max_members,
    cluster_dedup_jaccard: Number.isFinite(Number(userCfg.cluster_dedup_jaccard))
      ? Number(userCfg.cluster_dedup_jaccard)
      : DEFAULT_FUSION_CONFIG.cluster_dedup_jaccard,
    max_note_clusters: Number.isInteger(userCfg.max_note_clusters) && userCfg.max_note_clusters >= 1
      ? userCfg.max_note_clusters
      : DEFAULT_FUSION_CONFIG.max_note_clusters,
    daily_cap: Number.isInteger(userCfg.daily_cap) && userCfg.daily_cap >= 1
      ? userCfg.daily_cap
      : DEFAULT_FUSION_CONFIG.daily_cap,
  };
}

function computeClusterSignature(members) {
  const sortedIds = members.map((m) => m.id).sort((a, b) => a - b);
  return `sha256:${createHash('sha256').update(sortedIds.join(',')).digest('hex')}`;
}

function computeHalfLifeDays(members, cfg) {
  const hasRepo = members.some((m) => m.kind === 'repo' || Boolean(m.code_url));
  return hasRepo ? cfg.repo_half_life_days : cfg.paper_half_life_days;
}

function addDaysIsoDate(baseDate, days) {
  const target = new Date(baseDate.getTime() + days * 86_400_000);
  return kstDateString(target);
}

function slugifyFusionTitle(title) {
  const cleaned = String(title ?? '')
    .normalize('NFC')
    .replace(/^\[[^\]]+\]\s*/u, '')
    .toLowerCase()
    .replace(/[\\/:?#^\[\]|*`"<>.\s\0-\x1f\x7f]+/gu, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const base = cleaned || 'fusion-bridge';
  let out = '';
  let bytes = 0;
  for (const ch of base) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > 72) break;
    out += ch;
    bytes += chBytes;
  }
  return out.replace(/^-+|-+$/gu, '') || 'fusion-bridge';
}

function computePairCosMatrix(notes) {
  const matrix = new Map();
  for (let i = 0; i < notes.length; i += 1) {
    const a = notes[i];
    for (let j = i + 1; j < notes.length; j += 1) {
      const b = notes[j];
      const cos = cosineWithNorms(a.vec, a.norm, b.vec, b.norm);
      if (cos >= 0.40) {
        matrix.set(`${a.id}:${b.id}`, cos);
      }
    }
  }
  return matrix;
}

function getPairCos(matrix, idA, idB) {
  const key = idA < idB ? `${idA}:${idB}` : `${idB}:${idA}`;
  return matrix.get(key) ?? 0;
}

function loadFusionGraph(db, config) {
  const reviewRoot = normalizeFolderRel(config?.paths?.review ?? '90 검토');
  const notes = db.prepare(`
    SELECT id, path, body_hash, title, kind, primary_topic, summary, local_only,
           synapse_external, classification_locked, code_url, note_vec
    FROM note
    ORDER BY id ASC
  `).all().map((row) => {
    const vec = row.note_vec ? bufferToInt8(row.note_vec) : null;
    const validVec = vec && vec.length > 0 ? vec : null;
    const relPath = normalizeNoteRel(row.path);
    return {
      ...row,
      path: relPath,
      primary_topic: typeof row.primary_topic === 'string' && row.primary_topic.trim()
        ? row.primary_topic.trim()
        : null,
      vec: validVec,
      norm: validVec ? vectorNorm(validVec) : 0,
      titleTokens: tokenizeTitle(row.title),
      productPrefix: extractProductPrefix(row.title),
    };
  });

  const eligible = notes.filter((n) => {
    if (Boolean(n.classification_locked)) return false;
    if (reviewRoot && (n.path === reviewRoot || n.path.startsWith(`${reviewRoot}/`))) return false;
    return Boolean(n.vec);
  });

  const termInfoById = new Map(
    db.prepare('SELECT id, canonical, display, df FROM term').all().map((r) => [r.id, r]),
  );
  const termsByNote = new Map();
  for (const row of db.prepare('SELECT note_id, term_id FROM note_term').all()) {
    let set = termsByNote.get(row.note_id);
    if (!set) { set = new Set(); termsByNote.set(row.note_id, set); }
    set.add(row.term_id);
  }

  const entityInfoById = new Map(
    db.prepare('SELECT id, kind, value FROM entity').all().map((r) => [r.id, r]),
  );
  const entitiesByNote = new Map();
  for (const row of db.prepare('SELECT note_id, entity_id FROM note_entity').all()) {
    let set = entitiesByNote.get(row.note_id);
    if (!set) { set = new Set(); entitiesByNote.set(row.note_id, set); }
    set.add(row.entity_id);
  }

  const rolesByNote = new Map();
  for (const row of db.prepare('SELECT note_id, role FROM chunk').all()) {
    if (!row.role || row.role === 'terms') continue;
    let set = rolesByNote.get(row.note_id);
    if (!set) { set = new Set(); rolesByNote.set(row.note_id, set); }
    set.add(row.role);
  }

  return {
    allNotesCount: notes.length,
    eligible,
    notesById: new Map(eligible.map((n) => [n.id, n])),
    termInfoById,
    termsByNote,
    entityInfoById,
    entitiesByNote,
    rolesByNote,
  };
}

function loadChunksForMembers(db, noteIds) {
  const map = new Map();
  if (!noteIds.length) return map;
  const placeholders = noteIds.map(() => '?').join(',');
  for (const row of db.prepare(`
    SELECT id, note_id, ord, section, role, text
    FROM chunk
    WHERE note_id IN (${placeholders})
    ORDER BY note_id ASC, ord ASC
  `).all(...noteIds)) {
    if (row.role === 'terms') continue;
    let list = map.get(row.note_id);
    if (!list) { list = []; map.set(row.note_id, list); }
    list.push(row);
  }
  return map;
}

function buildClusterEvidence(cluster, chunksByNote, graph) {
  const members = cluster.members;
  const termCounts = new Map();
  const entityCounts = new Map();
  for (const m of members) {
    for (const tid of graph.termsByNote.get(m.id) ?? []) {
      termCounts.set(tid, (termCounts.get(tid) ?? 0) + 1);
    }
    for (const eid of graph.entitiesByNote.get(m.id) ?? []) {
      entityCounts.set(eid, (entityCounts.get(eid) ?? 0) + 1);
    }
  }
  const sharedTerms = [...termCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([tid]) => graph.termInfoById.get(tid)?.display)
    .filter(Boolean);
  const sharedEntities = [...entityCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([eid]) => {
      const ent = graph.entityInfoById.get(eid);
      return ent ? `${ent.kind}:${ent.value}` : null;
    })
    .filter(Boolean);

  const memberEvidence = members.map((m) => {
    const chunks = chunksByNote.get(m.id) ?? [];
    const bestChunk = chunks.find((c) => ['limitation', 'mechanism', 'method', 'result'].includes(c.role))
      ?? chunks[0]
      ?? null;
    return {
      note_id: m.id,
      path: m.path,
      section: bestChunk?.section ?? '_lead',
      role: bestChunk?.role ?? 'general',
      excerpt: boundText(bestChunk?.text ?? m.summary ?? m.title, MAX_EXCERPT_CHARS),
    };
  });

  return {
    shared_terms: sharedTerms,
    shared_entities: sharedEntities,
    members: memberEvidence,
  };
}

function scoreCluster(members, pairCos, graph) {
  let sum = 0;
  let pairs = 0;
  let minCos = Infinity;
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const c = getPairCos(pairCos, members[i].id, members[j].id);
      sum += c;
      pairs += 1;
      if (c < minCos) minCos = c;
    }
  }
  const meanCos = pairs > 0 ? sum / pairs : 0;
  const topics = new Set(members.map((m) => m.primary_topic).filter(Boolean));
  const kinds = new Set(members.map((m) => m.kind).filter(Boolean));

  let sharedEntityPairs = 0;
  let sharedTermPairs = 0;
  for (let i = 0; i < members.length; i += 1) {
    const tA = graph.termsByNote.get(members[i].id);
    const eA = graph.entitiesByNote.get(members[i].id);
    for (let j = i + 1; j < members.length; j += 1) {
      if (computeSharedIds(eA, graph.entitiesByNote.get(members[j].id)).length > 0) sharedEntityPairs += 1;
      if (computeSharedIds(tA, graph.termsByNote.get(members[j].id)).length > 0) sharedTermPairs += 1;
    }
  }

  // Favor multi-topic & multi-kind 3-5 note clusters in the sweet spot.
  const memberBonus = Math.min(3, members.length - 2) * 0.09;
  const topicBonus = Math.min(3, Math.max(0, topics.size - 1)) * 0.04;
  const kindBonus = kinds.size >= 2 ? 0.05 : 0;
  const sharedBonus = Math.min(0.05, sharedEntityPairs * 0.015 + sharedTermPairs * 0.008);
  const score = meanCos + memberBonus + topicBonus + kindBonus + sharedBonus;
  return {
    score: Number(score.toFixed(4)),
    meanCos: Number(meanCos.toFixed(4)),
    minCos: Number((minCos === Infinity ? 0 : minCos).toFixed(4)),
    topics: [...topics].sort(),
    kinds: [...kinds].sort(),
  };
}

export function discoverFusionClusters(db, {
  config = null,
  limit = 10,
} = {}) {
  const cfg = resolveFusionConfig(config);
  const graph = loadFusionGraph(db, config);
  const { eligible, rolesByNote } = graph;
  const pairCos = computePairCosMatrix(eligible);

  let rejectedNearDupPairs = 0;
  const neighborsByNote = new Map();
  const seeds = [];
  const canonParent = new Map(eligible.map((n) => [n.id, n.id]));
  const findCanon = (id) => {
    let cur = id;
    while (canonParent.get(cur) !== cur) {
      const next = canonParent.get(cur);
      canonParent.set(cur, canonParent.get(next));
      cur = next;
    }
    return cur;
  };
  const unionCanon = (idA, idB) => {
    const rA = findCanon(idA);
    const rB = findCanon(idB);
    if (rA !== rB) {
      canonParent.set(Math.max(rA, rB), Math.min(rA, rB));
    }
  };

  for (let i = 0; i < eligible.length; i += 1) {
    const a = eligible[i];
    for (let j = i + 1; j < eligible.length; j += 1) {
      const b = eligible[j];
      const cos = getPairCos(pairCos, a.id, b.id);
      if (cos < cfg.min_member_pair_cos - FLOAT_EPS) continue;

      if (isNearDuplicatePair(a, b, cos, cfg)) {
        rejectedNearDupPairs += 1;
        unionCanon(a.id, b.id);
        continue;
      }

      let nA = neighborsByNote.get(a.id);
      if (!nA) { nA = []; neighborsByNote.set(a.id, nA); }
      nA.push({ note: b, cos });
      let nB = neighborsByNote.get(b.id);
      if (!nB) { nB = []; neighborsByNote.set(b.id, nB); }
      nB.push({ note: a, cos });

      if (a.primary_topic && b.primary_topic && a.primary_topic !== b.primary_topic && cos >= cfg.min_cos - FLOAT_EPS) {
        seeds.push({ a, b, cos });
      }
    }
  }

  seeds.sort((x, y) => y.cos - x.cos || x.a.path.localeCompare(y.a.path) || x.b.path.localeCompare(y.b.path));
  const rawClusters = [];
  const seenSignatures = new Set();

  for (const seed of seeds.slice(0, 400)) {
    const members = [seed.a, seed.b];
    const memberIds = new Set([seed.a.id, seed.b.id]);
    const memberTopics = new Set([seed.a.primary_topic, seed.b.primary_topic].filter(Boolean));
    const memberKinds = new Set([seed.a.kind, seed.b.kind].filter(Boolean));
    const memberRoles = new Set([
      ...(rolesByNote.get(seed.a.id) ?? []),
      ...(rolesByNote.get(seed.b.id) ?? []),
    ]);

    const candPool = new Set();
    for (const m of members) {
      for (const edge of neighborsByNote.get(m.id) ?? []) {
        if (!memberIds.has(edge.note.id)) candPool.add(edge.note.id);
      }
    }

    while (members.length < cfg.max_members) {
      let bestCand = null;
      let bestAvg = -Infinity;

      for (const cid of candPool) {
        if (memberIds.has(cid)) continue;
        const cand = graph.notesById.get(cid);
        if (!cand) continue;

        let ok = true;
        let sumToMembers = 0;
        for (const m of members) {
          const c = getPairCos(pairCos, cand.id, m.id);
          if (c < cfg.min_member_pair_cos - FLOAT_EPS || isNearDuplicatePair(cand, m, c, cfg)) {
            ok = false;
            break;
          }
          sumToMembers += c;
        }
        if (!ok) continue;

        const avgToMembers = sumToMembers / members.length;
        // Require whole-cluster mean cosine >= min_cos after adding cand.
        let totalSum = sumToMembers;
        let totalPairs = members.length;
        for (let x = 0; x < members.length; x += 1) {
          for (let y = x + 1; y < members.length; y += 1) {
            totalSum += getPairCos(pairCos, members[x].id, members[y].id);
            totalPairs += 1;
          }
        }
        if (totalPairs === 0 || (totalSum / totalPairs) < cfg.min_cos - FLOAT_EPS) continue;

        const addsTopic = Boolean(cand.primary_topic && !memberTopics.has(cand.primary_topic));
        const addsKind = Boolean(cand.kind && !memberKinds.has(cand.kind));
        const candRoles = rolesByNote.get(cand.id) ?? new Set();
        let addsRole = false;
        for (const r of candRoles) {
          if (!memberRoles.has(r)) { addsRole = true; break; }
        }
        if (!addsTopic && !addsKind && !addsRole) continue;

        const rank = avgToMembers + (addsTopic ? 0.05 : 0) + (addsKind ? 0.03 : 0);
        if (rank > bestAvg + FLOAT_EPS) {
          bestAvg = rank;
          bestCand = cand;
        }
      }

      if (!bestCand) break;
      members.push(bestCand);
      memberIds.add(bestCand.id);
      if (bestCand.primary_topic) memberTopics.add(bestCand.primary_topic);
      if (bestCand.kind) memberKinds.add(bestCand.kind);
      for (const r of rolesByNote.get(bestCand.id) ?? []) memberRoles.add(r);
      for (const edge of neighborsByNote.get(bestCand.id) ?? []) {
        if (!memberIds.has(edge.note.id)) candPool.add(edge.note.id);
      }
    }

    if (members.length < cfg.min_members) continue;
    const signature = computeClusterSignature(members);
    if (seenSignatures.has(signature)) continue;
    seenSignatures.add(signature);

    const metrics = scoreCluster(members, pairCos, graph);
    const orderedMembers = [...members].sort((a, b) => a.id - b.id);
    rawClusters.push({
      cluster_signature: signature,
      signal: orderedMembers.length >= 3 ? 'cross_topic_bridge_nway' : 'cross_topic_bridge',
      member_count: orderedMembers.length,
      member_ids: new Set(orderedMembers.map((m) => m.id)),
      members: orderedMembers,
      score: metrics.score,
      mean_cos: metrics.meanCos,
      min_cos: metrics.minCos,
      topics: metrics.topics,
      kinds: metrics.kinds,
      local_only: orderedMembers.some((m) => Boolean(m.local_only)),
      half_life_days: computeHalfLifeDays(orderedMembers, cfg),
      centroid_vec: computeCentroidBuffer(orderedMembers),
    });
  }

  rawClusters.sort((x, y) => {
    const diff = y.score - x.score;
    if (Math.abs(diff) > FLOAT_EPS) return diff;
    return y.member_count - x.member_count || x.cluster_signature.localeCompare(y.cluster_signature);
  });

  // Deduplicate overlapping clusters using canonical near-duplicate equivalence classes
  // (Jaccard >= cluster_dedup_jaccard, subset check, and per-canonical-note hub cap).
  const kept = [];
  const keptCanonSets = [];
  const noteClusterCounts = new Map();
  for (const cand of rawClusters) {
    const candCanonIds = new Set(cand.members.map((m) => findCanon(m.id)));
    let dup = false;
    for (const prevCanonIds of keptCanonSets) {
      if (jaccardSets(candCanonIds, prevCanonIds) >= cfg.cluster_dedup_jaccard - FLOAT_EPS) {
        dup = true;
        break;
      }
      let isSubset = true;
      for (const cid of candCanonIds) {
        if (!prevCanonIds.has(cid)) { isSubset = false; break; }
      }
      if (isSubset) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      for (const cid of candCanonIds) {
        if ((noteClusterCounts.get(cid) ?? 0) >= cfg.max_note_clusters) {
          dup = true;
          break;
        }
      }
    }
    if (!dup) {
      kept.push(cand);
      keptCanonSets.push(candCanonIds);
      for (const cid of candCanonIds) {
        noteClusterCounts.set(cid, (noteClusterCounts.get(cid) ?? 0) + 1);
      }
      if (kept.length >= limit * 3) break;
    }
  }

  return {
    cfg,
    graph,
    scanned_notes: graph.allNotesCount,
    eligible_notes: eligible.length,
    rejected_near_dup_pairs: rejectedNearDupPairs,
    clusters_considered: kept.length,
    clusters: kept.slice(0, limit),
  };
}

function getTodaySynthesizedCount(db, todayKst) {
  if (!hasTable(db, 'fusion_event')) return 0;
  const rows = db.prepare(`SELECT ts FROM fusion_event WHERE kind = 'synthesized'`).all();
  let count = 0;
  for (const r of rows) {
    const dt = new Date(r.ts);
    if (Number.isFinite(dt.getTime()) && kstDateString(dt) === todayKst) count += 1;
  }
  return count;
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

export function renderFusionNoteMarkdown({
  fusionId,
  cluster,
  synthesis,
  todayKst,
  nextReviewDue,
  maxBytes = 102_400,
}) {
  const content = synthesis.content;
  const roleByPath = new Map((content.role_matrix ?? []).map((r) => [normalizeNoteRel(r.path), r]));
  const sourcesMeta = cluster.members.map((m) => ({
    path: m.path,
    role: roleByPath.get(m.path)?.role ?? m.kind ?? 'note',
    body_hash: String(m.body_hash ?? '').slice(0, 16),
    topic: m.primary_topic ?? null,
  }));

  const fm = YAML.stringify({
    type: 'fusion-bridge',
    fusion_id: fusionId,
    cluster_signature: cluster.cluster_signature,
    signal: cluster.signal,
    member_count: cluster.member_count,
    topics: cluster.topics,
    status: 'active',
    score: cluster.score,
    freshness_score: 1.0,
    half_life_days: cluster.half_life_days,
    local_only: Boolean(cluster.local_only),
    generated_by: synthesis.synthesizer,
    ...(synthesis.reasoning_effort ? { reasoning_effort: synthesis.reasoning_effort } : {}),
    created: todayKst,
    last_verified_at: todayKst,
    next_review_due: nextReviewDue,
    sources: sourcesMeta,
  }, { lineWidth: 0 }).trimEnd();

  const roleRows = cluster.members.map((m) => {
    const r = roleByPath.get(m.path);
    const link = formatWikilinkTarget(m.path);
    const roleLabel = r?.role ?? (m.kind || 'note');
    const contrib = r?.contribution ?? boundText(m.summary || m.title, 200);
    return `| ${link} | ${m.primary_topic ?? '미분류'} | ${roleLabel} | ${contrib.replaceAll('|', '\\|')} |`;
  });

  const stepLines = (content.fusion_steps ?? []).map((step, i) => `${i + 1}. ${step}`);
  const citeLines = (content.citations ?? []).map((c) => (
    `- ${formatWikilinkTarget(c.path)} (\`${c.section}\`)${c.quote ? `: "${boundText(c.quote, 180)}"` : ''}`
  ));

  const lines = [
    `---`,
    fm,
    `---`,
    `# ${content.title}`,
    '',
    '## 융합 핵심 가설',
    content.thesis,
    '',
    '## 참여 노트별 역할 분담',
    '| 노트 | 주제 | 융합 내 역할 | 핵심 기여 |',
    '| --- | --- | --- | --- |',
    ...roleRows,
    '',
    '## 구체적 융합 방법',
    ...stepLines,
    '',
    '## 충돌·트레이드오프 및 한계',
    content.tradeoffs,
    '',
    '## 즉시 검증 가능한 최소 실험 (MVE)',
    content.mve,
    '',
    PROVENANCE_START,
    '### 출처 및 유지보수 메타데이터 (자동 관리 구역)',
    `- 상태: \`active\` · Freshness: \`1.00\` · 반감기: \`${cluster.half_life_days}일\` · 재검토 예정: \`${nextReviewDue}\``,
    `- 합성 엔진: \`${synthesis.synthesizer}\` · 평균 코사인: \`${cluster.mean_cos}\` · 최소 페어 코사인: \`${cluster.min_cos}\``,
    ...citeLines,
    PROVENANCE_END,
    '',
    '## 사람 검토 메모 & 실험 결과',
    '<!-- 이 구역의 사용자 편집 내용은 자동 갱신 시 절대 덮어쓰지 않습니다. -->',
    '',
  ];

  const markdown = lines.join('\n');
  validateNote(markdown, { maxBytes });
  return markdown;
}

async function appendFusionBacklinkToSource({
  vaultRoot,
  stateRoot,
  sourcePath,
  fusionWikilink,
  maxBytes,
  applyTx,
}) {
  const filePath = await resolveSafeVaultPath(vaultRoot, sourcePath);
  await assertNoSymlinkSegments(vaultRoot, sourcePath);
  const rawText = await readNoteFile(filePath);
  const parsed = validateNote(rawText, { maxBytes });
  if (parsed.data?.classification_locked === true || parsed.data?.classification_locked === 'true') {
    return { updated: false, reason: 'classification_locked' };
  }

  const existingRaw = parsed.data?.synapse_fusions;
  const existing = Array.isArray(existingRaw)
    ? existingRaw.filter((item) => typeof item === 'string' && item.trim())
    : (typeof existingRaw === 'string' && existingRaw.trim() ? [existingRaw.trim()] : []);

  if (existing.includes(fusionWikilink)) {
    return { updated: false, reason: 'already_present' };
  }

  const nextFusions = [...existing, fusionWikilink];
  const patchedText = updateFrontmatter(rawText, { synapse_fusions: nextFusions });

  await applyTx({
    vaultRoot,
    stateRoot,
    writes: new Map([[sourcePath, patchedText]]),
    expected: new Map([[sourcePath, rawText]]),
    validate: async () => {
      const checkPath = await resolveSafeVaultPath(vaultRoot, sourcePath);
      await assertNoSymlinkSegments(vaultRoot, sourcePath);
      const currentText = await readNoteFile(checkPath);
      if (currentText !== rawText) {
        throw codedError('stale_transaction', sourcePath);
      }
    },
  });

  return { updated: true, reason: 'appended' };
}

export async function runFusionDiscovery({
  config = null,
  stateRoot = null,
  dbPath = null,
  limit = 10,
  dailyCap = null,
  apply = false,
  writeNotes = false,
  noAgy = false,
  allowLocalLlm = false,
  agyBin = 'agy',
  model = DEFAULT_AGY_MODEL,
  effort = DEFAULT_AGY_EFFORT,
  timeoutSec = DEFAULT_AGY_TIMEOUT_SEC,
  execFileImpl = null,
  fetchImpl = globalThis.fetch,
  applyTx = applyTransaction,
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
  if (apply && writeNotes && !config?.vault_path) {
    throw codedError('vault_path_missing', 'config.vault_path is required when writeNotes=true');
  }

  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());
  const validNow = resolveNowDate(now);
  const nowIso = validNow.toISOString();
  const todayKst = kstDateString(validNow);

  const db = openSynapseDb(targetDbPath);
  try {
    const discovery = discoverFusionClusters(db, { config, limit });
    const cfg = discovery.cfg;
    const cap = Number.isInteger(dailyCap) && dailyCap >= 1 ? dailyCap : cfg.daily_cap;
    const usedBefore = getTodaySynthesizedCount(db, todayKst);
    let remainingBudget = Math.max(0, cap - usedBefore);

    const neededNoteIds = [];
    const seenIds = new Set();
    for (const c of discovery.clusters) {
      for (const m of c.members) {
        if (!seenIds.has(m.id)) {
          seenIds.add(m.id);
          neededNoteIds.push(m.id);
        }
      }
    }
    const chunksByNote = loadChunksForMembers(db, neededNoteIds);
    const findExistingStmt = db.prepare('SELECT id, status, note_path, synthesizer FROM fusion WHERE cluster_signature = ?');

    const results = [];
    const errors = [];
    let writtenNotesCount = 0;
    let backlinksUpdatedCount = 0;
    let synthesizedCount = 0;
    let pendingCount = 0;
    let deferredByCapCount = 0;

    if (apply && writeNotes) {
      validateFolderPath(cfg.folder);
      await resolveSafeVaultPath(config.vault_path, cfg.folder);
      await assertNoSymlinkSegments(config.vault_path, cfg.folder);
    }

    for (const cluster of discovery.clusters) {
      const evidence = buildClusterEvidence(cluster, chunksByNote, discovery.graph);
      const existing = findExistingStmt.get(cluster.cluster_signature);
      const nextReviewDue = addDaysIsoDate(validNow, cluster.half_life_days);

      let synthesis;
      let status;
      let deferredReason = null;

      if (existing && existing.status === 'active' && existing.note_path) {
        results.push({
          fusion_id: existing.id,
          cluster_signature: cluster.cluster_signature,
          status: existing.status,
          signal: cluster.signal,
          member_count: cluster.member_count,
          score: cluster.score,
          mean_cos: cluster.mean_cos,
          topics: cluster.topics,
          local_only: cluster.local_only,
          half_life_days: cluster.half_life_days,
          synthesizer: existing.synthesizer,
          note_path: existing.note_path,
          skipped: 'already_active',
          members: cluster.members.map((m) => ({
            id: m.id,
            path: m.local_only ? '(local_only)' : m.path,
            title: m.local_only ? '(local_only)' : m.title,
            kind: m.kind,
            primary_topic: m.primary_topic,
          })),
        });
        continue;
      }

      if (remainingBudget <= 0) {
        synthesis = { outcome: 'pending_synthesis', reason: 'daily_cap_reached', synthesizer: 'pending_synthesis' };
        status = 'pending_synthesis';
        deferredReason = 'daily_cap_reached';
        deferredByCapCount += 1;
        pendingCount += 1;
      } else if (!apply) {
        synthesis = await synthesizeFusionCluster(cluster, evidence, {
          config,
          stateRoot: effectiveStateRoot,
          db: null,
          noAgy: true,
          allowLocalLlm: false,
          now: validNow,
        });
        status = 'draft';
      } else {
        synthesis = await synthesizeFusionCluster(cluster, evidence, {
          config,
          stateRoot: effectiveStateRoot,
          db,
          noAgy,
          allowLocalLlm,
          agyBin,
          model,
          effort,
          timeoutSec,
          execFileImpl,
          fetchImpl,
          now: validNow,
        });
        if (synthesis.outcome === 'synthesized') {
          status = 'active';
          remainingBudget -= 1;
          synthesizedCount += 1;
        } else {
          status = 'pending_synthesis';
          deferredReason = synthesis.reason ?? 'synthesis_failed';
          pendingCount += 1;
        }
      }

      let fusionId = existing?.id ?? null;
      let notePath = existing?.note_path ?? null;
      const roleByPath = new Map((synthesis.content?.role_matrix ?? []).map((r) => [normalizeNoteRel(r.path), r.role]));

      if (apply) {
        db.exec('BEGIN IMMEDIATE');
        try {
          if (existing) {
            db.prepare(`
              UPDATE fusion
              SET status = ?, signal = ?, member_count = ?, score = ?, half_life_days = ?,
                  centroid_vec = ?, synthesizer = ?, last_verified_at = ?, next_review_due = ?
              WHERE id = ?
            `).run(
              status,
              cluster.signal,
              cluster.member_count,
              cluster.score,
              cluster.half_life_days,
              cluster.centroid_vec,
              synthesis.synthesizer,
              nowIso,
              nextReviewDue,
              existing.id,
            );
            fusionId = existing.id;
          } else {
            const inserted = db.prepare(`
              INSERT INTO fusion(
                cluster_signature, status, signal, member_count, score,
                freshness_score, half_life_days, centroid_vec, note_path,
                synthesizer, created_at, last_verified_at, next_review_due
              )
              VALUES (?, ?, ?, ?, ?, 1.0, ?, ?, NULL, ?, ?, ?, ?)
              RETURNING id
            `).get(
              cluster.cluster_signature,
              status,
              cluster.signal,
              cluster.member_count,
              cluster.score,
              cluster.half_life_days,
              cluster.centroid_vec,
              synthesis.synthesizer,
              nowIso,
              nowIso,
              nextReviewDue,
            );
            fusionId = inserted.id;
            db.prepare(`INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, 'created', ?)`)
              .run(fusionId, nowIso, JSON.stringify({ signal: cluster.signal, member_count: cluster.member_count }));
          }

          const upsertMemberStmt = db.prepare(`
            INSERT INTO fusion_member(fusion_id, note_id, role_label, source_path, source_body_hash, source_vec_hash)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(fusion_id, note_id) DO UPDATE SET
              role_label = excluded.role_label,
              source_path = excluded.source_path,
              source_body_hash = excluded.source_body_hash,
              source_vec_hash = excluded.source_vec_hash
          `);
          for (const m of cluster.members) {
            const vecHash = m.vec ? createHash('sha256').update(Buffer.from(m.vec.buffer, m.vec.byteOffset, m.vec.byteLength)).digest('hex').slice(0, 16) : null;
            upsertMemberStmt.run(
              fusionId,
              m.id,
              roleByPath.get(m.path) ?? m.kind ?? 'note',
              m.path,
              m.body_hash,
              vecHash,
            );
          }

          if (synthesis.outcome === 'synthesized') {
            db.prepare(`INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, 'synthesized', ?)`)
              .run(fusionId, nowIso, JSON.stringify({ synthesizer: synthesis.synthesizer }));
          } else {
            db.prepare(`INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, 'synthesis_deferred', ?)`)
              .run(fusionId, nowIso, JSON.stringify({ reason: deferredReason }));
          }
          db.exec('COMMIT');
        } catch (dbErr) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw dbErr;
        }

        if (writeNotes && synthesis.outcome === 'synthesized') {
          const maxBytes = config?.max_note_bytes ?? 102_400;
          const slug = slugifyFusionTitle(synthesis.content.title);
          const candidatePath = notePath && notePath.startsWith(`${cfg.folder}/`)
            ? notePath
            : `${cfg.folder}/fusion-${fusionId}-${slug}.md`;

          try {
            const markdown = renderFusionNoteMarkdown({
              fusionId,
              cluster,
              synthesis,
              todayKst,
              nextReviewDue,
              maxBytes,
            });
            const targetAbs = await resolveSafeVaultPath(config.vault_path, candidatePath);
            await assertNoSymlinkSegments(config.vault_path, candidatePath);

            let existingOnDisk = null;
            try {
              existingOnDisk = await readFile(targetAbs, 'utf8');
            } catch (readErr) {
              if (readErr.code !== 'ENOENT') throw readErr;
            }

            if (existingOnDisk !== null) {
              if (existingOnDisk !== markdown) {
                throw codedError('destination_exists', candidatePath);
              }
              notePath = candidatePath;
            } else {
              await applyTx({
                vaultRoot: config.vault_path,
                stateRoot: effectiveStateRoot,
                writes: new Map([[candidatePath, markdown]]),
                expected: new Map([[candidatePath, null]]),
                validate: async () => {
                  const rechecked = await resolveSafeVaultPath(config.vault_path, candidatePath);
                  await assertNoSymlinkSegments(config.vault_path, candidatePath);
                  try {
                    await readFile(rechecked, 'utf8');
                    throw codedError('stale_transaction', candidatePath);
                  } catch (err) {
                    if (err.code !== 'ENOENT') throw err;
                  }
                },
              });
              notePath = candidatePath;
              writtenNotesCount += 1;
            }

            db.prepare('UPDATE fusion SET note_path = ? WHERE id = ?').run(notePath, fusionId);
            db.prepare(`INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, 'note_written', ?)`)
              .run(fusionId, nowIso, JSON.stringify({ note_path: notePath }));

            const fusionWikilink = formatWikilinkTarget(notePath);
            for (const m of cluster.members) {
              try {
                const bl = await appendFusionBacklinkToSource({
                  vaultRoot: config.vault_path,
                  stateRoot: effectiveStateRoot,
                  sourcePath: m.path,
                  fusionWikilink,
                  maxBytes,
                  applyTx,
                });
                if (bl.updated) backlinksUpdatedCount += 1;
              } catch (blErr) {
                errors.push({
                  fusion_id: fusionId,
                  path: m.path,
                  code: blErr?.code ?? 'backlink_failed',
                });
              }
            }
          } catch (noteErr) {
            errors.push({
              fusion_id: fusionId,
              path: candidatePath,
              code: noteErr?.code ?? 'write_failed',
            });
          }
        }
      }

      results.push({
        fusion_id: fusionId,
        cluster_signature: cluster.cluster_signature,
        status,
        signal: cluster.signal,
        member_count: cluster.member_count,
        score: cluster.score,
        mean_cos: cluster.mean_cos,
        min_cos: cluster.min_cos,
        topics: cluster.topics,
        local_only: cluster.local_only,
        half_life_days: cluster.half_life_days,
        synthesizer: synthesis.synthesizer,
        ...(deferredReason ? { deferred_reason: deferredReason } : {}),
        ...(synthesis.privacy_reason ? { privacy_reason: synthesis.privacy_reason } : {}),
        title: cluster.local_only ? '(local_only)' : (synthesis.content?.title ?? null),
        note_path: notePath,
        members: cluster.members.map((m) => ({
          id: m.id,
          path: m.local_only ? '(local_only)' : m.path,
          title: m.local_only ? '(local_only)' : m.title,
          kind: m.kind,
          primary_topic: m.primary_topic,
        })),
      });
    }

    if (apply) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }

    const durationMs = Math.round(performance.now() - t0);
    recordSynapseRun(db, {
      ts: nowIso,
      kst_date: todayKst,
      command: 'fusion',
      mode: apply ? 'apply' : 'dry_run',
      ok: errors.length === 0 ? 1 : 0,
      duration_ms: durationMs,
      notes_scanned: discovery.scanned_notes,
      notes_changed: apply ? writtenNotesCount : 0,
      errors_count: errors.length,
      summary_json: {
        eligible_notes: discovery.eligible_notes,
        rejected_near_dup_pairs: discovery.rejected_near_dup_pairs,
        clusters_considered: discovery.clusters_considered,
        fusions_count: results.length,
        synthesized_count: synthesizedCount,
        pending_count: pendingCount,
        deferred_by_daily_cap: deferredByCapCount,
        written_notes_count: writtenNotesCount,
        backlinks_updated_count: backlinksUpdatedCount,
        daily_cap: cap,
        daily_used_before: usedBefore,
        apply,
        write_notes: writeNotes,
      },
    });

    return {
      mode: apply ? 'apply' : 'dry_run',
      folder: cfg.folder,
      scanned_notes: discovery.scanned_notes,
      eligible_notes: discovery.eligible_notes,
      rejected_near_dup_pairs: discovery.rejected_near_dup_pairs,
      clusters_considered: discovery.clusters_considered,
      fusions_count: results.length,
      synthesized_count: synthesizedCount,
      pending_count: pendingCount,
      deferred_by_daily_cap: deferredByCapCount,
      written_notes_count: writtenNotesCount,
      backlinks_updated_count: backlinksUpdatedCount,
      daily_cap: cap,
      daily_used_before: usedBefore,
      fusions: results,
      errors,
      duration_ms: durationMs,
    };
  } finally {
    db.close();
  }
}

export function listFusions({
  config = null,
  stateRoot = null,
  dbPath = null,
  status = 'all',
  limit = 20,
} = {}) {
  const targetDbPath = dbPath ?? config?.synapse?.db_path ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);
  if (!targetDbPath || (targetDbPath !== ':memory:' && !existsSync(targetDbPath))) {
    throw codedError(
      'synapse_db_missing',
      targetDbPath ? `Run "obsidian-automation synapse index" first (${targetDbPath})` : 'synapse.db path is not configured',
    );
  }
  const cleanStatus = typeof status === 'string' && status.trim() ? status.trim() : 'all';
  if (cleanStatus !== 'all' && !FUSION_STATUSES.includes(cleanStatus)) {
    throw codedError('invalid_status', `unsupported fusion status: ${cleanStatus}`);
  }
  const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 20;

  const db = openSynapseDb(targetDbPath, { readOnly: true });
  try {
    if (!hasTable(db, 'fusion')) {
      return { fusions_total: 0, fusions: [] };
    }
    const whereClause = cleanStatus === 'all' ? '' : 'WHERE status = ?';
    const params = cleanStatus === 'all' ? [] : [cleanStatus];
    const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM fusion ${whereClause}`).get(...params)?.c ?? 0);
    const rows = db.prepare(`
      SELECT id, cluster_signature, status, signal, member_count, score,
             freshness_score, half_life_days, note_path, synthesizer,
             created_at, last_verified_at, next_review_due
      FROM fusion
      ${whereClause}
      ORDER BY score DESC, id ASC
      LIMIT ?
    `).all(...params, safeLimit);

    const memberStmt = hasTable(db, 'fusion_member')
      ? db.prepare(`
          SELECT fm.note_id, fm.role_label, fm.source_path, fm.source_body_hash, n.local_only, n.primary_topic
          FROM fusion_member fm
          LEFT JOIN note n ON n.id = fm.note_id
          WHERE fm.fusion_id = ?
          ORDER BY fm.note_id ASC
        `)
      : null;

    const fusions = rows.map((row) => {
      const members = memberStmt ? memberStmt.all(row.id) : [];
      const isLocal = members.some((m) => Boolean(m.local_only));
      return {
        ...row,
        local_only: isLocal,
        members: members.map((m) => ({
          note_id: m.note_id,
          role_label: m.role_label,
          source_path: m.local_only ? '(local_only)' : m.source_path,
          source_body_hash: m.source_body_hash,
          primary_topic: m.primary_topic ?? null,
        })),
      };
    });

    return { fusions_total: total, fusions };
  } finally {
    db.close();
  }
}
