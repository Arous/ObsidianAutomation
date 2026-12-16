import { createHash } from 'node:crypto';
import path from 'node:path';

import { parseNote } from '../note.js';
import { tokenizeKoEn } from '../note-search.js';

const GENERIC_TERM_HEADERS = new Set([
  '용어', 'term', 'terms', '설명', '의미', 'description', 'alias', '비고', '개념',
]);

const NON_REPO_GITHUB_NAMESPACES = new Set([
  'topics', 'trending', 'orgs', 'settings', 'features', 'marketplace', 'explore',
  'sponsors', 'about', 'pricing', 'enterprise', 'collections', 'events', 'login',
  'join', 'search', 'apps', 'blog', 'security', 'customers',
]);

const SECTION_ROLES = new Map([
  ['한계와 위험', 'problem'],
  ['한계와 리스크', 'problem'],
  ['쟁점과 불확실성', 'problem'],
  ['문제와 선행 연구의 빈틈', 'problem'],
  ['저자가 다루지 않은 한계', 'problem'],
  ['개념과 동작 방식', 'mechanism'],
  ['방법', 'mechanism'],
  ['도입 판단', 'question'],
  ['도입 결정', 'question'],
  ['적용 판단', 'question'],
  ['연결과 후속 질문', 'question'],
  ['핵심 용어', 'terms'],
]);

const FRONTMATTER_FALLBACK_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function foldPath(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .toLowerCase();
}

function matchesPrefix(foldedPath, roots) {
  for (const rawRoot of roots ?? []) {
    const root = foldPath(rawRoot);
    if (!root) continue;
    if (foldedPath === root || foldedPath.startsWith(`${root}/`)) return true;
  }
  return false;
}

export function sectionRole(heading) {
  const clean = String(heading ?? '')
    .normalize('NFC')
    .replace(/\*\*|__|`/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return SECTION_ROLES.get(clean) ?? 'general';
}

function addNormalizedPiece(piece, outMap) {
  const display = piece
    .replace(/\*\*|__|`/gu, '')
    .replace(/[:：]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!display || /^[-:| ]+$/u.test(display) || /^\d+$/u.test(display)) return;
  const canonical = display.normalize('NFC').toLowerCase();
  if (canonical.length < 2 || GENERIC_TERM_HEADERS.has(canonical)) return;
  if (!outMap.has(canonical)) {
    outMap.set(canonical, { canonical, display });
  }
}

export function normalizeTermCandidates(rawLabel) {
  const cleaned = String(rawLabel ?? '')
    .replace(/\*\*|__|`/gu, '')
    .replace(/[:：]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || /^[-:| ]+$/u.test(cleaned)) return [];

  const outMap = new Map();
  const slashParts = cleaned.split(/\s+\/\s+/u);
  for (const part of slashParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parenMatch = /^(.+?)\s*[（(]([^()（）]+)[)）]\s*$/u.exec(trimmed);
    if (parenMatch) {
      addNormalizedPiece(parenMatch[1], outMap);
      addNormalizedPiece(parenMatch[2], outMap);
    } else {
      addNormalizedPiece(trimmed, outMap);
    }
  }
  return [...outMap.values()];
}

function extractTerms(body) {
  const match = /^##\s+핵심 용어[ \t]*\r?\n([\s\S]*?)(?=^##\s|(?![\s\S]))/mu.exec(body);
  if (!match) return [];
  const byCanonical = new Map();
  for (const line of match[1].split(/\r?\n/u)) {
    const bullet = /^\s*[-*]\s+\*\*([^*]+)\*\*/u.exec(line)
      ?? /^\s*[-*]\s+`([^`]+)`(?:\s*[:—–-]|$)/u.exec(line);
    const tableCell = !bullet ? /^\s*\|\s*([^|]+?)\s*\|/u.exec(line) : null;
    const raw = bullet?.[1] ?? tableCell?.[1] ?? null;
    if (!raw) continue;
    for (const candidate of normalizeTermCandidates(raw)) {
      if (!byCanonical.has(candidate.canonical)) {
        byCanonical.set(candidate.canonical, candidate);
      }
    }
  }
  return [...byCanonical.values()];
}

function normalizeLinkTarget(raw) {
  const trimmed = String(raw ?? '')
    .split('|')[0]
    .split('#')[0]
    .trim()
    .replace(/\.md$/iu, '')
    .normalize('NFC');
  return trimmed || null;
}

function extractWikilinksFromList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const bracketed = /\[\[([^\]\n]+)\]\]/u.exec(entry);
    const target = normalizeLinkTarget(bracketed ? bracketed[1] : entry);
    if (target) seen.add(target);
  }
  return [...seen];
}

