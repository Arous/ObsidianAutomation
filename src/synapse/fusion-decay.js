import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { stateRoot as defaultStateRoot } from '../config.js';
import { kstDateString } from '../jev-shadow.js';
import { updateFrontmatter, validateNote } from '../note.js';
import { readNoteFile } from '../note-update.js';
import { resolveSafeVaultPath } from '../paths.js';
import { applyTransaction } from '../vault.js';
import { recordSynapseRun } from './activity.js';
import { formatWikilinkTarget } from './linker.js';
import { DEFAULT_DENY_PATHS, isDenyPath } from './policy.js';
import { openSynapseDb } from './schema.js';
import { bufferToInt8, cosineInt8, int8ToBuffer, quantizeInt8 } from './vectors.js';

export const PROVENANCE_START = '<!-- synapse:provenance:start -->';
export const PROVENANCE_END = '<!-- synapse:provenance:end -->';

export const DEFAULT_DECAY_CONFIG = Object.freeze({
  repo_half_life_days: 60,
  paper_half_life_days: 180,
  embedding_shift_threshold: 0.05,
  challenger_cos_min: 0.72,
  challenger_max_cos: 0.86,
  challenger_max_title_jaccard: 0.45,
  challenger_same_product_cos_cap: 0.78,
  arxiv_revision_penalty: 0.20,
  fresh_threshold: 0.70,
  stale_threshold: 0.40,
  archive_proposal_days: 90,
  auto_delete: false,
});

const AUDIT_ELIGIBLE_STATUSES = new Set([
  'active',
  'aging',
  'evergreen',
  'needs_review',
  'stale',
]);

const CHALLENGER_ELIGIBLE_STATUSES = new Set([
  'active',
  'aging',
  'evergreen',
]);

const FLOAT_EPS = 1e-9;
const MS_PER_DAY = 86_400_000;
const REDACTED = '(local_only)';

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

function stripMdExt(value) {
  return normalizeNoteRel(value).replace(/\.md$/iu, '');
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function computeVecHash(int8Vec) {
  if (!int8Vec || int8Vec.length === 0) return null;
  return createHash('sha256')
    .update(Buffer.from(int8Vec.buffer, int8Vec.byteOffset, int8Vec.byteLength))
    .digest('hex')
    .slice(0, 16);
}

function computeCentroidFromVecs(vecs) {
  const valid = vecs.filter((v) => v && v.length > 0);
  if (valid.length === 0) return null;
  const dim = valid[0].length;
  const acc = new Float64Array(dim);
  let count = 0;
  for (const vec of valid) {
    if (vec.length !== dim) continue;
    for (let i = 0; i < dim; i += 1) acc[i] += vec[i];
    count += 1;
  }
  if (count === 0) return null;
  return quantizeInt8(acc);
}

function addDaysIsoDate(baseDate, days) {
  return kstDateString(new Date(baseDate.getTime() + days * MS_PER_DAY));
}

function resolveDbPath(config, stateRoot, dbPath) {
  return dbPath
    ?? config?.synapse?.db_path
    ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);
}

function resolveDecayConfig(config) {
  const userDecay = config?.synapse?.decay ?? {};
  const userFusion = config?.synapse?.fusion ?? {};
  return {
    ...DEFAULT_DECAY_CONFIG,
    ...userDecay,
    repo_half_life_days: Number.isFinite(Number(userDecay.repo_half_life_days ?? userFusion.repo_half_life_days))
      ? Number(userDecay.repo_half_life_days ?? userFusion.repo_half_life_days)
      : DEFAULT_DECAY_CONFIG.repo_half_life_days,
    paper_half_life_days: Number.isFinite(Number(userDecay.paper_half_life_days ?? userFusion.paper_half_life_days))
      ? Number(userDecay.paper_half_life_days ?? userFusion.paper_half_life_days)
      : DEFAULT_DECAY_CONFIG.paper_half_life_days,
    embedding_shift_threshold: Number.isFinite(Number(userDecay.embedding_shift_threshold))
      ? Number(userDecay.embedding_shift_threshold)
      : DEFAULT_DECAY_CONFIG.embedding_shift_threshold,
    challenger_cos_min: Number.isFinite(Number(userDecay.challenger_cos_min))
      ? Number(userDecay.challenger_cos_min)
      : DEFAULT_DECAY_CONFIG.challenger_cos_min,
    challenger_max_cos: Number.isFinite(Number(userDecay.challenger_max_cos ?? userFusion.max_cos))
      ? Number(userDecay.challenger_max_cos ?? userFusion.max_cos)
      : DEFAULT_DECAY_CONFIG.challenger_max_cos,
    challenger_max_title_jaccard: Number.isFinite(Number(userDecay.challenger_max_title_jaccard ?? userFusion.max_title_jaccard))
      ? Number(userDecay.challenger_max_title_jaccard ?? userFusion.max_title_jaccard)
      : DEFAULT_DECAY_CONFIG.challenger_max_title_jaccard,
    challenger_same_product_cos_cap: Number.isFinite(Number(userDecay.challenger_same_product_cos_cap ?? userFusion.same_product_cos_cap))
      ? Number(userDecay.challenger_same_product_cos_cap ?? userFusion.same_product_cos_cap)
      : DEFAULT_DECAY_CONFIG.challenger_same_product_cos_cap,
    arxiv_revision_penalty: Number.isFinite(Number(userDecay.arxiv_revision_penalty))
      ? Number(userDecay.arxiv_revision_penalty)
      : DEFAULT_DECAY_CONFIG.arxiv_revision_penalty,
    fresh_threshold: Number.isFinite(Number(userDecay.fresh_threshold))
      ? Number(userDecay.fresh_threshold)
      : DEFAULT_DECAY_CONFIG.fresh_threshold,
    stale_threshold: Number.isFinite(Number(userDecay.stale_threshold))
      ? Number(userDecay.stale_threshold)
      : DEFAULT_DECAY_CONFIG.stale_threshold,
    archive_proposal_days: Number.isFinite(Number(userDecay.archive_proposal_days))
      ? Number(userDecay.archive_proposal_days)
      : DEFAULT_DECAY_CONFIG.archive_proposal_days,
    auto_delete: false,
  };
}

function collectDenyPaths(config) {
  const roots = [...DEFAULT_DENY_PATHS];
  if (Array.isArray(config?.synapse?.external_judge?.deny_paths)) {
    for (const p of config.synapse.external_judge.deny_paths) {
      if (typeof p === 'string' && p.trim()) roots.push(p.trim());
    }
  }
  if (Array.isArray(config?.local_only_folders)) {
    for (const p of config.local_only_folders) {
      if (typeof p === 'string' && p.trim()) roots.push(p.trim());
    }
  }
  return roots;
}

function isSensitiveNote(note, denyPaths) {
  if (!note) return false;
  if (Boolean(note.local_only)) return true;
  if (note.path && isDenyPath(note.path, denyPaths)) return true;
  if (note.source_path && isDenyPath(note.source_path, denyPaths)) return true;
  return false;
}

