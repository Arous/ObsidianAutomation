import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { openSynapseDb } from './schema.js';

export const PAPER_AXES_SCHEMA = 'synapse-paper-axes/v1';
export const AXIS_STATUSES = Object.freeze(['active', 'paused', 'excluded']);
export const HANDOFF_POLICIES = Object.freeze(['always', 'threshold', 'radar_only']);

const AXIS_STATUS_SET = new Set(AXIS_STATUSES);
const HANDOFF_POLICY_SET = new Set(HANDOFF_POLICIES);
const AXIS_ID_RE = /^[a-z][a-z0-9_-]{1,39}$/u;
const FORBIDDEN_IDS = new Set(['all', '__proto__', 'constructor', 'prototype']);

const DEFAULT_WEIGHTS = Object.freeze({
  title_hit: 2.0,
  abstract_hit: 1.0,
  vault_term: 0.5,
  code_bonus: 1.0,
});

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

export const DEFAULT_PAPER_AXES = deepFreeze([
  {
    id: 'memory_context',
    label: '에이전트 메모리 · 컨텍스트 압축',
    status: 'active',
    handoff_policy: 'always',
    handoff_threshold: 8.0,
    daily_quota: 2,
    queryTerms: [
      'agent memory',
      'context compression',
      'compaction',
      'retrieval memory',
    ],
    keywords: [
      'agent memory',
      'context compression',
      'compaction',
      'retrieval memory',
      'episodic memory',
      'working memory',
      'memory management',
      'context window',
      'kv cache',
      'long-context',
    ],
    excludeKeywords: [],
    weights: { ...DEFAULT_WEIGHTS },
  },
  {
    id: 'harness',
    label: '에이전트 하네스 · 코딩 에이전트',
    status: 'active',
    handoff_policy: 'threshold',
    handoff_threshold: 8.0,
    daily_quota: 2,
    queryTerms: [
      'agent harness',
      'coding agent',
      'multi-agent workflow',
      'tool-use loop',
    ],
    keywords: [
      'agent harness',
      'coding agent',
      'multi-agent workflow',
      'multi-agent',
      'tool-use loop',
      'tool use',
      'agentic workflow',
      'code agent',
      'orchestration',
      'subagent',
    ],
    excludeKeywords: [],
    weights: { ...DEFAULT_WEIGHTS },
  },
  {
    id: 'tool_boundary',
    label: 'MCP · 샌드박스 · 도구 보안 경계',
    status: 'active',
    handoff_policy: 'threshold',
    handoff_threshold: 8.0,
    daily_quota: 2,
    queryTerms: [
      'model context protocol',
      'sandbox isolation',
      'prompt injection firewall',
      'tool security',
    ],
    keywords: [
      'model context protocol',
      'mcp',
      'sandbox isolation',
      'prompt injection firewall',
      'prompt injection',
      'tool security',
      'sandbox',
      'guardrail',
      'least privilege',
      'capability boundary',
    ],
    excludeKeywords: [],
    weights: { ...DEFAULT_WEIGHTS },
  },
  {
    id: 'self_eval',
    label: '자기개선 · 에이전트 평가 · 저지 보정',
    status: 'active',
    handoff_policy: 'threshold',
    handoff_threshold: 8.0,
    daily_quota: 1,
    queryTerms: [
      'self-improvement',
      'agent evaluation',
      'judge reliability',
      'rubric calibration',
    ],
    keywords: [
      'self-improvement',
      'agent evaluation',
      'judge reliability',
      'rubric calibration',
      'llm-as-a-judge',
      'self-correction',
      'self-reflection',
      'rubric',
      'benchmark',
      'verifier',
    ],
    excludeKeywords: [],
    weights: { ...DEFAULT_WEIGHTS },
  },
  {
    id: 'overconfidence_calibration',
    label: '과신 탐지 · 불확실성 보정',
    status: 'active',
    handoff_policy: 'threshold',
    handoff_threshold: 8.0,
    daily_quota: 1,
    queryTerms: [
      'overconfidence',
      'uncertainty calibration',
      'selective abstention',
      'hallucination detection',
    ],
    keywords: [
      'overconfidence',
      'overconfidence detection',
      'llm agent overconfidence',
      'dog',
      '2612.03206',
      'uncertainty calibration',
      'selective abstention',
      'hallucination detection',
      'confidence calibration',
      'abstention',
      'expected calibration error',
    ],
    excludeKeywords: [],
    weights: { ...DEFAULT_WEIGHTS },
  },
]);

function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  if (detail) error.detail = detail;
  return error;
}

function resolveNowDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function hasTable(db, tableName) {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return Boolean(row);
}

export function paperAxesFilePath(stateRootOrOptions) {
  const root = typeof stateRootOrOptions === 'string'
    ? stateRootOrOptions
    : stateRootOrOptions?.stateRoot;
  if (typeof root !== 'string' || !root.trim()) {
    throw codedError('invalid_state_root', 'stateRoot must be a non-empty path string');
  }
  return path.join(root, 'paper-axes.json');
}

export function validateAxisId(rawId) {
  if (typeof rawId !== 'string') {
    throw codedError('invalid_axis_id', 'axis id must be a string');
  }
  const clean = rawId.trim();
  if (!AXIS_ID_RE.test(clean) || FORBIDDEN_IDS.has(clean)) {
    throw codedError(
      'invalid_axis_id',
      `axis id "${clean}" must match /^[a-z][a-z0-9_-]{1,39}$/ and must not be "all"`,
    );
  }
  return clean;
}

function validateStringList(rawList, { min, max, errorCode, fieldName }) {
  if (!Array.isArray(rawList) || rawList.length < min || rawList.length > max) {
    throw codedError(errorCode, `${fieldName} must be an array of ${min}..${max} strings`);
  }
  const normalized = [];
  const seenLower = new Set();
  for (const item of rawList) {
    if (typeof item !== 'string' || !item.trim()) {
      throw codedError(errorCode, `${fieldName} entries must be non-empty strings`);
    }
    const clean = item.trim().normalize('NFC');
    const folded = clean.toLowerCase();
    if (!seenLower.has(folded)) {
      seenLower.add(folded);
      normalized.push(clean);
    }
  }
  if (normalized.length < min || normalized.length > max) {
    throw codedError(errorCode, `${fieldName} must contain between ${min} and ${max} unique entries`);
  }
  return normalized;
}

function validateWeights(rawWeights) {
  if (rawWeights === undefined || rawWeights === null) {
    return { ...DEFAULT_WEIGHTS };
  }
  if (typeof rawWeights !== 'object' || Array.isArray(rawWeights)) {
    throw codedError('invalid_axis_weights', 'weights must be an object');
  }
  const out = {};
  for (const key of ['title_hit', 'abstract_hit', 'vault_term', 'code_bonus']) {
    const val = rawWeights[key] === undefined ? DEFAULT_WEIGHTS[key] : Number(rawWeights[key]);
    if (!Number.isFinite(val) || val < 0 || val > 50) {
      throw codedError('invalid_axis_weights', `weights.${key} must be a number between 0 and 50`);
    }
    out[key] = val;
  }
  return out;
}

export function validatePaperAxisRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw codedError('invalid_axis_config', 'axis entry must be an object');
  }
  const id = validateAxisId(raw.id);

  if (typeof raw.label !== 'string' || !raw.label.trim()) {
    throw codedError('invalid_axis_label', `axis "${id}" requires a non-empty label`);
  }
  const label = raw.label.trim().normalize('NFC');

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!AXIS_STATUS_SET.has(rawStatus)) {
    throw codedError('invalid_axis_status', `status must be one of: ${AXIS_STATUSES.join(', ')}`);
  }

  const rawPolicy = raw.handoff_policy ?? raw.handoffPolicy;
  const cleanPolicy = typeof rawPolicy === 'string' ? rawPolicy.trim() : '';
  if (!HANDOFF_POLICY_SET.has(cleanPolicy)) {
    throw codedError('invalid_handoff_policy', `handoff_policy must be one of: ${HANDOFF_POLICIES.join(', ')}`);
  }

  const rawThreshold = raw.handoff_threshold ?? raw.handoffThreshold ?? 8.0;
  const numThreshold = typeof rawThreshold === 'number'
    ? rawThreshold
    : (typeof rawThreshold === 'string' && rawThreshold.trim() !== '' ? Number(rawThreshold) : Number.NaN);
  if (!Number.isFinite(numThreshold) || numThreshold < 0 || numThreshold > 50) {
    throw codedError('invalid_handoff_threshold', 'handoff_threshold must be a number between 0 and 50');
  }

  const rawQuota = raw.daily_quota ?? raw.dailyQuota;
  const numQuota = typeof rawQuota === 'number'
    ? rawQuota
    : (typeof rawQuota === 'string' && /^-?\d+$/u.test(rawQuota.trim()) ? Number(rawQuota) : Number.NaN);
  if (!Number.isInteger(numQuota) || numQuota < 1 || numQuota > 20) {
    throw codedError('invalid_daily_quota', 'daily_quota must be an integer between 1 and 20');
  }

  const queryTerms = validateStringList(raw.queryTerms ?? raw.query_terms, {
    min: 1,
    max: 10,
    errorCode: 'invalid_query_terms',
    fieldName: 'queryTerms',
  });
  const keywords = validateStringList(raw.keywords, {
    min: 1,
    max: 30,
    errorCode: 'invalid_keywords',
    fieldName: 'keywords',
  });
  const excludeKeywords = validateStringList(raw.excludeKeywords ?? raw.exclude_keywords ?? [], {
    min: 0,
    max: 30,
    errorCode: 'invalid_exclude_keywords',
    fieldName: 'excludeKeywords',
  });
  const weights = validateWeights(raw.weights);

  return {
    id,
    label,
    status: rawStatus,
    handoff_policy: cleanPolicy,
    handoff_threshold: Number(numThreshold.toFixed(4)),
    daily_quota: numQuota,
    queryTerms,
    keywords,
    excludeKeywords,
    weights,
  };
}