function extractBodyLinks(body) {
  const seen = new Set();
  for (const match of body.matchAll(/(?<!!)\[\[([^\]\n]+)\]\]/gu)) {
    const target = normalizeLinkTarget(match[1]);
    if (!target || target.startsWith('20 첨부/')) continue;
    seen.add(target);
  }
  return [...seen];
}

function extractEntities(rawText, data) {
  const seen = new Map();
  const add = (kind, value) => {
    const key = `${kind}:${value}`;
    if (!seen.has(key)) seen.set(key, { kind, value });
  };

  const sources = [data?.source, data?.code, rawText].filter((v) => typeof v === 'string');
  for (const src of sources) {
    for (const match of src.matchAll(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/giu)) {
      const owner = match[1].toLowerCase();
      const repo = match[2].toLowerCase().replace(/[.,;)>\]"']+$/u, '').replace(/\.git$/u, '');
      if (!repo || repo.startsWith('.') || NON_REPO_GITHUB_NAMESPACES.has(owner)) continue;
      add('github', `${owner}/${repo}`);
    }
    for (const match of src.matchAll(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?/giu)) {
      add('arxiv', match[1]);
    }
    for (const match of src.matchAll(/\barXiv[:\s]+(\d{4}\.\d{4,5})(?:v\d+)?/giu)) {
      add('arxiv', match[1]);
    }
  }
  if (typeof data?.paper_id === 'string' || typeof data?.paper_id === 'number') {
    const idMatch = /(\d{4}\.\d{4,5})/u.exec(String(data.paper_id));
    if (idMatch) add('arxiv', idMatch[1]);
  }
  return [...seen.values()];
}

function splitLongText(text, maxChars) {
  if (text.length <= maxChars) return [text];
  const out = [];
  let buf = '';
  const pushSlice = (piece) => {
    for (let i = 0; i < piece.length; i += maxChars) {
      const part = piece.slice(i, i + maxChars).trim();
      if (part) out.push(part);
    }
  };
  for (const para of text.split(/\n{2,}/u)) {
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (candidate.length <= maxChars) {
      buf = candidate;
      continue;
    }
    if (buf) {
      out.push(buf);
      buf = '';
    }
    if (para.length <= maxChars) {
      buf = para;
      continue;
    }
    for (const line of para.split('\n')) {
      const nextLine = buf ? `${buf}\n${line}` : line;
      if (nextLine.length <= maxChars) {
        buf = nextLine;
      } else {
        if (buf) {
          out.push(buf);
          buf = '';
        }
        if (line.length <= maxChars) buf = line;
        else pushSlice(line);
      }
    }
  }
  if (buf) out.push(buf);
  return out;
}

function extractSummary(data, body) {
  if (typeof data?.summary === 'string' && data.summary.trim().length > 40) {
    return data.summary.replace(/\s+/gu, ' ').trim().slice(0, 420);
  }
  const abstractMatch = />\s*\[!abstract\][^\n]*\n((?:>.*\n?)+)/u.exec(body);
  if (abstractMatch) {
    return abstractMatch[1]
      .replace(/^>\s?/gmu, ' ')
      .replace(/\[\^[^\]]+\]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 420);
  }
  return body
    .replace(/^#.*$/gmu, '')
    .replace(/\[\^[^\]]+\]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 420);
}