function isFusionSensitive(fusion, memberInfos, denyPaths) {
  if (fusion?.note_path && isDenyPath(fusion.note_path, denyPaths)) return true;
  return memberInfos.some((m) => isSensitiveNote(m, denyPaths));
}

function tokenizeTitle(title) {
  const raw = String(title ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\b20\d{2}[-./]\d{1,2}(?:[-./]\d{1,2})?\b/gu, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  const tokens = new Set();
  for (const part of raw.split(/\s+/u)) {
    if (part.length < 2 || TITLE_STOPWORDS.has(part)) continue;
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

function isNearDuplicateCandidate(cand, member, cos, cfg) {
  if (cos > cfg.challenger_max_cos + FLOAT_EPS) return true;
  if (jaccardSets(cand.titleTokens, member.titleTokens) >= cfg.challenger_max_title_jaccard - FLOAT_EPS) return true;
  if (cand.productPrefix && member.productPrefix && cos >= cfg.challenger_same_product_cos_cap - FLOAT_EPS) {
    if (cand.productPrefix === member.productPrefix) return true;
    const prefixTokensA = new Set(cand.productPrefix.split(' ').filter((w) => w.length >= 3));
    const prefixTokensB = new Set(member.productPrefix.split(' ').filter((w) => w.length >= 3));
    if (prefixTokensA.size > 0 && prefixTokensB.size > 0 && jaccardSets(prefixTokensA, prefixTokensB) >= 0.5) {
      return true;
    }
  }
  return false;
}

function roundFreshness(value) {
  return Number(Math.max(0, Math.min(1, value)).toFixed(4));
}

function safeParseJson(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function resolveHalfLifeDays(members, fallbackHalfLifeDays = null, cfg = DEFAULT_DECAY_CONFIG) {
  if (Array.isArray(members) && members.length > 0) {
    return members.some((m) => m?.kind === 'repo')
      ? cfg.repo_half_life_days
      : cfg.paper_half_life_days;
  }
  return Number(fallbackHalfLifeDays) === cfg.repo_half_life_days
    ? cfg.repo_half_life_days
    : cfg.paper_half_life_days;
}

export function countUnverifiedArxivRevisions(events, lastVerifiedAt) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  const verifiedMs = Date.parse(lastVerifiedAt ?? '');
  let count = 0;
  for (const ev of events) {
    if (ev?.kind !== 'arxiv_revision') continue;
    const detail = typeof ev.detail_json === 'string' ? safeParseJson(ev.detail_json) : ev.detail_json;
    if (detail?.verified === true) continue;
    const evMs = Date.parse(ev.ts ?? '');
    if (Number.isFinite(verifiedMs) && Number.isFinite(evMs)) {
      if (evMs > verifiedMs) count += 1;
    } else {
      count += 1;
    }
  }
  return count;
}

export function computeFusionFreshness(fusion, {
  members = [],
  events = [],
  now = () => new Date(),
  config = null,
} = {}) {
  const cfg = config?.repo_half_life_days !== undefined ? config : resolveDecayConfig(config);
  const nowDate = resolveNowDate(now);
  const lastVerifiedMs = Date.parse(fusion?.last_verified_at ?? fusion?.created_at ?? '');
  const ageDays = Number.isFinite(lastVerifiedMs)
    ? Math.max(0, (nowDate.getTime() - lastVerifiedMs) / MS_PER_DAY)
    : 0;
  const halfLifeDays = resolveHalfLifeDays(members, fusion?.half_life_days, cfg);
  const unverifiedRevisions = countUnverifiedArxivRevisions(events, fusion?.last_verified_at);

  if (fusion?.status === 'evergreen') {
    return {
      freshness: 1.0,
      base_freshness: 1.0,
      tier: 'evergreen',
      age_days: Number(ageDays.toFixed(2)),
      half_life_days: halfLifeDays,
      unverified_arxiv_revisions: unverifiedRevisions,
      revision_penalty: 0,
      archive_proposed: false,
    };
  }

  const baseFreshness = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
  const revisionPenalty = unverifiedRevisions * cfg.arxiv_revision_penalty;
  const freshness = roundFreshness(baseFreshness - revisionPenalty);

  let tier = 'fresh';
  if (freshness < cfg.stale_threshold - FLOAT_EPS) {
    tier = 'stale';
  } else if (freshness < cfg.fresh_threshold - FLOAT_EPS) {
    tier = 'aging';
  }

  const isArchived = fusion?.status === 'archived';
  const archiveProposed = !isArchived
    && (tier === 'stale' || fusion?.status === 'stale')
    && ageDays >= cfg.archive_proposal_days - FLOAT_EPS;

  return {
    freshness,
    base_freshness: roundFreshness(baseFreshness),
    tier,
    age_days: Number(ageDays.toFixed(2)),
    half_life_days: halfLifeDays,
    unverified_arxiv_revisions: unverifiedRevisions,
    revision_penalty: Number(revisionPenalty.toFixed(4)),
    archive_proposed: archiveProposed,
  };
}

export function replaceProvenanceBlock(text, newInnerContent) {
  const startIdx = text.indexOf(PROVENANCE_START);
  if (startIdx === -1) {
    return { updated: false, sentinelFound: false, text };
  }
  const searchFrom = startIdx + PROVENANCE_START.length;
  const endIdx = text.indexOf(PROVENANCE_END, searchFrom);
  if (endIdx === -1) {
    return { updated: false, sentinelFound: false, text };
  }
  const inner = String(newInnerContent ?? '').replace(/^\n+|\n+$/gu, '');
  const replacement = `${PROVENANCE_START}\n${inner}\n${PROVENANCE_END}`;
  const updatedText = `${text.slice(0, startIdx)}${replacement}${text.slice(endIdx + PROVENANCE_END.length)}`;
  return {
    updated: updatedText !== text,
    sentinelFound: true,
    text: updatedText,
  };
}

export function healProvenanceWikilink(text, oldPath, newPath) {
  const startIdx = text.indexOf(PROVENANCE_START);
  if (startIdx === -1) {
    return { updated: false, sentinelFound: false, text };
  }
  const searchFrom = startIdx + PROVENANCE_START.length;
  const endIdx = text.indexOf(PROVENANCE_END, searchFrom);
  if (endIdx === -1) {
    return { updated: false, sentinelFound: false, text };
  }

  const oldStem = stripMdExt(oldPath);
  const newStem = stripMdExt(newPath);
  if (!oldStem || !newStem || oldStem === newStem) {
    return { updated: false, sentinelFound: true, text };
  }

  const inner = text.slice(searchFrom, endIdx);
  const pattern = new RegExp(`\\[\\[${escapeRegExp(oldStem)}(\\|[^\\]]*)?\\]\\]`, 'gu');
  const healedInner = inner.replace(pattern, (_m, alias) => `[[${newStem}${alias ?? ''}]]`);
  if (healedInner === inner) {
    return { updated: false, sentinelFound: true, text };
  }
  return {
    updated: true,
    sentinelFound: true,
    text: `${text.slice(0, searchFrom)}${healedInner}${text.slice(endIdx)}`,
  };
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

async function writeNoteWithConcurrencyGuard({
  vaultRoot,
  stateRoot,
  relPath,
  rawText,
  nextText,
  applyTx,
}) {
  await applyTx({
    vaultRoot,
    stateRoot,
    writes: new Map([[relPath, nextText]]),
    expected: new Map([[relPath, rawText]]),
    validate: async () => {
      const checkPath = await resolveSafeVaultPath(vaultRoot, relPath);
      await assertNoSymlinkSegments(vaultRoot, relPath);
      const currentText = await readNoteFile(checkPath);
      if (currentText !== rawText) {
        throw codedError('stale_transaction', relPath);
      }
    },
  });
}

function buildProvenanceLines({
  status,
  freshness,
  halfLifeDays,
  nextReviewDue,
  synthesizer,
  unverifiedRevisions,
  existingInner,
  resynthesisRecommended,
}) {
  const prevLines = String(existingInner ?? '').split(/\r?\n/u);
  const keptCitations = prevLines.filter((line) => /^\s*-\s*\[\[/u.test(line));
  const keptEngineLine = prevLines.find((line) => line.startsWith('- 합성 엔진:'));
  const lines = [
    '### 출처 및 유지보수 메타데이터 (자동 관리 구역)',
    `- 상태: \`${status}\` · Freshness: \`${freshness.toFixed(2)}\` · 반감기: \`${halfLifeDays}일\` · 재검토 예정: \`${nextReviewDue ?? 'exempt'}\``,
  ];
  if (keptEngineLine) {
    lines.push(keptEngineLine);
  } else if (synthesizer) {
    lines.push(`- 합성 엔진: \`${synthesizer}\``);
  }
  if (unverifiedRevisions > 0) {
    lines.push(`- 미검증 arXiv 개정: \`${unverifiedRevisions}건\``);
  }
  if (resynthesisRecommended) {
    lines.push('- 재합성 권고: 기존 사람 편집 보호를 위해 새 `v2` 융합 노트 생성을 권장합니다.');
  }
  for (const cite of keptCitations) {
    lines.push(cite);
  }
  return lines.join('\n');
}

function hasExistingEvent(db, fusionId, kind, matcher, sinceIso = null) {
  if (!hasTable(db, 'fusion_event')) return false;
  const rows = db
    .prepare('SELECT ts, detail_json FROM fusion_event WHERE fusion_id = ? AND kind = ?')
    .all(fusionId, kind);
  const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
  for (const row of rows) {
    if (Number.isFinite(sinceMs)) {
      const evMs = Date.parse(row.ts ?? '');
      if (Number.isFinite(evMs) && evMs < sinceMs) continue;
    }
    const detail = safeParseJson(row.detail_json) ?? {};
    if (matcher(detail)) return true;
  }
  return false;
}

function requireExistingDbPath(config, stateRoot, dbPath) {
  const targetDbPath = resolveDbPath(config, stateRoot, dbPath);
  if (!targetDbPath || (targetDbPath !== ':memory:' && !existsSync(targetDbPath))) {
    throw codedError(
      'synapse_db_missing',
      targetDbPath ? `Run "obsidian-automation synapse index" first (${targetDbPath})` : 'synapse.db path is not configured',
    );
  }
  return targetDbPath;
}

function loadEventsByFusion(db) {
  const map = new Map();
  if (!hasTable(db, 'fusion_event')) return map;
  for (const row of db.prepare('SELECT fusion_id, ts, kind, detail_json FROM fusion_event ORDER BY ts ASC, id ASC').all()) {
    let list = map.get(row.fusion_id);
    if (!list) { list = []; map.set(row.fusion_id, list); }
    list.push(row);
  }
  return map;
}

function loadMembersByFusion(db) {
  const map = new Map();
  if (!hasTable(db, 'fusion_member')) return map;
  for (const row of db.prepare(`
    SELECT fm.fusion_id, fm.note_id, fm.role_label, fm.source_path, fm.source_body_hash, fm.source_vec_hash,
           n.id AS live_id, n.path AS live_path, n.body_hash AS live_body_hash, n.title AS live_title,
           n.kind AS live_kind, n.local_only AS live_local_only, n.note_vec AS live_note_vec,
           n.primary_topic AS live_primary_topic
    FROM fusion_member fm
    LEFT JOIN note n ON n.id = fm.note_id
    ORDER BY fm.fusion_id ASC, fm.note_id ASC
  `).all()) {
    let list = map.get(row.fusion_id);
    if (!list) { list = []; map.set(row.fusion_id, list); }
    list.push(row);
  }
  return map;
}

function loadAllNotes(db) {
  if (!hasTable(db, 'note')) return [];
  return db.prepare(`
    SELECT id, path, body_hash, title, kind, primary_topic, summary, local_only,
           classification_locked, note_vec, indexed_at
    FROM note
    ORDER BY id ASC
  `).all().map((row) => {
    const vec = row.note_vec ? bufferToInt8(row.note_vec) : null;
    const validVec = vec && vec.length > 0 ? vec : null;
    return {
      ...row,
      path: normalizeNoteRel(row.path),
      vec: validVec,
      vecHash: validVec ? computeVecHash(validVec) : null,
      titleTokens: tokenizeTitle(row.title),
      productPrefix: extractProductPrefix(row.title),
      indexedMs: Date.parse(row.indexed_at ?? ''),
    };
  });
}

function redactPath(value, isSensitive) {
  return isSensitive ? REDACTED : value;
}

function redactTitle(value, isSensitive) {
  return isSensitive ? REDACTED : value;
}

export async function auditFusions({
  config = null,
  stateRoot = null,
  dbPath = null,
  apply = false,
  applyTx = applyTransaction,
  now = () => new Date(),
} = {}) {
  const t0 = performance.now();
  const targetDbPath = requireExistingDbPath(config, stateRoot, dbPath);
  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());
  const cfg = resolveDecayConfig(config);
  const denyPaths = collectDenyPaths(config);
  const reviewRoot = normalizeFolderRel(config?.paths?.review ?? '90 검토');
  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();
  const todayKst = kstDateString(nowDate);
  const canWriteVault = Boolean(apply && config?.vault_path);

  const db = openSynapseDb(targetDbPath, { readOnly: !apply });
  try {
    if (!hasTable(db, 'fusion')) {
      return {
        mode: apply ? 'apply' : 'dry_run',
        auto_delete: false,
        fusions_audited: 0,
        summary: {
          total: 0,
          fresh: 0,
          aging: 0,
          stale: 0,
          needs_review: 0,
          evergreen: 0,
          archived: 0,
          archive_proposed: 0,
          path_healed: 0,
          source_drift: 0,
          expansion_ready: 0,
          superseded_member: 0,
        },
        path_healed: [],
        source_drifts: [],
        expansion_ready: [],
        superseded_members: [],
        archive_proposed: [],
        fusions: [],
        errors: [],
        duration_ms: Math.round(performance.now() - t0),
      };
    }

    const fusionRows = db.prepare(`
      SELECT id, cluster_signature, status, signal, member_count, score,
             freshness_score, half_life_days, centroid_vec, note_path, synthesizer,
             created_at, last_verified_at, next_review_due
      FROM fusion
      ORDER BY id ASC
    `).all();

    const membersByFusion = loadMembersByFusion(db);
    const eventsByFusion = loadEventsByFusion(db);
    const allNotes = loadAllNotes(db);
    const notesByBodyHash = new Map();
    for (const n of allNotes) {
      if (!n.body_hash) continue;
      let list = notesByBodyHash.get(n.body_hash);
      if (!list) { list = []; notesByBodyHash.set(n.body_hash, list); }
      list.push(n);
    }
    const notesById = new Map(allNotes.map((n) => [n.id, n]));

    const summary = {
      total: fusionRows.length,
      fresh: 0,
      aging: 0,
      stale: 0,
      needs_review: 0,
      evergreen: 0,
      archived: 0,
      archive_proposed: 0,
      path_healed: 0,
      source_drift: 0,
      expansion_ready: 0,
      superseded_member: 0,
    };

    const pathHealedList = [];
    const sourceDriftList = [];
    const expansionReadyList = [];
    const supersededList = [];
    const archiveProposedList = [];
    const fusionReports = [];
    const errors = [];

    for (const fusion of fusionRows) {
      const memberRows = membersByFusion.get(fusion.id) ?? [];
      const fusionEvents = eventsByFusion.get(fusion.id) ?? [];
      const resolvedMembers = memberRows.map((m) => {
        if (m.live_id !== null && m.live_id !== undefined) {
          const liveNote = notesById.get(m.live_id);
          return {
            row: m,
            matchedBy: 'id',
            liveNote: liveNote ?? null,
          };
        }
        const hashMatches = m.source_body_hash ? (notesByBodyHash.get(m.source_body_hash) ?? []) : [];
        if (hashMatches.length === 1) {
          return {
            row: m,
            matchedBy: 'body_hash',
            liveNote: hashMatches[0],
          };
        }
        return {
          row: m,
          matchedBy: null,
          liveNote: null,
        };
      });

      const sensitivityInputs = resolvedMembers.map((rm) => ({
        local_only: rm.liveNote?.local_only ?? rm.row.live_local_only ?? 0,
        path: rm.liveNote?.path ?? rm.row.source_path,
        source_path: rm.row.source_path,
      }));
      const fusionSensitive = isFusionSensitive(fusion, sensitivityInputs, denyPaths);

      const liveMemberObjects = resolvedMembers
        .map((rm) => rm.liveNote)
        .filter(Boolean);
      const decay = computeFusionFreshness(fusion, {
        members: liveMemberObjects,
        events: fusionEvents,
        now: nowDate,
        config: cfg,
      });

      let nextStatus = fusion.status;
      const fusionPathHeals = [];
      const fusionDrifts = [];
      const fusionSuperseded = [];
      const fusionExpansion = [];

      const isAuditEligible = AUDIT_ELIGIBLE_STATUSES.has(fusion.status);
      const isChallengerEligible = CHALLENGER_ELIGIBLE_STATUSES.has(fusion.status);

      // L1: Hash drift & path healing (active/aging/evergreen/needs_review/stale, excluding archived)
      if (isAuditEligible) {
        const oldCentroid = fusion.centroid_vec ? bufferToInt8(fusion.centroid_vec) : null;
        const currentVecs = liveMemberObjects.map((n) => n.vec).filter(Boolean);
        const newCentroid = currentVecs.length > 0 ? computeCentroidFromVecs(currentVecs) : null;
        const pendingWikilinkHeals = [];

        for (const rm of resolvedMembers) {
          const oldPath = normalizeNoteRel(rm.row.source_path);
          if (!rm.liveNote) {
            // Handled in L2 superseded_member below
            continue;
          }
          const newPath = normalizeNoteRel(rm.liveNote.path);
          const memberSensitive = fusionSensitive || isSensitiveNote(rm.liveNote, denyPaths) || isDenyPath(oldPath, denyPaths);

          // Path healing
          if (newPath !== oldPath) {
            let noteWikilinkHealed = false;
            if (apply) {
              if (rm.matchedBy === 'id') {
                db.prepare('UPDATE fusion_member SET source_path = ? WHERE fusion_id = ? AND note_id = ?')
                  .run(newPath, fusion.id, rm.row.note_id);
              } else if (rm.matchedBy === 'body_hash' && rm.liveNote.id !== rm.row.note_id) {
                const conflict = db.prepare('SELECT 1 AS ok FROM fusion_member WHERE fusion_id = ? AND note_id = ?')
                  .get(fusion.id, rm.liveNote.id);
                if (!conflict) {
                  db.prepare('UPDATE fusion_member SET note_id = ?, source_path = ? WHERE fusion_id = ? AND note_id = ?')
                    .run(rm.liveNote.id, newPath, fusion.id, rm.row.note_id);
                }
              }
              pendingWikilinkHeals.push({ oldPath, newPath });
              noteWikilinkHealed = Boolean(canWriteVault && fusion.note_path);
            }

            const healEntry = {
              fusion_id: fusion.id,
              note_id: rm.liveNote.id,
              matched_by: rm.matchedBy,
              old_path: redactPath(oldPath, memberSensitive),
              new_path: redactPath(newPath, memberSensitive),
              local_only: memberSensitive,
              applied: Boolean(apply),
              note_wikilink_healed: false,
            };
            fusionPathHeals.push(healEntry);
            pathHealedList.push(healEntry);
            summary.path_healed += 1;
          }

          // Body hash drift check
          if (rm.liveNote.body_hash !== rm.row.source_body_hash) {
            const vecUnchanged = Boolean(
              rm.row.source_vec_hash
              && rm.liveNote.vecHash
              && rm.row.source_vec_hash === rm.liveNote.vecHash,
            );
            let embeddingShift = null;
            let vectorUnavailable = false;
            let drifted = false;

            if (vecUnchanged) {
              embeddingShift = 0;
              drifted = false;
            } else if (oldCentroid && newCentroid && rm.liveNote.vec && oldCentroid.length === newCentroid.length) {
              embeddingShift = Number((1 - cosineInt8(oldCentroid, newCentroid)).toFixed(4));
              drifted = embeddingShift >= cfg.embedding_shift_threshold - FLOAT_EPS;
            } else {
              vectorUnavailable = true;
              drifted = true;
            }

            if (drifted) {
              const driftEntry = {
                fusion_id: fusion.id,
                note_id: rm.liveNote.id,
                source_path: redactPath(newPath, memberSensitive),
                old_body_hash: rm.row.source_body_hash,
                new_body_hash: rm.liveNote.body_hash,
                embedding_shift: embeddingShift,
                vector_unavailable: vectorUnavailable,
                local_only: memberSensitive,
              };
              fusionDrifts.push(driftEntry);
              sourceDriftList.push(driftEntry);
              summary.source_drift += 1;

              if (fusion.status !== 'archived' && fusion.status !== 'evergreen') {
                nextStatus = 'needs_review';
              }
              if (apply) {
                const alreadyLogged = hasExistingEvent(
                  db,
                  fusion.id,
                  'source_drift',
                  (d) => d.note_id === rm.liveNote.id && d.new_body_hash === rm.liveNote.body_hash,
                  fusion.last_verified_at,
                );
                if (!alreadyLogged) {
                  db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
                    .run(fusion.id, nowIso, 'source_drift', JSON.stringify({
                      note_id: rm.liveNote.id,
                      source_path: memberSensitive ? REDACTED : newPath,
                      old_body_hash: rm.row.source_body_hash,
                      new_body_hash: rm.liveNote.body_hash,
                      embedding_shift: embeddingShift,
                      vector_unavailable: vectorUnavailable,
                      local_only: memberSensitive,
                    }));
                }
              }
            }
          }
        }

        // Heal wikilinks inside sentinel on disk when apply + vault_path
        if (pendingWikilinkHeals.length > 0 && apply) {
          let fileHealed = false;
          if (canWriteVault && fusion.note_path) {
            try {
              const noteRel = normalizeNoteRel(fusion.note_path);
              const absPath = await resolveSafeVaultPath(config.vault_path, noteRel);
              await assertNoSymlinkSegments(config.vault_path, noteRel);
              const rawText = await readNoteFile(absPath);
              let nextText = rawText;
              for (const h of pendingWikilinkHeals) {
                const res = healProvenanceWikilink(nextText, h.oldPath, h.newPath);
                if (res.updated) nextText = res.text;
              }
              if (nextText !== rawText) {
                await writeNoteWithConcurrencyGuard({
                  vaultRoot: config.vault_path,
                  stateRoot: effectiveStateRoot,
                  relPath: noteRel,
                  rawText,
                  nextText,
                  applyTx,
                });
                fileHealed = true;
                for (const hEntry of fusionPathHeals) {
                  hEntry.note_wikilink_healed = true;
                }
              }
            } catch (healErr) {
              if (healErr?.code !== 'ENOENT') {
                errors.push({
                  fusion_id: fusion.id,
                  layer: 'L1',
                  code: healErr?.code ?? 'path_heal_failed',
                });
              }
            }
          }
          for (const hEntry of fusionPathHeals) {
            const detail = {
              note_id: hEntry.note_id,
              matched_by: hEntry.matched_by,
              old_path: hEntry.old_path,
              new_path: hEntry.new_path,
              note_wikilink_healed: fileHealed,
              local_only: hEntry.local_only,
            };
            db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
              .run(fusion.id, nowIso, 'path_healed', JSON.stringify(detail));
          }
        }
      }

      // L2: Missing member detection (superseded_member)
      if (isAuditEligible) {
        for (const rm of resolvedMembers) {
          if (rm.liveNote) continue;
          const oldPath = normalizeNoteRel(rm.row.source_path);
          const sensitive = fusionSensitive || isDenyPath(oldPath, denyPaths);
          const entry = {
            fusion_id: fusion.id,
            note_id: rm.row.note_id,
            source_path: redactPath(oldPath, sensitive),
            reason: 'member_missing',
            local_only: sensitive,
          };
          fusionSuperseded.push(entry);
          supersededList.push(entry);
          summary.superseded_member += 1;

          if (apply) {
            const alreadyLogged = hasExistingEvent(
              db,
              fusion.id,
              'superseded_member',
              (d) => d.note_id === rm.row.note_id,
              fusion.last_verified_at,
            );
            if (!alreadyLogged) {
              db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
                .run(fusion.id, nowIso, 'superseded_member', JSON.stringify({
                  note_id: rm.row.note_id,
                  source_path: sensitive ? REDACTED : oldPath,
                  reason: 'member_missing',
                  local_only: sensitive,
                }));
            }
          }
        }

        // Also detect cascade-deleted members when PRAGMA foreign_keys = ON removed fusion_member rows
        if (memberRows.length < fusion.member_count) {
          const entry = {
            fusion_id: fusion.id,
            note_id: null,
            source_path: null,
            reason: 'member_count_mismatch',
            expected_members: fusion.member_count,
            present_members: memberRows.length,
            local_only: fusionSensitive,
          };
          fusionSuperseded.push(entry);
          supersededList.push(entry);
          summary.superseded_member += 1;
          if (apply) {
            const alreadyLogged = hasExistingEvent(
              db,
              fusion.id,
              'superseded_member',
              (d) => d.reason === 'member_count_mismatch' && d.present_members === memberRows.length,
              fusion.last_verified_at,
            );
            if (!alreadyLogged) {
              db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
                .run(fusion.id, nowIso, 'superseded_member', JSON.stringify({
                  reason: 'member_count_mismatch',
                  expected_members: fusion.member_count,
                  present_members: memberRows.length,
                  local_only: fusionSensitive,
                }));
            }
          }
        }
      }

      // L2: Challenger detection (expansion_ready)
      if (isChallengerEligible && fusion.centroid_vec) {
        const centroid = bufferToInt8(fusion.centroid_vec);
        const verifiedMs = Date.parse(fusion.last_verified_at ?? '');
        const memberIdSet = new Set(resolvedMembers.map((rm) => rm.liveNote?.id ?? rm.row.note_id));

        if (centroid && centroid.length > 0 && Number.isFinite(verifiedMs)) {
          for (const cand of allNotes) {
            if (!cand.vec || cand.vec.length !== centroid.length) continue;
            if (memberIdSet.has(cand.id)) continue;
            if (Boolean(cand.classification_locked)) continue;
            if (reviewRoot && (cand.path === reviewRoot || cand.path.startsWith(`${reviewRoot}/`))) continue;
            if (!Number.isFinite(cand.indexedMs) || cand.indexedMs <= verifiedMs) continue;

            const cosToCentroid = cosineInt8(cand.vec, centroid);
            if (cosToCentroid < cfg.challenger_cos_min - FLOAT_EPS) continue;

            let nearDup = false;
            for (const member of liveMemberObjects) {
              if (!member.vec || member.vec.length !== cand.vec.length) continue;
              const cosToMember = cosineInt8(cand.vec, member.vec);
              if (isNearDuplicateCandidate(cand, member, cosToMember, cfg)) {
                nearDup = true;
                break;
              }
            }
            if (nearDup) continue;

            const candSensitive = fusionSensitive || isSensitiveNote(cand, denyPaths);
            const entry = {
              fusion_id: fusion.id,
              challenger_note_id: cand.id,
              path: redactPath(cand.path, candSensitive),
              title: redactTitle(cand.title, candSensitive),
              kind: cand.kind,
              primary_topic: cand.primary_topic ?? null,
              cosine_to_centroid: Number(cosToCentroid.toFixed(4)),
              local_only: candSensitive,
            };
            fusionExpansion.push(entry);
            expansionReadyList.push(entry);
            summary.expansion_ready += 1;

            if (apply) {
              const alreadyLogged = hasExistingEvent(
                db,
                fusion.id,
                'expansion_ready',
                (d) => d.challenger_note_id === cand.id && d.body_hash === cand.body_hash,
                fusion.last_verified_at,
              );
              if (!alreadyLogged) {
                db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
                  .run(fusion.id, nowIso, 'expansion_ready', JSON.stringify({
                    challenger_note_id: cand.id,
                    path: candSensitive ? REDACTED : cand.path,
                    title: candSensitive ? REDACTED : cand.title,
                    body_hash: cand.body_hash,
                    cosine_to_centroid: entry.cosine_to_centroid,
                    local_only: candSensitive,
                  }));
              }
            }
          }
        }
      }

      // L3 status transition to stale (if not archived / evergreen / needs_review)
      if (
        decay.tier === 'stale'
        && (nextStatus === 'active' || nextStatus === 'aging')
      ) {
        nextStatus = 'stale';
        if (apply && fusion.status !== 'stale') {
          const alreadyLogged = hasExistingEvent(
            db,
            fusion.id,
            'status_stale',
            () => true,
            fusion.last_verified_at,
          );
          if (!alreadyLogged) {
            db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
              .run(fusion.id, nowIso, 'status_stale', JSON.stringify({
                freshness: decay.freshness,
                age_days: decay.age_days,
                half_life_days: decay.half_life_days,
                unverified_arxiv_revisions: decay.unverified_arxiv_revisions,
              }));
          }
        }
      }

      // L5: 90-day stale archive proposal (NEVER auto-delete)
      if (decay.archive_proposed) {
        const proposal = {
          fusion_id: fusion.id,
          status: nextStatus,
          note_path: redactPath(fusion.note_path, fusionSensitive),
          freshness: decay.freshness,
          age_days: decay.age_days,
          unverified_arxiv_revisions: decay.unverified_arxiv_revisions,
          archive_proposed: true,
          auto_delete: false,
          local_only: fusionSensitive,
        };
        archiveProposedList.push(proposal);
        summary.archive_proposed += 1;

        if (apply) {
          const alreadyLogged = hasExistingEvent(
            db,
            fusion.id,
            'archive_proposed',
            () => true,
            fusion.last_verified_at,
          );
          if (!alreadyLogged) {
            db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
              .run(fusion.id, nowIso, 'archive_proposed', JSON.stringify({
                freshness: decay.freshness,
                age_days: decay.age_days,
                auto_delete: false,
                local_only: fusionSensitive,
              }));
          }
        }
      }

      // Persist L1/L3 fusion updates when apply=true
      if (apply && isAuditEligible) {
        if (
          nextStatus !== fusion.status
          || Math.abs((fusion.freshness_score ?? 1) - decay.freshness) > 1e-6
          || Number(fusion.half_life_days) !== decay.half_life_days
        ) {
          db.prepare('UPDATE fusion SET status = ?, freshness_score = ?, half_life_days = ? WHERE id = ?')
            .run(nextStatus, decay.freshness, decay.half_life_days, fusion.id);
        }
      }

      // Tally decay breakdown
      if (nextStatus === 'archived') summary.archived += 1;
      else if (nextStatus === 'evergreen') summary.evergreen += 1;
      else if (nextStatus === 'needs_review') summary.needs_review += 1;
      else if (nextStatus === 'stale' || (isAuditEligible && decay.tier === 'stale')) summary.stale += 1;
      else if (isAuditEligible && decay.tier === 'aging') summary.aging += 1;
      else if (isAuditEligible && decay.tier === 'fresh') summary.fresh += 1;

      fusionReports.push({
        fusion_id: fusion.id,
        previous_status: fusion.status,
        status: nextStatus,
        signal: fusion.signal,
        member_count: fusion.member_count,
        note_path: redactPath(fusion.note_path, fusionSensitive),
        local_only: fusionSensitive,
        freshness: decay.freshness,
        base_freshness: decay.base_freshness,
        tier: decay.tier,
        age_days: decay.age_days,
        half_life_days: decay.half_life_days,
        unverified_arxiv_revisions: decay.unverified_arxiv_revisions,
        revision_penalty: decay.revision_penalty,
        archive_proposed: decay.archive_proposed,
        path_healed_count: fusionPathHeals.length,
        source_drift_count: fusionDrifts.length,
        expansion_ready_count: fusionExpansion.length,
        superseded_member_count: fusionSuperseded.length,
      });
    }

    const durationMs = Math.round(performance.now() - t0);
    if (apply) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      recordSynapseRun(db, {
        ts: nowIso,
        kst_date: todayKst,
        command: 'fusion_audit',
        mode: 'apply',
        ok: errors.length === 0 ? 1 : 0,
        duration_ms: durationMs,
        notes_scanned: allNotes.length,
        notes_changed: pathHealedList.filter((h) => h.note_wikilink_healed).length,
        errors_count: errors.length,
        summary_json: summary,
      });
    }

    return {
      mode: apply ? 'apply' : 'dry_run',
      auto_delete: false,
      fusions_audited: fusionRows.length,
      summary,
      path_healed: pathHealedList,
      source_drifts: sourceDriftList,
      expansion_ready: expansionReadyList,
      superseded_members: supersededList,
      archive_proposed: archiveProposedList,
      fusions: fusionReports,
      errors,
      duration_ms: durationMs,
    };
  } finally {
    db.close();
  }
}

function loadSingleFusionContext(db, fusionId, denyPaths) {
  if (!Number.isInteger(fusionId) || fusionId < 1) {
    throw codedError('invalid_fusion_id', `fusion id must be a positive integer: ${fusionId}`);
  }
  if (!hasTable(db, 'fusion')) {
    throw codedError('fusion_not_found', `fusion table missing (id=${fusionId})`);
  }
  const fusion = db.prepare(`
    SELECT id, cluster_signature, status, signal, member_count, score,
           freshness_score, half_life_days, centroid_vec, note_path, synthesizer,
           created_at, last_verified_at, next_review_due
    FROM fusion
    WHERE id = ?
  `).get(fusionId);
  if (!fusion) {
    throw codedError('fusion_not_found', `fusion ${fusionId} not found`);
  }

  const members = hasTable(db, 'fusion_member')
    ? db.prepare(`
        SELECT fm.note_id, fm.role_label, fm.source_path, fm.source_body_hash, fm.source_vec_hash,
               n.id AS live_id, n.path AS live_path, n.body_hash AS live_body_hash,
               n.kind AS live_kind, n.local_only AS live_local_only, n.note_vec AS live_note_vec
        FROM fusion_member fm
        LEFT JOIN note n ON n.id = fm.note_id
        WHERE fm.fusion_id = ?
        ORDER BY fm.note_id ASC
      `).all(fusionId)
    : [];

  const events = hasTable(db, 'fusion_event')
    ? db.prepare('SELECT ts, kind, detail_json FROM fusion_event WHERE fusion_id = ? ORDER BY ts ASC, id ASC').all(fusionId)
    : [];

  const sensitivityInputs = members.map((m) => ({
    local_only: m.live_local_only ?? 0,
    path: m.live_path ?? m.source_path,
    source_path: m.source_path,
  }));
  const sensitive = isFusionSensitive(fusion, sensitivityInputs, denyPaths);

  const liveMemberObjs = members
    .filter((m) => m.live_id !== null && m.live_id !== undefined)
    .map((m) => ({
      id: m.live_id,
      path: normalizeNoteRel(m.live_path),
      body_hash: m.live_body_hash,
      kind: m.live_kind,
      local_only: m.live_local_only,
      vec: m.live_note_vec ? bufferToInt8(m.live_note_vec) : null,
    }));

  return { fusion, members, events, liveMemberObjs, sensitive };
}

export async function refreshFusionNote({
  fusionId,
  config = null,
  stateRoot = null,
  dbPath = null,
  apply = false,
  applyTx = applyTransaction,
  now = () => new Date(),
} = {}) {
  const id = Number(fusionId);
  const targetDbPath = requireExistingDbPath(config, stateRoot, dbPath);
  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());
  const cfg = resolveDecayConfig(config);
  const denyPaths = collectDenyPaths(config);
  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();

  const db = openSynapseDb(targetDbPath, { readOnly: !apply });
  try {
    const { fusion, members, events, liveMemberObjs, sensitive } = loadSingleFusionContext(db, id, denyPaths);
    const decay = computeFusionFreshness(fusion, {
      members: liveMemberObjs,
      events,
      now: nowDate,
      config: cfg,
    });

    const nextStatus = (decay.tier === 'stale' && (fusion.status === 'active' || fusion.status === 'aging'))
      ? 'stale'
      : fusion.status;
    const verifiedDateKst = Number.isFinite(Date.parse(fusion.last_verified_at))
      ? kstDateString(new Date(fusion.last_verified_at))
      : kstDateString(nowDate);
    const resynthesisRecommended = nextStatus === 'needs_review'
      || members.some((m) => m.live_id === null || m.live_id === undefined)
      || members.length < fusion.member_count;

    const result = {
      mode: apply ? 'apply' : 'dry_run',
      fusion_id: fusion.id,
      previous_status: fusion.status,
      status: nextStatus,
      freshness: decay.freshness,
      tier: decay.tier,
      half_life_days: decay.half_life_days,
      unverified_arxiv_revisions: decay.unverified_arxiv_revisions,
      synapse_verified_at: verifiedDateKst,
      note_path: redactPath(fusion.note_path, sensitive),
      local_only: sensitive,
      sentinel_found: false,
      note_updated: false,
      resynthesis_recommended: resynthesisRecommended,
      ...(resynthesisRecommended ? { resynthesis_strategy: 'create_v2_note' } : {}),
    };

    if (!fusion.note_path || !config?.vault_path) {
      if (!fusion.note_path) result.reason = 'note_path_missing';
      else if (!config?.vault_path) result.reason = 'vault_path_missing';
      if (apply) {
        db.prepare('UPDATE fusion SET status = ?, freshness_score = ?, half_life_days = ? WHERE id = ?')
          .run(nextStatus, decay.freshness, decay.half_life_days, fusion.id);
        db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
          .run(fusion.id, nowIso, 'refreshed', JSON.stringify({
            freshness: decay.freshness,
            status: nextStatus,
            note_updated: false,
            resynthesis_recommended: resynthesisRecommended,
          }));
      }
      return result;
    }

    const noteRel = normalizeNoteRel(fusion.note_path);
    const absPath = await resolveSafeVaultPath(config.vault_path, noteRel);
    await assertNoSymlinkSegments(config.vault_path, noteRel);

    let rawText;
    try {
      rawText = await readNoteFile(absPath);
    } catch (readErr) {
      if (readErr.code === 'ENOENT') {
        result.reason = 'note_file_missing';
        return result;
      }
      throw readErr;
    }

    const startIdx = rawText.indexOf(PROVENANCE_START);
    const endIdx = startIdx !== -1 ? rawText.indexOf(PROVENANCE_END, startIdx + PROVENANCE_START.length) : -1;
    if (startIdx === -1 || endIdx === -1) {
      result.sentinel_found = false;
      result.reason = 'sentinel_missing';
      return result;
    }
    result.sentinel_found = true;

    const existingInner = rawText.slice(startIdx + PROVENANCE_START.length, endIdx);
    const nextInner = buildProvenanceLines({
      status: nextStatus,
      freshness: decay.freshness,
      halfLifeDays: decay.half_life_days,
      nextReviewDue: fusion.next_review_due,
      synthesizer: fusion.synthesizer,
      unverifiedRevisions: decay.unverified_arxiv_revisions,
      existingInner,
      resynthesisRecommended,
    });

    let bodyPatched = replaceProvenanceBlock(rawText, nextInner).text;
    // Also heal any wikilinks strictly inside sentinel if member path changed
    for (const m of members) {
      if (!m.live_path) continue;
      const oldP = normalizeNoteRel(m.source_path);
      const newP = normalizeNoteRel(m.live_path);
      if (oldP !== newP) {
        const healed = healProvenanceWikilink(bodyPatched, oldP, newP);
        if (healed.updated) bodyPatched = healed.text;
      }
    }

    const fmPatch = {
      status: nextStatus,
      freshness_score: decay.freshness,
      synapse_freshness: decay.freshness,
      synapse_status: nextStatus,
      synapse_verified_at: verifiedDateKst,
    };
    const nextText = updateFrontmatter(bodyPatched, fmPatch);
    validateNote(nextText, { maxBytes: config?.max_note_bytes ?? 102_400 });

    if (apply) {
      if (nextText !== rawText) {
        await writeNoteWithConcurrencyGuard({
          vaultRoot: config.vault_path,
          stateRoot: effectiveStateRoot,
          relPath: noteRel,
          rawText,
          nextText,
          applyTx,
        });
        result.note_updated = true;
      }
      db.prepare('UPDATE fusion SET status = ?, freshness_score = ?, half_life_days = ? WHERE id = ?')
        .run(nextStatus, decay.freshness, decay.half_life_days, fusion.id);
      db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
        .run(fusion.id, nowIso, 'refreshed', JSON.stringify({
          freshness: decay.freshness,
          status: nextStatus,
          note_updated: result.note_updated,
          resynthesis_recommended: resynthesisRecommended,
        }));
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } else {
      result.would_update_note = nextText !== rawText;
    }

    return result;
  } finally {
    db.close();
  }
}

export async function verifyFusion({
  fusionId,
  evergreen = false,
  config = null,
  stateRoot = null,
  dbPath = null,
  apply = false,
  applyTx = applyTransaction,
  now = () => new Date(),
} = {}) {
  const id = Number(fusionId);
  const targetDbPath = requireExistingDbPath(config, stateRoot, dbPath);
  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());
  const cfg = resolveDecayConfig(config);
  const denyPaths = collectDenyPaths(config);
  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();
  const todayKst = kstDateString(nowDate);

  const db = openSynapseDb(targetDbPath, { readOnly: !apply });
  try {
    const { fusion, members, liveMemberObjs, sensitive } = loadSingleFusionContext(db, id, denyPaths);
    const nextStatus = evergreen ? 'evergreen' : 'active';
    const halfLifeDays = resolveHalfLifeDays(liveMemberObjs, fusion.half_life_days, cfg);
    const nextReviewDue = evergreen ? null : addDaysIsoDate(nowDate, halfLifeDays);

    const result = {
      mode: apply ? 'apply' : 'dry_run',
      fusion_id: fusion.id,
      previous_status: fusion.status,
      status: nextStatus,
      evergreen: Boolean(evergreen),
      freshness: 1.0,
      half_life_days: halfLifeDays,
      last_verified_at: nowIso,
      synapse_verified_at: todayKst,
      next_review_due: nextReviewDue,
      note_path: redactPath(fusion.note_path, sensitive),
      local_only: sensitive,
      note_updated: false,
      members_synced: 0,
    };

    if (!apply) return result;

    // Recompute centroid from live member vectors if available
    const liveVecs = liveMemberObjs.map((m) => m.vec).filter(Boolean);
    const nextCentroid = liveVecs.length > 0 ? int8ToBuffer(computeCentroidFromVecs(liveVecs)) : fusion.centroid_vec;

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE fusion
        SET status = ?, freshness_score = 1.0, half_life_days = ?, centroid_vec = ?,
            last_verified_at = ?, next_review_due = ?
        WHERE id = ?
      `).run(nextStatus, halfLifeDays, nextCentroid, nowIso, nextReviewDue, fusion.id);

      const syncStmt = db.prepare(`
        UPDATE fusion_member
        SET source_path = ?, source_body_hash = ?, source_vec_hash = ?
        WHERE fusion_id = ? AND note_id = ?
      `);
      let synced = 0;
      for (const m of members) {
        if (m.live_id === null || m.live_id === undefined) continue;
        const vec = m.live_note_vec ? bufferToInt8(m.live_note_vec) : null;
        const vecHash = vec && vec.length > 0 ? computeVecHash(vec) : null;
        syncStmt.run(normalizeNoteRel(m.live_path), m.live_body_hash, vecHash, fusion.id, m.note_id);
        synced += 1;
      }
      result.members_synced = synced;

      db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
        .run(fusion.id, nowIso, 'verified', JSON.stringify({
          evergreen: Boolean(evergreen),
          previous_status: fusion.status,
          status: nextStatus,
          half_life_days: halfLifeDays,
          members_synced: synced,
        }));
      db.exec('COMMIT');
    } catch (dbErr) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw dbErr;
    }

    if (fusion.note_path && config?.vault_path) {
      const noteRel = normalizeNoteRel(fusion.note_path);
      const absPath = await resolveSafeVaultPath(config.vault_path, noteRel);
      await assertNoSymlinkSegments(config.vault_path, noteRel);
      try {
        const rawText = await readNoteFile(absPath);
        const startIdx = rawText.indexOf(PROVENANCE_START);
        const endIdx = startIdx !== -1 ? rawText.indexOf(PROVENANCE_END, startIdx + PROVENANCE_START.length) : -1;
        let bodyPatched = rawText;
        if (startIdx !== -1 && endIdx !== -1) {
          const existingInner = rawText.slice(startIdx + PROVENANCE_START.length, endIdx);
          const nextInner = buildProvenanceLines({
            status: nextStatus,
            freshness: 1.0,
            halfLifeDays,
            nextReviewDue,
            synthesizer: fusion.synthesizer,
            unverifiedRevisions: 0,
            existingInner,
            resynthesisRecommended: false,
          });
          bodyPatched = replaceProvenanceBlock(rawText, nextInner).text;
          for (const m of members) {
            if (!m.live_path) continue;
            const oldP = normalizeNoteRel(m.source_path);
            const newP = normalizeNoteRel(m.live_path);
            if (oldP !== newP) {
              const healed = healProvenanceWikilink(bodyPatched, oldP, newP);
              if (healed.updated) bodyPatched = healed.text;
            }
          }
        }
        const nextText = updateFrontmatter(bodyPatched, {
          status: nextStatus,
          freshness_score: 1.0,
          half_life_days: halfLifeDays,
          last_verified_at: todayKst,
          next_review_due: nextReviewDue,
          synapse_freshness: 1.0,
          synapse_status: nextStatus,
          synapse_verified_at: todayKst,
        });
        validateNote(nextText, { maxBytes: config?.max_note_bytes ?? 102_400 });
        if (nextText !== rawText) {
          await writeNoteWithConcurrencyGuard({
            vaultRoot: config.vault_path,
            stateRoot: effectiveStateRoot,
            relPath: noteRel,
            rawText,
            nextText,
            applyTx,
          });
          result.note_updated = true;
        }
      } catch (noteErr) {
        if (noteErr.code !== 'ENOENT') throw noteErr;
        result.note_missing = true;
      }
    }

    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return result;
  } finally {
    db.close();
  }
}

export async function archiveFusion({
  fusionId,
  config = null,
  stateRoot = null,
  dbPath = null,
  apply = false,
  applyTx = applyTransaction,
  now = () => new Date(),
} = {}) {
  const id = Number(fusionId);
  const targetDbPath = requireExistingDbPath(config, stateRoot, dbPath);
  const effectiveStateRoot = stateRoot
    ?? (targetDbPath !== ':memory:' ? path.dirname(targetDbPath) : defaultStateRoot());
  const denyPaths = collectDenyPaths(config);
  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();
  const todayKst = kstDateString(nowDate);

  const db = openSynapseDb(targetDbPath, { readOnly: !apply });
  try {
    const { fusion, sensitive } = loadSingleFusionContext(db, id, denyPaths);
    const result = {
      mode: apply ? 'apply' : 'dry_run',
      fusion_id: fusion.id,
      previous_status: fusion.status,
      status: 'archived',
      note_path: redactPath(fusion.note_path, sensitive),
      local_only: sensitive,
      file_deleted: false,
      note_updated: false,
    };

    if (!apply) return result;

    db.prepare(`UPDATE fusion SET status = 'archived' WHERE id = ?`).run(fusion.id);
    db.prepare('INSERT INTO fusion_event(fusion_id, ts, kind, detail_json) VALUES (?, ?, ?, ?)')
      .run(fusion.id, nowIso, 'archived', JSON.stringify({
        previous_status: fusion.status,
        file_deleted: false,
        local_only: sensitive,
      }));

    // NEVER delete any vault file — only update frontmatter status.
    if (fusion.note_path && config?.vault_path) {
      const noteRel = normalizeNoteRel(fusion.note_path);
      const absPath = await resolveSafeVaultPath(config.vault_path, noteRel);
      await assertNoSymlinkSegments(config.vault_path, noteRel);
      try {
        const rawText = await readNoteFile(absPath);
        const nextText = updateFrontmatter(rawText, {
          status: 'archived',
          synapse_status: 'archived',
          synapse_archived_at: todayKst,
        });
        validateNote(nextText, { maxBytes: config?.max_note_bytes ?? 102_400 });
        if (nextText !== rawText) {
          await writeNoteWithConcurrencyGuard({
            vaultRoot: config.vault_path,
            stateRoot: effectiveStateRoot,
            relPath: noteRel,
            rawText,
            nextText,
            applyTx,
          });
          result.note_updated = true;
        }
      } catch (noteErr) {
        if (noteErr.code !== 'ENOENT') throw noteErr;
        result.note_missing = true;
      }
    }

    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return result;
  } finally {
    db.close();
  }
}

export { formatWikilinkTarget };
