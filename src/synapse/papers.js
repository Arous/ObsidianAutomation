import { existsSync } from 'node:fs';
import path from 'node:path';

import { kstDateString } from '../jev-shadow.js';
import { tokenizeKoEn } from '../note-search.js';
import { parseGithubUrl } from '../url-normalize.js';
import { recordSynapseRun } from './activity.js';
import { openSynapseDb } from './schema.js';

export const DEFAULT_ARXIV_API_URL = 'https://export.arxiv.org/api/query';
export const DEFAULT_ARXIV_TIMEOUT_MS = 15_000;
const MAX_ATOM_BYTES = 2 * 1024 * 1024;
const LIVE_POLITE_DELAY_MS = 500;

export const PAPER_STATUSES = Object.freeze([
  'candidate',
  'triaged',
  'analyzed',
  'dismissed',
]);

const PAPER_STATUS_SET = new Set(PAPER_STATUSES);

const NON_REPO_GITHUB_NAMESPACES = new Set([
  'topics', 'trending', 'orgs', 'settings', 'features', 'marketplace', 'explore',
  'sponsors', 'about', 'pricing', 'enterprise', 'collections', 'events', 'login',
  'join', 'search', 'apps', 'blog', 'security', 'customers',
]);

const XML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

export const PAPER_AXES = Object.freeze({
  harness: Object.freeze({
    label: '에이전트 하네스 · 코딩 에이전트',
    queryTerms: Object.freeze([
      'agent harness',
      'coding agent',
      'multi-agent workflow',
      'tool-use loop',
    ]),
    keywords: Object.freeze([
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
    ]),
    weights: Object.freeze({
      title_hit: 2.0,
      abstract_hit: 1.0,
      vault_term: 0.5,
      code_bonus: 1.0,
    }),
  }),
  self_eval: Object.freeze({
    label: '자기개선 · 에이전트 평가 · 저지 보정',
    queryTerms: Object.freeze([
      'self-improvement',
      'agent evaluation',
      'judge reliability',
      'rubric calibration',
    ]),
    keywords: Object.freeze([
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
    ]),
    weights: Object.freeze({
      title_hit: 2.0,
      abstract_hit: 1.0,
      vault_term: 0.5,
      code_bonus: 1.0,
    }),
  }),
  memory_context: Object.freeze({
    label: '에이전트 메모리 · 컨텍스트 압축',
    queryTerms: Object.freeze([
      'agent memory',
      'context compression',
      'compaction',
      'retrieval memory',
    ]),
    keywords: Object.freeze([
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
    ]),
    weights: Object.freeze({
      title_hit: 2.0,
      abstract_hit: 1.0,
      vault_term: 0.5,
      code_bonus: 1.0,
    }),
  }),
  tool_boundary: Object.freeze({
    label: 'MCP · 샌드박스 · 도구 보안 경계',
    queryTerms: Object.freeze([
      'model context protocol',
      'sandbox isolation',
      'prompt injection firewall',
      'tool security',
    ]),
    keywords: Object.freeze([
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
    ]),
    weights: Object.freeze({
      title_hit: 2.0,
      abstract_hit: 1.0,
      vault_term: 0.5,
      code_bonus: 1.0,
    }),
  }),
  overconfidence_calibration: Object.freeze({
    label: '과신 탐지 · 불확실성 보정',
    queryTerms: Object.freeze([
      'overconfidence',
      'uncertainty calibration',
      'selective abstention',
      'hallucination detection',
    ]),
    keywords: Object.freeze([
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
    ]),
    weights: Object.freeze({
      title_hit: 2.0,
      abstract_hit: 1.0,
      vault_term: 0.5,
      code_bonus: 1.0,
    }),
  }),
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

function resolveNowDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function decodeXmlEntities(text) {
  return String(text ?? '').replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gu,
    (full, hex, dec, named) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      return XML_NAMED_ENTITIES[named] ?? full;
    },
  );
}

function extractXmlText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const parts = [];
  let cursor = 0;
  for (const match of raw.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/gu)) {
    const before = raw.slice(cursor, match.index);
    if (before) parts.push(decodeXmlEntities(before.replace(/<[^>]+>/gu, ' ')));
    parts.push(match[1]);
    cursor = match.index + match[0].length;
  }
  const tail = raw.slice(cursor);
  if (tail) parts.push(decodeXmlEntities(tail.replace(/<[^>]+>/gu, ' ')));
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