function safeParseNote(rawText) {
  try {
    return { ...parseNote(rawText), parseWarning: null };
  } catch (error) {
    const source = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
    const match = FRONTMATTER_FALLBACK_RE.exec(source);
    const data = {};
    if (match) {
      for (const line of match[1].split(/\r?\n/u)) {
        const kv = /^([A-Za-z0-9_]+):\s*(.+)$/u.exec(line);
        if (kv) data[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/gu, '');
      }
    }
    return {
      data,
      body: match ? source.slice(match[0].length) : source,
      parseWarning: error?.code ?? error?.message ?? 'yaml_parse_error',
    };
  }
}

export function parseVaultNote(relativePath, rawText, {
  localOnlyRoots = [],
  maxChunkChars = 1200,
  minChunkChars = 80,
} = {}) {
  const normalizedPath = String(relativePath).normalize('NFC').replaceAll('\\', '/');
  const { data, body, parseWarning } = safeParseNote(rawText);

  const headingMatch = /^#\s+(.+)$/mu.exec(body);
  const title = (headingMatch?.[1] ?? (typeof data.title === 'string' ? data.title : path.posix.basename(normalizedPath, '.md'))).trim();
  const rawGithubStars = data.github_stars;
  const parsedGithubStars = rawGithubStars != null && typeof rawGithubStars !== 'boolean' && String(rawGithubStars).trim() !== ''
    ? Number(rawGithubStars)
    : Number.NaN;
  const githubStars = Number.isInteger(parsedGithubStars) ? parsedGithubStars : null;
  const kind = data.paper_id ? 'paper' : githubStars !== null ? 'repo' : 'other';
  const folded = foldPath(normalizedPath);
  const localOnly = data.local_only === true
    || data.local_only === 'true'
    || folded.startsWith('lore/')
    || matchesPrefix(folded, localOnlyRoots);
  const synapseExternal = typeof data.synapse_external === 'string'
    ? data.synapse_external.trim().toLowerCase()
    : null;
  const primaryTopic = typeof data.primary_topic === 'string' ? data.primary_topic.trim() : null;
  const summary = extractSummary(data, body);
  const classificationLocked = data.classification_locked === true || data.classification_locked === 'true';
  const paperId = data.paper_id != null ? String(data.paper_id).trim() : null;
  const codeUrl = typeof data.code === 'string' ? data.code.trim() : null;

  const chunks = [];
  for (const sec of body.split(/(?:^|\r?\n)(?=## )/u)) {
    const secHeading = /^##\s+(.+)$/mu.exec(sec)?.[1]?.trim() ?? '_lead';
    if (secHeading === '출처') continue;
    const role = sectionRole(secHeading);
    for (const part of splitLongText(sec, maxChunkChars)) {
      const text = part.trim();
      if (text.length < minChunkChars) continue;
      chunks.push({
        ord: chunks.length,
        section: secHeading,
        role,
        contentHash: sha256(`${title}\n${secHeading}\n${text}`),
        text,
        tokensKoEn: tokenizeKoEn(text).join(' '),
      });
    }
  }

  const terms = extractTerms(body);
  const entities = extractEntities(rawText, data);
  const bodyLinks = extractBodyLinks(body);
  const legacyRelated = extractWikilinksFromList(data.related_notes);
  const synapseLinks = extractWikilinksFromList(data.synapse_links);

  const bodyHash = sha256(body);
  const metaHash = sha256(JSON.stringify({
    title, kind, primaryTopic, summary, localOnly, synapseExternal,
    classificationLocked, paperId, codeUrl, githubStars,
    legacyRelated, synapseLinks, bodyLinks, terms, entities,
  }));

  return {
    path: normalizedPath,
    title,
    kind,
    primaryTopic,
    summary,
    localOnly,
    synapseExternal,
    classificationLocked,
    paperId,
    codeUrl,
    githubStars,
    chunks,
    terms,
    entities,
    bodyLinks,
    legacyRelated,
    synapseLinks,
    bodyHash,
    metaHash,
    parseWarning,
  };
}