function cloneDefaultAxes(config = null) {
  const configuredList = Array.isArray(config?.synapse?.papers?.axes)
    ? config.synapse.papers.axes.filter((item) => typeof item === 'string' && item.trim())
    : null;
  const configuredSet = configuredList && configuredList.length > 0 ? new Set(configuredList) : null;

  return DEFAULT_PAPER_AXES.map((axis) => ({
    id: axis.id,
    label: axis.label,
    status: configuredSet && !configuredSet.has(axis.id) ? 'paused' : axis.status,
    handoff_policy: axis.handoff_policy,
    handoff_threshold: axis.handoff_threshold,
    daily_quota: axis.daily_quota,
    queryTerms: [...axis.queryTerms],
    keywords: [...axis.keywords],
    excludeKeywords: [...axis.excludeKeywords],
    weights: { ...axis.weights },
  }));
}

function buildByIdMap(axes) {
  const byId = Object.create(null);
  for (const ax of axes) {
    byId[ax.id] = ax;
  }
  return byId;
}

function writePaperAxesAtomic(filePath, axes, nowDate) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.paper-axes-${randomUUID()}.tmp`);
  const payload = {
    schema: PAPER_AXES_SCHEMA,
    updated_at: nowDate.toISOString(),
    axes,
  };
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return payload.updated_at;
}

export function loadPaperAxes({ stateRoot = null, config = null } = {}) {
  const filePath = typeof stateRoot === 'string' && stateRoot.trim()
    ? paperAxesFilePath(stateRoot)
    : null;

  if (!filePath || !existsSync(filePath)) {
    const axes = cloneDefaultAxes(config);
    return {
      schema: PAPER_AXES_SCHEMA,
      source: 'defaults',
      file_path: filePath,
      updated_at: null,
      axes,
      by_id: buildByIdMap(axes),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw codedError('invalid_paper_axes_file', `failed to parse ${filePath}: ${error.message}`);
  }

  const rawAxes = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.axes) ? parsed.axes : null);
  if (!rawAxes || rawAxes.length === 0) {
    throw codedError('invalid_paper_axes_file', 'paper-axes.json must contain a non-empty axes array');
  }

  const seenIds = new Set();
  const axes = [];
  for (const item of rawAxes) {
    const valid = validatePaperAxisRecord(item);
    if (seenIds.has(valid.id)) {
      throw codedError('duplicate_axis_id', `duplicate axis id "${valid.id}" in paper-axes.json`);
    }
    seenIds.add(valid.id);
    axes.push(valid);
  }

  return {
    schema: PAPER_AXES_SCHEMA,
    source: 'file',
    file_path: filePath,
    updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
    axes,
    by_id: buildByIdMap(axes),
  };
}

export function listPaperAxes({
  stateRoot = null,
  config = null,
  dbPath = null,
  db = null,
  days = 14,
  now = () => new Date(),
} = {}) {
  const windowDays = Number.isInteger(days) && days >= 1 && days <= 365 ? days : 14;
  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();
  const cutoffIso = new Date(nowDate.getTime() - windowDays * 86_400_000).toISOString();

  const loaded = loadPaperAxes({ stateRoot, config });
  const targetDbPath = dbPath ?? config?.synapse?.db_path ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);
  const ownsDb = !db && Boolean(targetDbPath && (targetDbPath === ':memory:' || existsSync(targetDbPath)));
  const activeDb = db ?? (ownsDb ? openSynapseDb(targetDbPath, { readOnly: true }) : null);
  const dbExists = Boolean(activeDb);

  const watchStatsByAxis = new Map();
  const handoffStatsByAxis = new Map();

  if (activeDb) {
    try {
      if (hasTable(activeDb, 'paper_watch')) {
        const rows = activeDb.prepare(`
          SELECT
            axis,
            COUNT(*) AS watched_total,
            SUM(CASE WHEN first_seen_at >= ? THEN 1 ELSE 0 END) AS watched_14d,
            SUM(CASE WHEN status = 'candidate' THEN 1 ELSE 0 END) AS candidate_total,
            SUM(CASE WHEN status = 'triaged' THEN 1 ELSE 0 END) AS triaged_total,
            SUM(CASE WHEN status = 'analyzed' THEN 1 ELSE 0 END) AS analyzed_total,
            SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed_total
          FROM paper_watch
          GROUP BY axis
        `).all(cutoffIso);
        for (const r of rows) {
          watchStatsByAxis.set(r.axis, {
            watched_total: Number(r.watched_total ?? 0),
            watched_14d: Number(r.watched_14d ?? 0),
            candidate_total: Number(r.candidate_total ?? 0),
            triaged_total: Number(r.triaged_total ?? 0),
            analyzed_total: Number(r.analyzed_total ?? 0),
            dismissed_total: Number(r.dismissed_total ?? 0),
          });
        }
      }

      if (hasTable(activeDb, 'paper_handoff')) {
        const rows = activeDb.prepare(`
          SELECT
            axis,
            COUNT(*) AS handoff_total,
            SUM(CASE WHEN exported_at >= ? THEN 1 ELSE 0 END) AS handoff_14d
          FROM paper_handoff
          GROUP BY axis
        `).all(cutoffIso);
        for (const r of rows) {
          handoffStatsByAxis.set(r.axis, {
            handoff_total: Number(r.handoff_total ?? 0),
            handoff_14d: Number(r.handoff_14d ?? 0),
          });
        }
      }
    } finally {
      if (ownsDb) activeDb.close();
    }
  }

  const axesOut = loaded.axes.map((ax) => {
    const w = watchStatsByAxis.get(ax.id) ?? {
      watched_total: 0,
      watched_14d: 0,
      candidate_total: 0,
      triaged_total: 0,
      analyzed_total: 0,
      dismissed_total: 0,
    };
    const h = handoffStatsByAxis.get(ax.id) ?? {
      handoff_total: 0,
      handoff_14d: 0,
    };
    return {
      ...ax,
      exclude_keywords: [...ax.excludeKeywords],
      watched_14d: w.watched_14d,
      watched_total: w.watched_total,
      handoff_14d: h.handoff_14d,
      handoff_total: h.handoff_total,
      stats: {
        window_days: windowDays,
        watched_14d: w.watched_14d,
        watched_total: w.watched_total,
        handoff_14d: h.handoff_14d,
        handoff_total: h.handoff_total,
        candidate_total: w.candidate_total,
        triaged_total: w.triaged_total,
        analyzed_total: w.analyzed_total,
        dismissed_total: w.dismissed_total,
      },
    };
  });

  return {
    schema: PAPER_AXES_SCHEMA,
    generated_at: nowIso,
    source: loaded.source,
    file_path: loaded.file_path,
    db_exists: dbExists,
    window_days: windowDays,
    counts: {
      total: axesOut.length,
      active: axesOut.filter((a) => a.status === 'active').length,
      paused: axesOut.filter((a) => a.status === 'paused').length,
      excluded: axesOut.filter((a) => a.status === 'excluded').length,
    },
    axes: axesOut,
  };
}

export function addPaperAxis({
  stateRoot = null,
  config = null,
  axis = null,
  id,
  label,
  status = 'active',
  handoff_policy,
  handoffPolicy,
  handoff_threshold,
  handoffThreshold,
  daily_quota,
  dailyQuota,
  queryTerms,
  query_terms,
  keywords,
  excludeKeywords,
  exclude_keywords,
  weights,
  apply = false,
  now = () => new Date(),
} = {}) {
  const filePath = apply || (typeof stateRoot === 'string' && stateRoot.trim())
    ? paperAxesFilePath(stateRoot)
    : null;
  const loaded = loadPaperAxes({ stateRoot, config });

  const spec = axis && typeof axis === 'object' && !Array.isArray(axis)
    ? {
      status: 'active',
      handoff_policy: 'threshold',
      handoff_threshold: 8.0,
      daily_quota: 1,
      excludeKeywords: [],
      ...axis,
    }
    : {
      id,
      label,
      status: status ?? 'active',
      handoff_policy: handoff_policy ?? handoffPolicy ?? 'threshold',
      handoff_threshold: handoff_threshold ?? handoffThreshold ?? 8.0,
      daily_quota: daily_quota ?? dailyQuota ?? 1,
      queryTerms: queryTerms ?? query_terms,
      keywords,
      excludeKeywords: excludeKeywords ?? exclude_keywords ?? [],
      weights,
    };

  const validated = validatePaperAxisRecord(spec);
  if (Object.hasOwn(loaded.by_id, validated.id)) {
    throw codedError('axis_already_exists', `axis "${validated.id}" already exists`);
  }

  const nextAxes = [...loaded.axes, validated];
  const nowDate = resolveNowDate(now);
  const updatedAt = apply ? writePaperAxesAtomic(filePath, nextAxes, nowDate) : null;

  return {
    schema: PAPER_AXES_SCHEMA,
    mode: apply ? 'apply' : 'dry_run',
    applied: Boolean(apply),
    file_path: filePath,
    updated_at: updatedAt,
    axis: validated,
    axes: nextAxes,
  };
}

export function setPaperAxisStatus({
  stateRoot = null,
  config = null,
  id,
  axisId,
  status,
  apply = false,
  now = () => new Date(),
} = {}) {
  const filePath = apply || (typeof stateRoot === 'string' && stateRoot.trim())
    ? paperAxesFilePath(stateRoot)
    : null;
  const targetId = validateAxisId(id ?? axisId);
  const cleanStatus = typeof status === 'string' ? status.trim() : '';
  if (!AXIS_STATUS_SET.has(cleanStatus)) {
    throw codedError('invalid_axis_status', `status must be one of: ${AXIS_STATUSES.join(', ')}`);
  }

  const loaded = loadPaperAxes({ stateRoot, config });
  const existing = loaded.by_id[targetId];
  if (!existing) {
    throw codedError('axis_not_found', `axis "${targetId}" not found`);
  }

  const updatedAxis = validatePaperAxisRecord({ ...existing, status: cleanStatus });
  const nextAxes = loaded.axes.map((ax) => (ax.id === targetId ? updatedAxis : ax));
  const nowDate = resolveNowDate(now);
  const updatedAt = apply ? writePaperAxesAtomic(filePath, nextAxes, nowDate) : null;

  return {
    schema: PAPER_AXES_SCHEMA,
    mode: apply ? 'apply' : 'dry_run',
    applied: Boolean(apply),
    file_path: filePath,
    updated_at: updatedAt,
    previous_status: existing.status,
    axis: updatedAxis,
    axes: nextAxes,
  };
}

export function mutePaperAxis({
  stateRoot = null,
  config = null,
  id,
  axisId,
  excludeKeywords,
  exclude_keywords,
  keywords,
  replace = false,
  apply = false,
  now = () => new Date(),
} = {}) {
  const filePath = apply || (typeof stateRoot === 'string' && stateRoot.trim())
    ? paperAxesFilePath(stateRoot)
    : null;
  const targetId = validateAxisId(id ?? axisId);
  const incomingRaw = excludeKeywords ?? exclude_keywords ?? keywords;
  const incoming = validateStringList(incomingRaw, {
    min: replace ? 0 : 1,
    max: 30,
    errorCode: 'invalid_exclude_keywords',
    fieldName: 'excludeKeywords',
  });

  const loaded = loadPaperAxes({ stateRoot, config });
  const existing = loaded.by_id[targetId];
  if (!existing) {
    throw codedError('axis_not_found', `axis "${targetId}" not found`);
  }

  const existingFolded = new Set(existing.excludeKeywords.map((kw) => kw.toLowerCase()));
  const added = replace
    ? incoming.filter((kw) => !existingFolded.has(kw.toLowerCase()))
    : incoming.filter((kw) => !existingFolded.has(kw.toLowerCase()));
  const merged = replace ? incoming : [...existing.excludeKeywords, ...added];

  const updatedAxis = validatePaperAxisRecord({
    ...existing,
    excludeKeywords: merged,
  });
  const nextAxes = loaded.axes.map((ax) => (ax.id === targetId ? updatedAxis : ax));
  const nowDate = resolveNowDate(now);
  const updatedAt = apply ? writePaperAxesAtomic(filePath, nextAxes, nowDate) : null;

  return {
    schema: PAPER_AXES_SCHEMA,
    mode: apply ? 'apply' : 'dry_run',
    applied: Boolean(apply),
    file_path: filePath,
    updated_at: updatedAt,
    added_keywords: added,
    axis: updatedAxis,
    axes: nextAxes,
  };
}