function extractTagContent(xmlBlock, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'iu').exec(xmlBlock);
  return match ? extractXmlText(match[1]) : '';
}

function extractTagAttributes(attrText) {
  const attrs = {};
  for (const match of attrText.matchAll(/([A-Za-z_][A-Za-z0-9_:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) {
    attrs[match[1].toLowerCase()] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

/**
 * Normalize an arXiv paper identifier, removing version suffix (e.g. v1).
 */
export function normalizePaperId(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text || /arxiv\.org\/api\/errors/iu.test(text)) return null;
  const modern = /(?:arxiv\.org\/(?:abs|pdf|html)\/|arXiv[:\s]+|^)(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?(?:[?#\s]|$)/iu.exec(text)
    ?? /(\d{4}\.\d{4,5})(?:v\d+)?/u.exec(text);
  if (modern) return modern[1];
  const legacy = /(?:arxiv\.org\/(?:abs|pdf|html)\/|arXiv[:\s]+|^)([a-z-]+(?:\.[a-z-]+)?\/\d{7})(?:v\d+)?(?:\.pdf)?(?:[?#\s]|$)/iu.exec(text);
  if (legacy) return legacy[1].toLowerCase();
  return null;
}

function extractGithubRepoUrl(texts) {
  for (const src of texts) {
    if (typeof src !== 'string' || !src) continue;
    for (const match of src.matchAll(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)/giu)) {
      const owner = match[1];
      const rawRepo = match[2].replace(/[.,;)>\]"']+$/u, '').replace(/\.git$/iu, '');
      if (!rawRepo || rawRepo === '.' || rawRepo === '..' || rawRepo.startsWith('.')) continue;
      if (NON_REPO_GITHUB_NAMESPACES.has(owner.toLowerCase())) continue;
      const parsed = parseGithubUrl(`https://github.com/${owner}/${rawRepo}`);
      if (parsed && parsed.kind === 'repo') {
        return `https://github.com/${parsed.owner}/${parsed.repo}`;
      }
    }
  }
  return null;
}

function validateAxis(axis, { allowAll = true } = {}) {
  if (typeof axis !== 'string' || !axis.trim()) {
    throw codedError('invalid_axis', String(axis));
  }
  const clean = axis.trim();
  if (clean === 'all') {
    if (!allowAll) throw codedError('invalid_axis', clean);
    return 'all';
  }
  if (!Object.hasOwn(PAPER_AXES, clean)) {
    throw codedError('invalid_axis', clean);
  }
  return clean;
}

function validateBoundedInt(value, min, max, errorCode) {
  const num = typeof value === 'number'
    ? value
    : (typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value) : Number.NaN);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw codedError(errorCode, `must be an integer between ${min} and ${max}`);
  }
  return num;
}

function validatePaperStatus(status) {
  if (typeof status !== 'string' || !PAPER_STATUS_SET.has(status.trim())) {
    throw codedError('invalid_paper_status', `status must be one of: ${PAPER_STATUSES.join(', ')}`);
  }
  return status.trim();
}

function validateArxivEndpoint(baseUrl, fetchImpl = globalThis.fetch) {
  const candidate = (typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_ARXIV_API_URL)
    .replace(/\/+$/u, '');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw codedError('unsafe_endpoint', `invalid URL: ${candidate}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw codedError('unsafe_endpoint', 'endpoint must not include credentials, query, or hash');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol === 'https:'
    && host === 'export.arxiv.org'
    && !parsed.port
    && parsed.pathname === '/api/query'
  ) {
    return candidate;
  }
  const isCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;
  if (
    isCustomFetch
    && ['http:', 'https:'].includes(parsed.protocol)
    && ['127.0.0.1', 'localhost'].includes(host)
  ) {
    return candidate;
  }
  throw codedError('unsafe_endpoint', `blocked endpoint: ${candidate}`);
}

/**
 * Decode an arXiv Atom XML feed into normalized paper entry records.
 */
export function parseArxivAtom(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return [];
  const entries = [];

  for (const match of xmlText.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/giu)) {
    const block = match[1];
    const rawId = extractTagContent(block, 'id');
    const title = extractTagContent(block, 'title');
    if (/arxiv\.org\/api\/errors/iu.test(rawId) || title.toLowerCase() === 'error') {
      continue;
    }

    const links = [];
    for (const linkMatch of block.matchAll(/<link\b([^>]*)\/?>/giu)) {
      const attrs = extractTagAttributes(linkMatch[1]);
      if (attrs.href) links.push(attrs);
    }

    let paperId = normalizePaperId(rawId);
    if (!paperId) {
      for (const link of links) {
        paperId = normalizePaperId(link.href);
        if (paperId) break;
      }
    }
    if (!paperId) continue;

    const authors = [];
    for (const authorMatch of block.matchAll(/<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/giu)) {
      const name = extractTagContent(authorMatch[1], 'name');
      if (name) authors.push(name);
    }

    const publishedAt = extractTagContent(block, 'published')
      || extractTagContent(block, 'updated')
      || null;
    const abstract = extractTagContent(block, 'summary');
    const comment = extractTagContent(block, 'arxiv:comment');

    const canonicalUrl = `https://arxiv.org/abs/${paperId}`;

    const codeUrl = extractGithubRepoUrl([
      ...links.map((l) => l.href),
      comment,
      abstract,
    ]);

    entries.push({
      paper_id: paperId,
      source: 'arxiv',
      title: title || `arXiv:${paperId}`,
      authors,
      published_at: publishedAt,
      abstract,
      url: canonicalUrl,
      code_url: codeUrl,
    });
  }

  return entries;
}

/**
 * Build an SSRF-validated arXiv Atom API query URL for an axis or 'all'.
 */
export function buildArxivQueryUrl(axis, {
  maxResults = 25,
  baseUrl = DEFAULT_ARXIV_API_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const validAxis = validateAxis(axis, { allowAll: true });
  const validMaxResults = validateBoundedInt(maxResults, 1, 100, 'invalid_max_results');
  const safeBase = validateArxivEndpoint(baseUrl, fetchImpl);

  const axisKeys = validAxis === 'all' ? Object.keys(PAPER_AXES) : [validAxis];
  const terms = [];
  for (const key of axisKeys) {
    for (const term of PAPER_AXES[key].queryTerms) {
      const clean = term.replaceAll('"', '').trim();
      if (clean) terms.push(`all:"${clean}"`);
    }
  }

  const url = new URL(safeBase);
  url.searchParams.set('search_query', terms.join(' OR '));
  url.searchParams.set('start', '0');
  url.searchParams.set('max_results', String(validMaxResults));
  url.searchParams.set('sortBy', 'submittedDate');
  url.searchParams.set('sortOrder', 'descending');
  return url.toString();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const COMPILED_KEYWORD_PATTERNS = (() => {
  const cache = new Map();
  for (const axisSpec of Object.values(PAPER_AXES)) {
    for (const kw of axisSpec.keywords) {
      const lower = kw.toLowerCase();
      if (cache.has(lower)) continue;
      // Use alphanumeric boundaries so short keywords like "dog" or "mcp" avoid substring false positives.
      cache.set(lower, new RegExp(`(?<![a-z0-9])${escapeRegExp(lower)}(?![a-z0-9])`, 'iu'));
    }
  }
  return cache;
})();

function matchesKeyword(textLower, keywordLower) {
  const pattern = COMPILED_KEYWORD_PATTERNS.get(keywordLower);
  return pattern ? pattern.test(textLower) : textLower.includes(keywordLower);
}

function computeAxisKeywordHits(titleLower, abstractLower, axisKey) {
  const axisSpec = PAPER_AXES[axisKey];
  const w = axisSpec.weights;
  let hits = 0;
  for (const kw of axisSpec.keywords) {
    const kwLower = kw.toLowerCase();
    if (matchesKeyword(titleLower, kwLower)) {
      hits += w.title_hit;
    } else if (matchesKeyword(abstractLower, kwLower)) {
      hits += w.abstract_hit;
    }
  }
  return Number(hits.toFixed(4));
}

function buildVaultTermIndex(db) {
  const singleTerms = new Map();
  const phraseTerms = [];
  if (hasTable(db, 'term')) {
    const rows = db.prepare('SELECT id, canonical, df FROM term WHERE df > 0').all();
    for (const row of rows) {
      const canonical = String(row.canonical ?? '').normalize('NFC').trim().toLowerCase();
      if (canonical.length < 2) continue;
      const entry = { id: row.id, canonical, df: Number(row.df) || 1 };
      if (!/\s/u.test(canonical)) {
        singleTerms.set(canonical, entry);
      } else {
        const parts = tokenizeKoEn(canonical);
        if (parts.length > 0) phraseTerms.push({ ...entry, parts });
      }
    }
  }

  const termToNoteIds = new Map();
  if (hasTable(db, 'note_term')) {
    for (const row of db.prepare('SELECT note_id, term_id FROM note_term').all()) {
      let list = termToNoteIds.get(row.term_id);
      if (!list) {
        list = [];
        termToNoteIds.set(row.term_id, list);
      }
      list.push(row.note_id);
    }
  }

  return { singleTerms, phraseTerms, termToNoteIds };
}

function scoreVaultTermOverlap(paper, termIndex, noteRows, weights) {
  const combined = `${paper.title}\n${paper.abstract}`.normalize('NFC').toLowerCase();
  const tokenSet = new Set(tokenizeKoEn(combined));
  const matchedTermIds = [];
  let overlapScore = 0;

  for (const token of tokenSet) {
    const entry = termIndex.singleTerms.get(token);
    if (!entry) continue;
    matchedTermIds.push(entry.id);
    overlapScore += weights.vault_term / Math.log2(2 + Math.max(1, entry.df));
  }

  for (const phrase of termIndex.phraseTerms) {
    if (!phrase.parts.every((part) => tokenSet.has(part))) continue;
    if (!combined.includes(phrase.canonical)) continue;
    matchedTermIds.push(phrase.id);
    overlapScore += weights.vault_term / Math.log2(2 + Math.max(1, phrase.df));
  }

  const noteHitCounts = new Map();
  for (const termId of matchedTermIds) {
    for (const noteId of termIndex.termToNoteIds.get(termId) ?? []) {
      noteHitCounts.set(noteId, (noteHitCounts.get(noteId) ?? 0) + 1);
    }
  }

  if (noteHitCounts.size === 0 && noteRows.length > 0) {
    for (const note of noteRows) {
      const titleTokens = tokenizeKoEn(note.title ?? '');
      let hits = 0;
      for (const tok of titleTokens) {
        if (tok.length >= 2 && tokenSet.has(tok)) hits += 1;
      }
      if (hits > 0) noteHitCounts.set(note.id, hits);
    }
  }

  const matchedNoteIds = [...noteHitCounts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]))
    .slice(0, 5)
    .map(([id]) => id);

  return {
    termOverlap: Number(Math.min(5, overlapScore).toFixed(4)),
    matchedNoteIds,
  };
}

function scorePaperEntry(entry, { requestedAxis, activeAxes, termIndex, noteRows }) {
  const titleLower = entry.title.toLowerCase();
  const abstractLower = entry.abstract.toLowerCase();

  let bestAxis = requestedAxis === 'all'
    ? (entry.fetchedAxis && activeAxes.includes(entry.fetchedAxis) ? entry.fetchedAxis : activeAxes[0])
    : requestedAxis;
  let bestAxisHits = 0;

  if (requestedAxis !== 'all') {
    bestAxisHits = computeAxisKeywordHits(titleLower, abstractLower, requestedAxis);
  } else {
    for (const ax of activeAxes) {
      const hits = computeAxisKeywordHits(titleLower, abstractLower, ax);
      if (hits > bestAxisHits || (hits === bestAxisHits && hits > 0 && ax === entry.fetchedAxis)) {
        bestAxisHits = hits;
        bestAxis = ax;
      }
    }
  }

  const weights = PAPER_AXES[bestAxis].weights;
  const { termOverlap, matchedNoteIds } = scoreVaultTermOverlap(entry, termIndex, noteRows, weights);
  const codeBonus = entry.code_url ? weights.code_bonus : 0;
  const totalScore = Number((bestAxisHits + termOverlap + codeBonus).toFixed(4));

  return {
    paper_id: entry.paper_id,
    source: entry.source,
    axis: bestAxis,
    axis_label: PAPER_AXES[bestAxis].label,
    title: entry.title,
    authors: entry.authors,
    published_at: entry.published_at,
    abstract: entry.abstract,
    url: entry.url,
    code_url: entry.code_url,
    score: totalScore,
    score_breakdown: {
      axis_keyword_hits: bestAxisHits,
      vault_term_overlap: termOverlap,
      has_code_bonus: codeBonus,
    },
    status: 'candidate',
    matched_note_ids: matchedNoteIds,
  };
}

function resolveActiveAxes(config) {
  const configured = config?.synapse?.papers?.axes;
  if (Array.isArray(configured) && configured.length > 0) {
    const valid = configured.filter((ax) => typeof ax === 'string' && Object.hasOwn(PAPER_AXES, ax));
    if (valid.length > 0) return valid;
  }
  return Object.keys(PAPER_AXES);
}

async function fetchAxisFeed(url, { axisKey, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Accept: 'application/atom+xml, application/xml, text/xml;q=0.9',
        'User-Agent': 'ObsidianAutomation-Synapse/3.0',
      },
    });
    if (!response.ok) {
      return {
        entries: [],
        error: { axis: axisKey, code: `http_${response.status}`, status: response.status },
      };
    }
    const xml = await response.text();
    if (Buffer.byteLength(xml, 'utf8') > MAX_ATOM_BYTES) {
      return {
        entries: [],
        error: { axis: axisKey, code: 'arxiv_response_too_large' },
      };
    }
    return { entries: parseArxivAtom(xml), error: null };
  } catch (error) {
    const code = controller.signal.aborted
      ? 'arxiv_timeout'
      : (error?.code ?? 'fetch_failed');
    return {
      entries: [],
      error: { axis: axisKey, code, detail: error?.message ?? code },
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonArrayColumn(raw, fallbackCommaSplit = false) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to legacy plain-string handling.
    }
  }
  return fallbackCommaSplit
    ? trimmed.split(/\s*,\s*/u).filter(Boolean)
    : [];
}

function hydratePaperRow(row) {
  return {
    paper_id: row.paper_id,
    source: row.source,
    axis: row.axis,
    axis_label: PAPER_AXES[row.axis]?.label ?? row.axis,
    title: row.title,
    authors: parseJsonArrayColumn(row.authors, true),
    published_at: row.published_at ?? null,
    abstract: row.abstract,
    url: row.url,
    code_url: row.code_url ?? null,
    score: Number(row.score ?? 0),
    status: row.status,
    matched_note_ids: parseJsonArrayColumn(row.matched_note_ids, false),
    note_path: row.note_path ?? null,
    first_seen_at: row.first_seen_at,
    updated_at: row.updated_at,
  };
}

/**
 * Fetch arXiv feeds across configured axes, deduplicate against vault notes and paper_watch,
 * score relevance, and optionally persist top candidates inside a SQLite transaction.
 */
export async function watchPapers({
  config,
  stateRoot,
  dbPath = null,
  axis = 'all',
  maxResults = null,
  dailyLimit = null,
  apply = false,
  baseUrl = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_ARXIV_TIMEOUT_MS,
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

  const validAxis = validateAxis(axis, { allowAll: true });
  const rawMaxResults = maxResults !== null && maxResults !== undefined
    ? maxResults
    : (config?.synapse?.papers?.max_results_per_axis ?? 25);
  const effectiveMaxResults = validateBoundedInt(rawMaxResults, 1, 100, 'invalid_max_results');

  const rawDailyLimit = dailyLimit !== null && dailyLimit !== undefined
    ? dailyLimit
    : (config?.synapse?.papers?.daily_candidates ?? 5);
  const effectiveDailyLimit = validateBoundedInt(rawDailyLimit, 1, 50, 'invalid_daily_limit');

  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.trunc(Number(timeoutMs))
    : DEFAULT_ARXIV_TIMEOUT_MS;

  if (typeof fetchImpl !== 'function') {
    throw codedError('invalid_fetch', 'fetchImpl must be a function');
  }

  const effectiveBaseUrl = baseUrl ?? config?.synapse?.papers?.base_url ?? DEFAULT_ARXIV_API_URL;
  validateArxivEndpoint(effectiveBaseUrl, fetchImpl);

  const activeAxes = resolveActiveAxes(config);
  const axesToFetch = validAxis === 'all' ? activeAxes : [validAxis];
  const isCustomFetch = fetchImpl !== globalThis.fetch;

  // Fetch all feeds strictly BEFORE opening any SQLite transaction.
  const fetchedByPaperId = new Map();
  const errors = [];
  for (let i = 0; i < axesToFetch.length; i += 1) {
    if (i > 0 && !isCustomFetch) {
      await sleep(LIVE_POLITE_DELAY_MS);
    }
    const ax = axesToFetch[i];
    const queryUrl = buildArxivQueryUrl(ax, {
      maxResults: effectiveMaxResults,
      baseUrl: effectiveBaseUrl,
      fetchImpl,
    });
    const { entries, error } = await fetchAxisFeed(queryUrl, {
      axisKey: ax,
      fetchImpl,
      timeoutMs: effectiveTimeoutMs,
    });
    if (error) errors.push(error);
    for (const entry of entries) {
      if (!fetchedByPaperId.has(entry.paper_id)) {
        fetchedByPaperId.set(entry.paper_id, { ...entry, fetchedAxis: ax });
      }
    }
  }

  const fetchedEntries = [...fetchedByPaperId.values()];
  const fetchedCount = fetchedEntries.length;

  const nowDate = resolveNowDate(now);
  const nowIso = nowDate.toISOString();
  const todayKst = kstDateString(nowDate);

  const db = openSynapseDb(targetDbPath);
  try {
    const noteRows = hasTable(db, 'note')
      ? db.prepare('SELECT id, paper_id, title, primary_topic FROM note').all()
      : [];
    const existingNotePaperIds = new Set();
    for (const row of noteRows) {
      const normalized = normalizePaperId(row.paper_id);
      if (normalized) existingNotePaperIds.add(normalized);
      else if (typeof row.paper_id === 'string' && row.paper_id.trim()) {
        existingNotePaperIds.add(row.paper_id.trim());
      }
    }

    const existingWatchPaperIds = new Set();
    if (hasTable(db, 'paper_watch')) {
      for (const row of db.prepare('SELECT paper_id FROM paper_watch').all()) {
        const normalized = normalizePaperId(row.paper_id);
        existingWatchPaperIds.add(normalized ?? row.paper_id);
      }
    }

    const unseenEntries = [];
    let deduplicated = 0;
    for (const entry of fetchedEntries) {
      if (existingNotePaperIds.has(entry.paper_id) || existingWatchPaperIds.has(entry.paper_id)) {
        deduplicated += 1;
        continue;
      }
      unseenEntries.push(entry);
    }

    const termIndex = buildVaultTermIndex(db);
    const scored = unseenEntries.map((entry) => scorePaperEntry(entry, {
      requestedAxis: validAxis,
      activeAxes,
      termIndex,
      noteRows,
    }));

    scored.sort((a, b) => (
      (b.score - a.score)
      || String(b.published_at ?? '').localeCompare(String(a.published_at ?? ''))
      || a.paper_id.localeCompare(b.paper_id)
    ));

    const candidates = scored.slice(0, effectiveDailyLimit);
    let savedCount = 0;

    if (apply && candidates.length > 0) {
      const upsertStmt = db.prepare(`
        INSERT INTO paper_watch (
          paper_id, source, axis, title, authors, published_at,
          abstract, url, code_url, score, status, matched_note_ids,
          note_path, first_seen_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, NULL, ?, ?)
        ON CONFLICT(paper_id) DO UPDATE SET
          axis = excluded.axis,
          title = excluded.title,
          authors = excluded.authors,
          published_at = excluded.published_at,
          abstract = excluded.abstract,
          url = excluded.url,
          code_url = excluded.code_url,
          score = excluded.score,
          matched_note_ids = excluded.matched_note_ids,
          updated_at = excluded.updated_at
      `);

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of candidates) {
          upsertStmt.run(
            item.paper_id,
            item.source,
            item.axis,
            item.title,
            JSON.stringify(item.authors),
            item.published_at,
            item.abstract,
            item.url,
            item.code_url,
            item.score,
            JSON.stringify(item.matched_note_ids),
            nowIso,
            nowIso,
          );
          savedCount += 1;
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }

      if (savedCount > 0) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    }

    const durationMs = Math.round(performance.now() - t0);
    recordSynapseRun(db, {
      ts: nowIso,
      kst_date: todayKst,
      command: 'papers',
      mode: apply ? 'apply' : 'dry_run',
      ok: errors.length === 0 ? 1 : 0,
      duration_ms: durationMs,
      notes_scanned: fetchedCount,
      notes_changed: savedCount,
      notes_skipped: deduplicated,
      errors_count: errors.length,
      summary_json: {
        axis: validAxis,
        fetched: fetchedCount,
        deduplicated,
        candidates_count: candidates.length,
        saved_count: savedCount,
        error_codes: [...new Set(errors.map((e) => e.code))],
      },
    });

    return {
      mode: apply ? 'apply' : 'dry_run',
      axis: validAxis,
      fetched: fetchedCount,
      deduplicated,
      candidates_count: candidates.length,
      saved_count: savedCount,
      papers: candidates,
      errors,
      duration_ms: durationMs,
    };
  } finally {
    db.close();
  }
}

/**
 * List watched papers filtered by optional status/axis, handling unmigrated v1/v2 read-only DBs safely.
 */
export function listPapers({
  db,
  status = null,
  axis = null,
  limit = 20,
} = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  const validStatus = status !== null && status !== undefined ? validatePaperStatus(status) : null;
  const rawAxis = axis !== null && axis !== undefined ? validateAxis(axis, { allowAll: true }) : null;
  const validAxis = rawAxis && rawAxis !== 'all' ? rawAxis : null;
  const validLimit = validateBoundedInt(limit, 1, 100, 'invalid_limit');

  if (!hasTable(db, 'paper_watch')) {
    return { papers_total: 0, papers: [] };
  }

  const clauses = [];
  const params = [];
  if (validStatus) {
    clauses.push('status = ?');
    params.push(validStatus);
  }
  if (validAxis) {
    clauses.push('axis = ?');
    params.push(validAxis);
  }
  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM paper_watch ${whereSql}`).get(...params);
  const rows = db.prepare(`
    SELECT *
    FROM paper_watch
    ${whereSql}
    ORDER BY score DESC, updated_at DESC, paper_id ASC
    LIMIT ?
  `).all(...params, validLimit);

  return {
    papers_total: Number(totalRow?.c ?? 0),
    papers: rows.map(hydratePaperRow),
  };
}

/**
 * Update triage status (and optional note_path) for a watched paper.
 */
export function triagePaper({
  db,
  paperId,
  status,
  notePath = null,
  now = () => new Date(),
} = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  if (typeof paperId !== 'string' || !paperId.trim()) {
    throw codedError('invalid_paper_id', 'paperId is required');
  }
  const rawId = paperId.trim();
  const normalizedId = normalizePaperId(rawId) ?? rawId;
  const validStatus = validatePaperStatus(status);
  const normalizedNotePath = typeof notePath === 'string' && notePath.trim()
    ? notePath.trim().normalize('NFC').replaceAll('\\', '/')
    : null;

  if (!hasTable(db, 'paper_watch')) {
    throw codedError('paper_not_found', normalizedId);
  }

  const updatedAt = resolveNowDate(now).toISOString();
  const updateStmt = db.prepare(`
    UPDATE paper_watch
    SET status = ?,
        note_path = COALESCE(?, note_path),
        updated_at = ?
    WHERE paper_id = ?
    RETURNING *
  `);

  const updated = updateStmt.get(validStatus, normalizedNotePath, updatedAt, normalizedId)
    ?? (normalizedId !== rawId ? updateStmt.get(validStatus, normalizedNotePath, updatedAt, rawId) : null);

  if (!updated) {
    throw codedError('paper_not_found', normalizedId);
  }

  return hydratePaperRow(updated);
}
