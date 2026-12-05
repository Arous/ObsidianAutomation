import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { parseNote } from './note.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_DEPTH = 8;
const MAX_ERRORS = 50;
const DEFAULT_SNIPPETS = 2;
const MAX_SNIPPETS = 3;
const MAX_SNIPPET_LENGTH = 240;
const FILE_READ_CONCURRENCY = 24;
const BM25_K1 = 1.2;
const PHRASE_BONUS = 4.0;
const SCHEMA_VERSION = 'obsidian-automation.note-search.v2';

const DEFAULT_FIELDS = Object.freeze([
  'title',
  'primary_topic',
  'secondary_topics',
  'note_type',
  'verdict',
  'classification_confidence',
  'summary',
  'source',
]);

const RESULT_FRONTMATTER_FIELDS = Object.freeze([
  'title',
  'primary_topic',
  'secondary_topics',
  'resource_form',
  'tags',
  'summary',
  'updated',
  'source',
]);

const BM25F_FIELDS = Object.freeze([
  Object.freeze({ name: 'title_slug', weight: 5.0, b: 0.30 }),
  Object.freeze({ name: 'primary_topic', weight: 4.0, b: 0.00 }),
  Object.freeze({ name: 'tags_entities', weight: 3.5, b: 0.20 }),
  Object.freeze({ name: 'secondary_topics', weight: 3.0, b: 0.10 }),
  Object.freeze({ name: 'summary', weight: 2.5, b: 0.50 }),
  Object.freeze({ name: 'body', weight: 1.0, b: 0.75 }),
]);

const RAW_KO_SUFFIXES = [
  '으로부터', '로부터', '에서부터', '에게는', '에서는', '으로는', '이라서', '이라도',
  '하기', '하는', '하고', '하며', '한지', '했던', '된', '되는',
  '에서', '으로', '에게', '부터', '까지', '처럼', '보다', '마다', '조차', '마저', '이나', '거나', '이란',
  '란', '은', '는', '이', '가', '을', '를', '의', '에', '로', '과', '와', '도', '만',
];

const KO_SUFFIXES = Object.freeze(
  [...RAW_KO_SUFFIXES].sort((left, right) => right.length - left.length),
);

const KO_SUFFIXES_BY_LAST_CHAR = (() => {
  const byLast = new Map();
  for (const suffix of KO_SUFFIXES) {
    const code = suffix.charCodeAt(suffix.length - 1);
    let list = byLast.get(code);
    if (!list) {
      list = [];
      byLast.set(code, list);
    }
    list.push(suffix);
  }
  return byLast;
})();

const QUERY_STOPWORDS = new Set([
  '관련', '대한', '관한', '노트', '문서', '조사', '정리', '요약',
  '찾아', '찾아줘', '알려', '알려줘', '목록',
]);

const UNICODE_LETTER_RUN = /\p{L}+/uy;
const HAS_ASCII_SEP = /[-_./]/;
const ASCII_SEP_STRIP_GLOBAL = /[-_./]+/g;
const ASCII_ALNUM_ONLY = /^[a-z0-9]+$/i;
const SCOPE_ROOT_UNSAFE_CHARS = /[\\\0-\x1f\x7f]/u;
const SIMPLE_YAML_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SIMPLE_YAML_INT = /^-?(?:0|[1-9][0-9]*)$/;
const SIMPLE_YAML_FLOAT = /^-?(?:0|[1-9][0-9]*)\.[0-9]+$/;
const SPECIAL_YAML_SCALAR = /^(?:null|Null|NULL|~|true|True|TRUE|false|False|FALSE|[+-]?\.(?:inf|Inf|INF|nan|NaN|NAN)|0[xXoO][0-9a-fA-F]+)$/;
const UNSAFE_YAML_PLAIN_START = /^["'[\]{}>|&*!%@`?:\-,#\s]/;
const YAML_SCI_OR_LEADING_ZERO = /^(?:[+-]?[0-9][0-9._]*[eE][+-]?[0-9]+|0[0-9]+)$/;
const SLUG_HASH_SUFFIX = /-[0-9a-f]{8}$/i;
const DATA_URI_PATTERN = /\bdata:(?:[a-z0-9.+-]+\/[a-z0-9.+-]+|;base64)/i;
const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING_PATTERN = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*$/;
const IMAGE_LINE_PATTERN = /^\s*(?:!\[[^\]]*\]\([^)]*\)|!\[\[[^\]]+\]\])\s*$/;
const HORIZONTAL_RULE_PATTERN = /^\s{0,3}(?:[-*_]\s*){3,}$/;

export class SearchError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export function parseLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new SearchError('invalid_limit', `limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return limit;
}

export function parseSort(value, { hasQuery = false } = {}) {
  if (value === undefined || value === null) return hasQuery ? 'relevance' : 'updated';
  if (value !== 'relevance' && value !== 'updated') {
    throw new SearchError('invalid_sort', 'sort must be relevance or updated');
  }
  return value;
}

export function parseSnippets(value) {
  if (value === undefined || value === null) return DEFAULT_SNIPPETS;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SNIPPETS) {
    throw new SearchError('invalid_snippets', `snippets must be an integer between 0 and ${MAX_SNIPPETS}`);
  }
  return parsed;
}

export function parseFields(value) {
  if (value === undefined) return [...DEFAULT_FIELDS];
  const fields = value.split(',').map((field) => field.trim()).filter(Boolean);
  if (!fields.length) throw new SearchError('invalid_fields', 'fields must list at least one key');
  return fields;
}

export function parseFieldFilter(value) {
  const index = value.indexOf('=');
  if (index <= 0) throw new SearchError('invalid_field_filter', 'field filter must be key=value');
  return { key: value.slice(0, index).trim(), value: value.slice(index + 1) };
}

function validateScopeRoot(rawRoot) {
  if (typeof rawRoot !== 'string') {
    throw new SearchError('invalid_scope', 'scope root must be a string');
  }
  if (!rawRoot || SCOPE_ROOT_UNSAFE_CHARS.test(rawRoot) || path.isAbsolute(rawRoot) || rawRoot.startsWith('/')) {
    throw new SearchError('invalid_scope', `unsafe scope root: ${rawRoot}`);
  }
  const relativeRoot = rawRoot.replace(/\/+$/u, '');
  if (!relativeRoot || !relativeRoot.trim()) {
    throw new SearchError('invalid_scope', 'scope root must not be empty');
  }
  const segments = relativeRoot.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment || !segment.trim() || segment === '.' || segment === '..') {
      throw new SearchError('invalid_scope', `unsafe scope root segment: ${rawRoot}`);
    }
  }
  return { relativeRoot, segments };
}

export function parseScopes(raw = 'all', config = null) {
  if (typeof raw !== 'string') {
    throw new SearchError('invalid_scope', 'scope must be a comma-separated list');
  }
  const tokens = raw.split(',').map((token) => token.trim());
  if (!tokens.length || tokens.some((token) => !token)) {
    throw new SearchError('invalid_scope', 'scope must not contain empty tokens');
  }
  const paths = config?.paths ?? {};
  const rootFor = {
    inbox: paths.inbox ?? '00 수집함',
    notes: paths.notes ?? '10 노트',
    review: paths.review ?? '90 검토',
    lore: paths.lore ?? 'LORE',
    second_brain: paths.second_brain ?? paths['second-brain'] ?? 'Second Brain',
  };
  const seen = new Set();
  const scopes = [];
  const roots = [];
  const scopeByRoot = {};

  const add = (scopeKey) => {
    if (seen.has(scopeKey)) return;
    seen.add(scopeKey);
    const { relativeRoot: root } = validateScopeRoot(rootFor[scopeKey]);
    scopes.push(scopeKey);
    roots.push(root);
    scopeByRoot[root] = scopeKey;
  };

  for (const token of tokens) {
    if (token === 'all') {
      add('inbox');
      add('notes');
      add('review');
    } else if (token === 'inbox' || token === 'notes' || token === 'review' || token === 'lore') {
      add(token);
    } else if (token === 'second-brain') {
      add('second_brain');
    } else {
      throw new SearchError('invalid_scope', `unknown scope: ${token}`);
    }
  }

  return { scopes, roots, scopeByRoot };
}

function inferScopeForRoot(relativeRoot, scopeByRoot) {
  if (scopeByRoot && Object.hasOwn(scopeByRoot, relativeRoot)) {
    return scopeByRoot[relativeRoot];
  }
  const lowered = relativeRoot.normalize('NFC').toLowerCase();
  if (relativeRoot === '00 수집함' || lowered === 'inbox') return 'inbox';
  if (relativeRoot === '10 노트' || lowered === 'notes') return 'notes';
  if (relativeRoot === '90 검토' || lowered === 'review') return 'review';
  if (lowered === 'lore') return 'lore';
  if (lowered === 'second brain' || lowered === 'second-brain' || lowered === 'second_brain') {
    return 'second_brain';
  }
  return relativeRoot;
}

function stemPureHangul(segment) {
  if (segment.length < 3) return segment;
  const candidates = KO_SUFFIXES_BY_LAST_CHAR.get(segment.charCodeAt(segment.length - 1));
  if (!candidates) return segment;
  for (let i = 0; i < candidates.length; i += 1) {
    const suffix = candidates[i];
    if (segment.length - suffix.length >= 2 && segment.endsWith(suffix)) {
      return segment.slice(0, segment.length - suffix.length);
    }
  }
  return segment;
}

function isAsciiUpper(code) {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code) {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlnum(code) {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
}

function isAsciiSep(code) {
  return code === 45 || code === 95 || code === 46 || code === 47;
}

function toAsciiLowerCode(code) {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function inspectAsciiRange(text, rangeStart, rangeEnd, asciiStartCodes) {
  let count = 0;
  let mightMatch = false;
  let partStart = rangeStart;
  for (let pos = rangeStart; pos < rangeEnd; pos += 1) {
    const code = text.charCodeAt(pos);
    if (isAsciiSep(code)) {
      if (pos > partStart) {
        count += 1;
        if (!mightMatch && asciiStartCodes && asciiStartCodes.has(toAsciiLowerCode(text.charCodeAt(partStart)))) {
          mightMatch = true;
        }
      }
      partStart = pos + 1;
      continue;
    }
    if (pos > partStart && isAsciiUpper(code)) {
      const prev = text.charCodeAt(pos - 1);
      if (
        isAsciiLower(prev)
        || isAsciiDigit(prev)
        || (isAsciiUpper(prev) && pos + 1 < rangeEnd && isAsciiLower(text.charCodeAt(pos + 1)))
      ) {
        count += 1;
        if (!mightMatch && asciiStartCodes && asciiStartCodes.has(toAsciiLowerCode(text.charCodeAt(partStart)))) {
          mightMatch = true;
        }
        partStart = pos;
      }
    }
  }
  if (partStart < rangeEnd) {
    count += 1;
    if (!mightMatch && asciiStartCodes && asciiStartCodes.has(toAsciiLowerCode(text.charCodeAt(partStart)))) {
      mightMatch = true;
    }
  }
  return { count, mightMatch };
}

function splitAsciiIdentifier(chunk) {
  const len = chunk.length;
  const parts = [];
  let start = 0;
  for (let i = 0; i < len; i += 1) {
    const code = chunk.charCodeAt(i);
    if (isAsciiSep(code)) {
      if (i > start) parts.push(chunk.slice(start, i).toLowerCase());
      start = i + 1;
      continue;
    }
    if (i > start && isAsciiUpper(code)) {
      const prev = chunk.charCodeAt(i - 1);
      if (
        isAsciiLower(prev)
        || isAsciiDigit(prev)
        || (isAsciiUpper(prev) && i + 1 < len && isAsciiLower(chunk.charCodeAt(i + 1)))
      ) {
        parts.push(chunk.slice(start, i).toLowerCase());
        start = i;
      }
    }
  }
  if (start < len) parts.push(chunk.slice(start).toLowerCase());
  return parts;
}

function visitFieldSlots(
  raw,
  { stripSlugHash = false, startGroupId = 0, skipNormalize = false, filter = null, onSkip = null } = {},
  onSlot,
) {
  let text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (!text) return startGroupId;
  if (!skipNormalize) text = text.normalize('NFC');
  if (stripSlugHash) {
    text = text.replace(SLUG_HASH_SUFFIX, '');
  }
  const n = text.length;
  if (!n) return startGroupId;

  let nextGroupId = startGroupId;
  let i = 0;

  while (i < n) {
    const c = text.charCodeAt(i);

    if (c < 128) {
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57)) {
        let end = i + 1;
        let hasUpperOrSep = c >= 65 && c <= 90;
        while (end < n) {
          const ch = text.charCodeAt(end);
          if ((ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57)) {
            end += 1;
          } else if (ch >= 65 && ch <= 90) {
            hasUpperOrSep = true;
            end += 1;
          } else if (ch === 45 || ch === 95 || ch === 46 || ch === 47) {
            let sepEnd = end + 1;
            while (sepEnd < n) {
              const sch = text.charCodeAt(sepEnd);
              if (sch === 45 || sch === 95 || sch === 46 || sch === 47) sepEnd += 1;
              else break;
            }
            if (sepEnd < n && isAsciiAlnum(text.charCodeAt(sepEnd))) {
              hasUpperOrSep = true;
              end = sepEnd;
            } else {
              break;
            }
          } else {
            break;
          }
        }

        if (!hasUpperOrSep) {
          if (filter && (!filter.hasAsciiTerms || !filter.asciiStartCodes.has(c))) {
            onSkip(1);
          } else {
            const token = text.slice(i, end);
            onSlot(token, token, null, null, nextGroupId);
          }
          nextGroupId += 1;
          i = end;
          continue;
        }

        if (filter) {
          const inspected = inspectAsciiRange(text, i, end, filter.hasAsciiTerms ? filter.asciiStartCodes : null);
          if (!inspected.mightMatch) {
            onSkip(inspected.count);
            nextGroupId += 1;
            i = end;
            continue;
          }
        }

        const token = text.slice(i, end);
        const parts = splitAsciiIdentifier(token);
        if (parts.length === 1) {
          onSlot(parts[0], parts[0], null, null, nextGroupId);
          nextGroupId += 1;
        } else if (parts.length > 1) {
          const groupId = nextGroupId;
          nextGroupId += 1;
          const rawLowerCompound = token.toLowerCase();
          const compactCompound = parts.join('');
          for (let p = 0; p < parts.length; p += 1) {
            onSlot(parts[p], parts[p], rawLowerCompound, compactCompound, groupId);
          }
        }
        i = end;
        continue;
      }
      i += 1;
      continue;
    }

    if (c >= 0xAC00 && c <= 0xD7A3) {
      let end = i + 1;
      while (end < n) {
        const ch = text.charCodeAt(end);
        if (ch >= 0xAC00 && ch <= 0xD7A3) end += 1;
        else break;
      }
      if (filter && (!filter.hangulStartCodes.has(c) || (end - i) < filter.minHangulLen)) {
        onSkip(1);
      } else {
        const token = text.slice(i, end);
        const key = stemPureHangul(token);
        onSlot(token, key, null, null, nextGroupId);
      }
      nextGroupId += 1;
      i = end;
      continue;
    }

    if (c === 0x00B7 || (c >= 0x2000 && c <= 0x206F) || (c >= 0x2190 && c <= 0x2BFF)) {
      i += 1;
      continue;
    }

    UNICODE_LETTER_RUN.lastIndex = i;
    const match = UNICODE_LETTER_RUN.exec(text);
    if (match) {
      const end = UNICODE_LETTER_RUN.lastIndex;
      if (filter && !filter.hasOtherUnicodeTerms) {
        onSkip(1);
      } else {
        const rawLower = match[0].toLowerCase();
        onSlot(rawLower, rawLower, null, null, nextGroupId);
      }
      nextGroupId += 1;
      i = end;
    } else {
      i += (c >= 0xD800 && c <= 0xDBFF && i + 1 < n) ? 2 : 1;
    }
  }

  return nextGroupId;
}

export function indexFieldSlots(raw, { stripSlugHash = false, startGroupId = 0 } = {}) {
  const slots = [];
  visitFieldSlots(raw, { stripSlugHash, startGroupId }, (rawLower, key, compound, compoundCompact, groupId) => {
    slots.push({ rawLower, key, compound, compoundCompact, groupId });
  });
  return slots;
}

export function extractQueryConcepts(query) {
  if (typeof query !== 'string' || !query.trim()) {
    throw new SearchError('invalid_query', 'query must be a non-empty string');
  }
  const slots = indexFieldSlots(query, { stripSlugHash: false });
  if (!slots.length) {
    throw new SearchError('invalid_query', 'query must contain at least one searchable term');
  }

  const byKey = new Map();
  for (const slot of slots) {
    let concept = byKey.get(slot.key);
    if (!concept) {
      concept = {
        key: slot.key,
        variants: new Set([slot.rawLower, slot.key]),
        compound: slot.compound,
        compoundCompact: slot.compoundCompact,
      };
      byKey.set(slot.key, concept);
    } else {
      concept.variants.add(slot.rawLower);
      if (!concept.compound && slot.compound) {
        concept.compound = slot.compound;
        concept.compoundCompact = slot.compoundCompact;
      }
    }
  }

  const allConcepts = [...byKey.values()];
  const nonStopwords = allConcepts.filter((concept) => !QUERY_STOPWORDS.has(concept.key));
  return nonStopwords.length > 0 ? nonStopwords : allConcepts;
}

export function tokenizeKoEn(raw, { isQuery = false, stripSlugHash = false } = {}) {
  if (isQuery) {
    return extractQueryConcepts(raw).map((concept) => concept.key);
  }
  const slots = indexFieldSlots(raw, { stripSlugHash });
  const tokens = [];
  const emittedCompounds = new Set();
  for (const slot of slots) {
    if (slot.compound && !emittedCompounds.has(slot.groupId)) {
      emittedCompounds.add(slot.groupId);
      tokens.push(slot.compound);
    }
    if (slot.rawLower !== slot.key) {
      tokens.push(slot.rawLower, slot.key);
    } else {
      tokens.push(slot.key);
    }
  }
  return tokens;
}

function buildSnippetPrefilter(concepts) {
  const needles = new Set();
  for (let i = 0; i < concepts.length; i += 1) {
    const concept = concepts[i];
    for (const variant of concept.variants) {
      if (variant) needles.add(variant);
    }
    if (concept.compound) needles.add(concept.compound);
    if (concept.compoundCompact) needles.add(concept.compoundCompact);
  }
  const allNeedles = [...needles];
  const asciiNeedles = [];
  for (let i = 0; i < allNeedles.length; i += 1) {
    if (ASCII_ALNUM_ONLY.test(allNeedles[i])) {
      asciiNeedles.push(allNeedles[i]);
    }
  }
  return { allNeedles, asciiNeedles };
}

function lineMightMatchPrefilter(trimmed, prefilter) {
  const lowered = trimmed.toLowerCase();
  const { allNeedles, asciiNeedles } = prefilter;
  for (let i = 0; i < allNeedles.length; i += 1) {
    if (lowered.includes(allNeedles[i])) return true;
  }
  if (asciiNeedles.length > 0 && HAS_ASCII_SEP.test(lowered)) {
    const compact = lowered.replace(ASCII_SEP_STRIP_GLOBAL, '');
    for (let i = 0; i < asciiNeedles.length; i += 1) {
      if (compact.includes(asciiNeedles[i])) return true;
    }
  }
  return false;
}

function buildConceptMatcher(concepts) {
  const directMap = new Map();
  const compoundMap = new Map();
  const asciiStartCodes = new Set();
  const hangulStartCodes = new Set();
  let minHangulLen = Infinity;
  let hasOtherUnicodeTerms = false;

  const trackTerm = (term) => {
    if (!term) return;
    const code = term.charCodeAt(0);
    if (code < 128) {
      asciiStartCodes.add(toAsciiLowerCode(code));
    } else if (code >= 0xAC00 && code <= 0xD7A3) {
      hangulStartCodes.add(code);
      if (term.length < minHangulLen) minHangulLen = term.length;
    } else {
      hasOtherUnicodeTerms = true;
    }
  };

  const register = (map, term, conceptIndex) => {
    if (!term) return;
    trackTerm(term);
    let indices = map.get(term);
    if (!indices) {
      indices = [];
      map.set(term, indices);
    }
    if (!indices.includes(conceptIndex)) indices.push(conceptIndex);
  };

  for (let i = 0; i < concepts.length; i += 1) {
    const concept = concepts[i];
    for (const variant of concept.variants) {
      register(directMap, variant, i);
      register(compoundMap, variant, i);
    }
    if (concept.compound) register(directMap, concept.compound, i);
    if (concept.compoundCompact) register(directMap, concept.compoundCompact, i);
  }

  const slotFilter = {
    hasAsciiTerms: asciiStartCodes.size > 0,
    asciiStartCodes,
    hangulStartCodes,
    minHangulLen: Number.isFinite(minHangulLen) ? minHangulLen : Infinity,
    hasOtherUnicodeTerms,
  };

  return {
    concepts,
    directMap,
    compoundMap,
    slotFilter,
    prefilter: buildSnippetPrefilter(concepts),
  };
}

function createSlotTfCounter(matcher) {
  const { concepts, directMap, compoundMap } = matcher;
  const conceptCount = concepts.length;
  const counts = new Int32Array(conceptCount);
  const lastGroupForConcept = new Int32Array(conceptCount).fill(-1);
  let len = 0;

  const skipSlots = (count) => {
    len += count;
  };

  const visitSlot = (rawLower, key, compound, compoundCompact, groupId) => {
    len += 1;
    const directKey = directMap.get(key);
    const directRaw = rawLower !== key ? directMap.get(rawLower) : undefined;
    if (directKey) {
      for (let i = 0; i < directKey.length; i += 1) {
        const idx = directKey[i];
        counts[idx] += 1;
        if (compound !== null) lastGroupForConcept[idx] = groupId;
      }
    }
    if (directRaw) {
      for (let i = 0; i < directRaw.length; i += 1) {
        const idx = directRaw[i];
        if (directKey && directKey.includes(idx)) continue;
        counts[idx] += 1;
        if (compound !== null) lastGroupForConcept[idx] = groupId;
      }
    }
    if (compound !== null) {
      const compMatches = compoundMap.get(compound);
      if (compMatches) {
        for (let i = 0; i < compMatches.length; i += 1) {
          const idx = compMatches[i];
          if (lastGroupForConcept[idx] !== groupId) {
            lastGroupForConcept[idx] = groupId;
            counts[idx] += 1;
          }
        }
      }
      if (compoundCompact && compoundCompact !== compound) {
        const compactMatches = compoundMap.get(compoundCompact);
        if (compactMatches) {
          for (let i = 0; i < compactMatches.length; i += 1) {
            const idx = compactMatches[i];
            if (lastGroupForConcept[idx] !== groupId) {
              lastGroupForConcept[idx] = groupId;
              counts[idx] += 1;
            }
          }
        }
      }
    }
  };

  const finalize = () => {
    const tf = Object.create(null);
    for (let i = 0; i < conceptCount; i += 1) {
      if (counts[i] > 0) tf[concepts[i].key] = counts[i];
    }
    return { len, tf };
  };

  return { visitSlot, skipSlots, finalize };
}

function scanSegmentsForMatcher(segments, matcher, { skipNormalize = false } = {}) {
  const counter = createSlotTfCounter(matcher);
  let nextGroupId = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const { text, stripSlugHash = false } = segments[i];
    if (!text) continue;
    nextGroupId = visitFieldSlots(
      text,
      {
        stripSlugHash,
        startGroupId: nextGroupId,
        skipNormalize,
        filter: matcher.slotFilter,
        onSkip: counter.skipSlots,
      },
      counter.visitSlot,
    );
  }
  return counter.finalize();
}

export function countFieldConceptTf(slots, concepts) {
  if (!Array.isArray(slots) || !slots.length || !Array.isArray(concepts) || !concepts.length) {
    return Object.create(null);
  }
  const matcher = buildConceptMatcher(concepts);
  const counter = createSlotTfCounter(matcher);
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    counter.visitSlot(
      slot.rawLower,
      slot.key,
      slot.compound ?? null,
      slot.compoundCompact ?? null,
      slot.groupId ?? i,
    );
  }
  return counter.finalize().tf;
}

export function scoreDocumentBm25F({
  concepts,
  tfByField,
  lenByField,
  avgLenByField,
  dfByConcept,
  docCount,
  phraseMatch = false,
}) {
  if (!Array.isArray(concepts) || !concepts.length) return 0;
  const N = Math.max(1, docCount);
  let score = 0;
  for (const concept of concepts) {
    const df = dfByConcept && Object.hasOwn(dfByConcept, concept.key) ? dfByConcept[concept.key] : 0;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    let weightedTf = 0;
    for (const { name, weight, b } of BM25F_FIELDS) {
      const fieldTf = tfByField?.[name];
      const tf = fieldTf && Object.hasOwn(fieldTf, concept.key) ? fieldTf[concept.key] : 0;
      if (tf <= 0) continue;
      const len = lenByField[name] ?? 0;
      const avgLen = Math.max(1, avgLenByField[name] ?? 0);
      const denom = 1 - b + b * (len / avgLen);
      const normTf = denom > 0 ? tf / denom : tf;
      weightedTf += weight * normTf;
    }
    if (weightedTf > 0) {
      score += idf * ((weightedTf * (BM25_K1 + 1)) / (weightedTf + BM25_K1));
    }
  }
  if (concepts.length >= 2 && phraseMatch) {
    score += PHRASE_BONUS;
  }
  return Math.round(score * 1e4) / 1e4;
}

function isClosingFence(line, fenceChar, fenceLen) {
  let idx = 0;
  let spaces = 0;
  while (idx < line.length && spaces < 3 && line[idx] === ' ') {
    idx += 1;
    spaces += 1;
  }
  let count = 0;
  while (idx < line.length && line[idx] === fenceChar) {
    idx += 1;
    count += 1;
  }
  if (count < fenceLen) return false;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') return false;
    idx += 1;
  }
  return true;
}

function stripInlineHtmlComments(line) {
  let out = line;
  let inHtmlComment = false;
  while (out.includes('<!--')) {
    const startIdx = out.indexOf('<!--');
    const endIdx = out.indexOf('-->', startIdx + 4);
    if (endIdx === -1) {
      out = out.slice(0, startIdx);
      inHtmlComment = true;
      break;
    }
    const sep = startIdx > 0 ? ' ' : '';
    out = `${out.slice(0, startIdx)}${sep}${out.slice(endIdx + 3)}`;
  }
  return { line: out, inHtmlComment };
}

function mayStartFence(line) {
  let idx = 0;
  let spaces = 0;
  while (idx < line.length && spaces < 3 && line.charCodeAt(idx) === 32) {
    idx += 1;
    spaces += 1;
  }
  if (idx + 2 >= line.length) return false;
  const ch = line.charCodeAt(idx);
  return (ch === 96 || ch === 126) && line.charCodeAt(idx + 1) === ch && line.charCodeAt(idx + 2) === ch;
}

function stripIndexableBody(body) {
  if (typeof body !== 'string' || !body) return '';
  const hasFence = body.includes('```') || body.includes('~~~');
  const hasHtmlComment = body.includes('<!--');
  const hasDataUri = DATA_URI_PATTERN.test(body);
  if (!hasFence && !hasHtmlComment && !hasDataUri) return body;

  const lines = body.split(/\r?\n/);
  const kept = [];
  let fenceChar = null;
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (fenceChar) {
      if (isClosingFence(rawLine, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    let line = rawLine;
    if (inHtmlComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) continue;
      inHtmlComment = false;
      line = line.slice(endIdx + 3);
    }

    if (hasHtmlComment && line.includes('<!--') && !(hasFence && mayStartFence(line))) {
      const stripped = stripInlineHtmlComments(line);
      line = stripped.line;
      inHtmlComment = stripped.inHtmlComment;
    }

    if (hasFence && !inHtmlComment && mayStartFence(line)) {
      const openMatch = line.match(FENCE_OPEN_PATTERN);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
    }

    if (hasDataUri && DATA_URI_PATTERN.test(line)) continue;
    if (line) kept.push(line);
  }
  return kept.join('\n');
}

function normalizePhrase(text) {
  return String(text ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateUtf16(text, maxUnits = MAX_SNIPPET_LENGTH) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxUnits) return normalized;
  let cut = maxUnits - 1;
  const code = normalized.charCodeAt(cut - 1);
  if (code >= 0xD800 && code <= 0xDBFF) cut -= 1;
  return `${normalized.slice(0, cut).trimEnd()}…`;
}

function normalizeConceptInputs(queryConcepts) {
  if (!Array.isArray(queryConcepts) || !queryConcepts.length) return [];
  const normalized = [];
  for (const item of queryConcepts) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      for (const concept of extractQueryConcepts(trimmed)) normalized.push(concept);
    } else if (item && typeof item.key === 'string') {
      const variants = item.variants instanceof Set
        ? item.variants
        : new Set(Array.isArray(item.variants) ? item.variants : [item.key]);
      normalized.push({
        key: item.key,
        variants,
        compound: item.compound ?? null,
        compoundCompact: item.compoundCompact ?? null,
      });
    }
  }
  return normalized;
}

function extractSnippetsWithMatcher(body, matcher, maxSnippets = DEFAULT_SNIPPETS) {
  if (!maxSnippets || maxSnippets <= 0 || typeof body !== 'string' || !body) return [];
  if (!matcher || !matcher.concepts.length) return [];

  const normalizedBody = body.normalize('NFC');
  const hasFence = normalizedBody.includes('```') || normalizedBody.includes('~~~');
  const hasHtmlComment = normalizedBody.includes('<!--');
  const hasDataUri = DATA_URI_PATTERN.test(normalizedBody);
  const lines = normalizedBody.split(/\r?\n/);

  let startIndex = 0;
  if (lines.length > 1 && /^---\s*$/.test(lines[0].replace(/^\uFEFF/, ''))) {
    for (let i = 1; i < lines.length; i += 1) {
      if (/^---\s*$/.test(lines[i])) {
        const headerSlice = lines.slice(1, i);
        if (headerSlice.length === 0 || headerSlice.some((entry) => /^\s*[A-Za-z0-9_-]+\s*:/.test(entry))) {
          startIndex = i + 1;
        }
        break;
      }
    }
  }

  const candidates = [];
  const { prefilter } = matcher;
  let currentHeading = null;
  let fenceChar = null;
  let fenceLen = 0;
  let inHtmlComment = false;

  for (let index = startIndex; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const lineNumber = index + 1;

    if (fenceChar) {
      if (isClosingFence(rawLine, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    let line = rawLine;
    if (inHtmlComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) continue;
      inHtmlComment = false;
      line = line.slice(endIdx + 3);
    }

    if (hasHtmlComment && line.includes('<!--') && !(hasFence && mayStartFence(line))) {
      const stripped = stripInlineHtmlComments(line);
      line = stripped.line;
      inHtmlComment = stripped.inHtmlComment;
    }

    if (hasFence && !inHtmlComment && mayStartFence(line)) {
      const openMatch = line.match(FENCE_OPEN_PATTERN);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
    }

    if (hasDataUri && DATA_URI_PATTERN.test(line)) continue;
    if (line.includes('!') && IMAGE_LINE_PATTERN.test(line)) continue;

    if (line.includes('#')) {
      const headingMatch = line.match(HEADING_PATTERN);
      if (headingMatch) {
        currentHeading = headingMatch[2].trim();
        continue;
      }
    }

    const trimmed = line.trim();
    if (!trimmed || HORIZONTAL_RULE_PATTERN.test(trimmed)) continue;
    if (!lineMightMatchPrefilter(trimmed, prefilter)) continue;

    const { len, tf } = scanSegmentsForMatcher([{ text: trimmed }], matcher, { skipNormalize: true });
    if (!len) continue;

    const matchedKeys = Object.keys(tf);
    if (!matchedKeys.length) continue;

    let totalHits = 0;
    for (let i = 0; i < matchedKeys.length; i += 1) totalHits += tf[matchedKeys[i]];

    candidates.push({
      line: lineNumber,
      heading: currentHeading,
      text: truncateUtf16(trimmed, MAX_SNIPPET_LENGTH),
      distinctConcepts: matchedKeys.length,
      totalHits,
      density: totalHits / len,
    });
  }

  candidates.sort((left, right) => (
    (right.distinctConcepts - left.distinctConcepts)
    || (right.density - left.density)
    || (right.totalHits - left.totalHits)
    || (left.line - right.line)
  ));

  return candidates.slice(0, maxSnippets).map(({ line, heading, text }) => ({
    line,
    heading,
    text,
  }));
}

export function extractSnippets(body, queryConcepts, maxSnippets = DEFAULT_SNIPPETS) {
  if (!maxSnippets || maxSnippets <= 0 || typeof body !== 'string' || !body) return [];
  const concepts = normalizeConceptInputs(queryConcepts);
  if (!concepts.length) return [];
  return extractSnippetsWithMatcher(body, buildConceptMatcher(concepts), maxSnippets);
}

function valueOf(data, key) {
  if (Object.hasOwn(data, key)) return data[key];
  return key.split('.').reduce((current, segment) => (
    current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, segment)
      ? current[segment]
      : undefined
  ), data);
}

function scalarMatches(actual, expected) {
  if (actual === undefined || actual === null) return false;
  if (Array.isArray(actual)) return actual.some((item) => scalarMatches(item, expected));
  if (actual instanceof Date) return actual.toISOString().slice(0, 10) === expected;
  if (typeof actual === 'object') return false;
  return String(actual) === expected;
}

function includesTopic(data, topic) {
  if (scalarMatches(valueOf(data, 'primary_topic'), topic)) return true;
  const secondary = valueOf(data, 'secondary_topics');
  return Array.isArray(secondary) && secondary.some((item) => String(item) === topic);
}

function includesTag(data, tag) {
  return scalarMatches(valueOf(data, 'tags'), tag);
}

function includesTagCaseInsensitive(data, expectedLower) {
  const actual = valueOf(data, 'tags');
  if (actual === undefined || actual === null) return false;
  const items = Array.isArray(actual) ? actual : [actual];
  return items.some((item) => (
    item !== undefined && item !== null && typeof item !== 'object'
    && String(item).normalize('NFC').toLowerCase() === expectedLower
  ));
}

function normalizeListOption(values) {
  if (!Array.isArray(values)) return [];
  const items = [];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return items;
}

function searchableText(data, body) {
  const parts = [body];
  for (const key of ['title', 'summary']) {
    const value = valueOf(data, key);
    if (typeof value === 'string') parts.push(value);
  }
  return parts.join('\n').toLowerCase();
}

function sortKey(data) {
  return [data.updated, data.created, data.accessed]
    .find((value) => typeof value === 'string' && value) ?? '';
}

function classificationStateOf(data) {
  const primary = valueOf(data, 'primary_topic');
  return valueOf(data, 'taxonomy_version') === 'subject-v2'
    && typeof primary === 'string'
    && primary.trim().length > 0
    ? 'classified'
    : 'unclassified';
}

function flattenScalarStrings(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (item !== undefined && item !== null && typeof item !== 'object') {
        out.push(String(item));
      }
    }
    return out;
  }
  if (typeof value === 'object') return [];
  return [String(value)];
}

function indexDocumentForQuery(relativePath, data, body, matcher, normalizedQueryPhrase) {
  const { concepts } = matcher;
  const stem = path.basename(relativePath, path.extname(relativePath));
  const title = typeof data.title === 'string' ? data.title : '';
  const summary = typeof data.summary === 'string' ? data.summary : '';
  const primaryTopic = typeof data.primary_topic === 'string' ? data.primary_topic : '';
  const secondaryTopics = flattenScalarStrings(data.secondary_topics);
  const tagsAndEntities = [
    ...flattenScalarStrings(data.tags),
    ...flattenScalarStrings(data.entities),
  ];

  const fieldInputs = {
    title_slug: [
      { text: title, stripSlugHash: false },
      { text: stem, stripSlugHash: true },
    ],
    primary_topic: [{ text: primaryTopic }],
    tags_entities: tagsAndEntities.map((item) => ({ text: item })),
    secondary_topics: secondaryTopics.map((item) => ({ text: item })),
    summary: [{ text: summary }],
    body: [{ text: stripIndexableBody(body) }],
  };

  const lenByField = {};
  const tfByField = {};
  const matchedSet = new Set();

  for (const { name } of BM25F_FIELDS) {
    const { len, tf } = scanSegmentsForMatcher(fieldInputs[name], matcher);
    lenByField[name] = len;
    tfByField[name] = tf;
    for (const key of Object.keys(tf)) matchedSet.add(key);
  }

  const matchedTerms = concepts
    .filter((concept) => matchedSet.has(concept.key))
    .map((concept) => concept.key);

  const phraseMatch = Boolean(
    concepts.length >= 2
    && matchedTerms.length > 0
    && normalizedQueryPhrase
    && (
      normalizePhrase(title).includes(normalizedQueryPhrase)
      || normalizePhrase(summary).includes(normalizedQueryPhrase)
    ),
  );

  return {
    lenByField,
    tfByField,
    matchedTerms,
    matchedConceptCount: matchedTerms.length,
    phraseMatch,
  };
}

function sortCountsObject(counts) {
  const sorted = {};
  for (const key of Object.keys(counts).sort((left, right) => left.localeCompare(right))) {
    sorted[key] = counts[key];
  }
  return sorted;
}

function aggregateCounts(matches, returnedCount) {
  const byScope = Object.create(null);
  const byClassificationState = { classified: 0, unclassified: 0 };
  const byPrimaryTopic = Object.create(null);
  const byResourceForm = Object.create(null);

  for (const match of matches) {
    byScope[match.scope] = (byScope[match.scope] ?? 0) + 1;
    byClassificationState[match.classificationState] += 1;
    const primaryTopic = valueOf(match.data, 'primary_topic');
    if (typeof primaryTopic === 'string' && primaryTopic.trim()) {
      byPrimaryTopic[primaryTopic] = (byPrimaryTopic[primaryTopic] ?? 0) + 1;
    }
    const resourceForm = valueOf(match.data, 'resource_form');
    if (typeof resourceForm === 'string' && resourceForm.trim()) {
      byResourceForm[resourceForm] = (byResourceForm[resourceForm] ?? 0) + 1;
    }
  }

  return {
    totalMatched: matches.length,
    returned: returnedCount,
    omitted: matches.length - returnedCount,
    byScope: sortCountsObject(byScope),
    byClassificationState,
    byPrimaryTopic: sortCountsObject(byPrimaryTopic),
    byResourceForm: sortCountsObject(byResourceForm),
  };
}

async function listMarkdown(readdirImpl, directory, prefix = '', depth = 0) {
  if (depth > MAX_DEPTH) throw new SearchError('depth_exceeded', prefix || directory);
  let entries;
  try {
    entries = await readdirImpl(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  const found = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.')) continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      found.push(...await listMarkdown(readdirImpl, absolutePath, relativePath, depth + 1));
      continue;
    }
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(relativePath);
  }
  return found;
}

function isSafeYamlPlainFragment(val) {
  return Boolean(
    val
    && !val.includes(': ')
    && !val.includes(':\t')
    && !val.endsWith(':')
    && !val.includes(' #')
    && !val.includes('\t#')
    && !val.includes('\t'),
  );
}

function parseSimpleYamlScalar(rawVal) {
  const val = rawVal.trim();
  if (!val) return { ok: true, value: null, kind: 'null' };
  const first = val[0];
  if (first === '"') {
    if (val.length >= 2 && val[val.length - 1] === '"') {
      const inner = val.slice(1, -1);
      if (!inner.includes('"') && !inner.includes('\\')) {
        return { ok: true, value: inner, kind: 'quoted' };
      }
    }
    return { ok: false };
  }
  if (first === '\'') {
    if (val.length >= 2 && val[val.length - 1] === '\'') {
      const inner = val.slice(1, -1);
      if (!inner.includes('\'')) {
        return { ok: true, value: inner, kind: 'quoted' };
      }
    }
    return { ok: false };
  }
  if (val === 'null' || val === 'Null' || val === 'NULL' || val === '~') {
    return { ok: true, value: null, kind: 'null' };
  }
  if (val === 'true' || val === 'True' || val === 'TRUE') {
    return { ok: true, value: true, kind: 'bool' };
  }
  if (val === 'false' || val === 'False' || val === 'FALSE') {
    return { ok: true, value: false, kind: 'bool' };
  }
  if (SIMPLE_YAML_INT.test(val)) {
    const num = Number(val);
    return Number.isSafeInteger(num) ? { ok: true, value: num, kind: 'num' } : { ok: false };
  }
  if (SIMPLE_YAML_FLOAT.test(val)) {
    const num = Number(val);
    return Number.isFinite(num) ? { ok: true, value: num, kind: 'num' } : { ok: false };
  }
  if (
    UNSAFE_YAML_PLAIN_START.test(val)
    || SPECIAL_YAML_SCALAR.test(val)
    || !isSafeYamlPlainFragment(val)
    || YAML_SCI_OR_LEADING_ZERO.test(val)
    || first === '+'
    || first === '.'
  ) {
    return { ok: false };
  }
  return { ok: true, value: val, kind: 'plain' };
}

function parseWrappedDoubleQuoted(firstRaw, lines, startIndex) {
  const firstInner = firstRaw.slice(1);
  if (firstInner.includes('"') || firstInner.includes('\\') || firstInner.startsWith(' ')) {
    return null;
  }
  const parts = [firstInner.trimEnd()];
  let index = startIndex;
  let closed = false;
  while (index + 1 < lines.length) {
    const next = lines[index + 1];
    if (!next.startsWith('  ') || next.includes('\\') || next.includes('\t')) return null;
    const trimmed = next.trim();
    if (!trimmed) return null;
    index += 1;
    if (trimmed.endsWith('"')) {
      const tail = trimmed.slice(0, -1);
      if (tail.includes('"') || tail.endsWith(' ')) return null;
      parts.push(tail);
      closed = true;
      break;
    }
    if (trimmed.includes('"')) return null;
    parts.push(trimmed);
  }
  return closed ? { value: parts.join(' '), nextIndex: index } : null;
}

// Fail-closed fast path for flat Obsidian YAML frontmatter; falls back to
// parseNote() for any non-trivial, nested, escaped, or malformed YAML.
function fastParseNote(text) {
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!source.startsWith('---\n') && !source.startsWith('---\r\n')) {
    if (source.startsWith('---')) return parseNote(text);
    return { data: {}, body: source };
  }

  const firstNl = source.indexOf('\n');
  let pos = firstNl + 1;
  let closeIdx = -1;
  let bodyStart = -1;
  while (pos <= source.length) {
    const nl = source.indexOf('\n', pos);
    const lineEnd = nl === -1 ? source.length : nl;
    const crEnd = lineEnd > pos && source.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    if (
      crEnd - pos === 3
      && source.charCodeAt(pos) === 45
      && source.charCodeAt(pos + 1) === 45
      && source.charCodeAt(pos + 2) === 45
    ) {
      closeIdx = pos;
      bodyStart = nl === -1 ? source.length : nl + 1;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (closeIdx <= firstNl + 1) return parseNote(text);

  const yamlBlock = source.slice(firstNl + 1, closeIdx);
  const lines = yamlBlock.split(/\r?\n/);
  const data = {};
  let activeListKey = null;
  let activeListPrefix = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (line.startsWith('#') || line.startsWith('\t')) return parseNote(text);

    if (line.startsWith('  - ') || line.startsWith('- ')) {
      if (!activeListKey || !activeListPrefix || !line.startsWith(activeListPrefix)) {
        return parseNote(text);
      }
      const itemRaw = line.slice(activeListPrefix.length).trim();
      if (!itemRaw || itemRaw === '-' || itemRaw.startsWith('- ')) return parseNote(text);
      if (itemRaw.startsWith('"') && (itemRaw.length < 2 || !itemRaw.endsWith('"'))) {
        const wrapped = parseWrappedDoubleQuoted(itemRaw, lines, i);
        if (!wrapped) return parseNote(text);
        i = wrapped.nextIndex;
        if (activeListPrefix === '- ' && i + 1 < lines.length && lines[i + 1].startsWith(' ')) {
          return parseNote(text);
        }
        if (
          activeListPrefix === '  - '
          && i + 1 < lines.length
          && lines[i + 1].startsWith(' ')
          && !lines[i + 1].startsWith('  - ')
        ) {
          return parseNote(text);
        }
        data[activeListKey].push(wrapped.value);
        continue;
      }
      const parsed = parseSimpleYamlScalar(itemRaw);
      if (!parsed.ok) return parseNote(text);
      if (parsed.kind === 'plain') {
        if (activeListPrefix === '- ') {
          if (i + 1 < lines.length && lines[i + 1].startsWith(' ')) return parseNote(text);
          data[activeListKey].push(parsed.value);
          continue;
        }
        const parts = [parsed.value];
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (!next.startsWith('    ')) break;
          const trimmed = next.trim();
          if (!trimmed || trimmed.startsWith('- ') || trimmed.startsWith('#') || !isSafeYamlPlainFragment(trimmed)) {
            return parseNote(text);
          }
          parts.push(trimmed);
          i += 1;
        }
        if (i + 1 < lines.length && lines[i + 1].startsWith(' ') && !lines[i + 1].startsWith('  - ')) {
          return parseNote(text);
        }
        data[activeListKey].push(parts.join(' '));
      } else {
        if (activeListPrefix === '- ' && i + 1 < lines.length && lines[i + 1].startsWith(' ')) {
          return parseNote(text);
        }
        if (
          activeListPrefix === '  - '
          && i + 1 < lines.length
          && lines[i + 1].startsWith(' ')
          && !lines[i + 1].startsWith('  - ')
        ) {
          return parseNote(text);
        }
        data[activeListKey].push(parsed.value);
      }
      continue;
    }

    if (line[0] === ' ') return parseNote(text);
    activeListKey = null;
    activeListPrefix = null;
    const colon = line.indexOf(':');
    if (colon <= 0) return parseNote(text);
    const key = line.slice(0, colon);
    if (
      !SIMPLE_YAML_KEY.test(key)
      || key === '__proto__'
      || key === 'constructor'
      || key === 'prototype'
      || Object.hasOwn(data, key)
    ) {
      return parseNote(text);
    }
    const rest = line.slice(colon + 1);
    if (rest.length > 0 && rest[0] !== ' ' && rest[0] !== '\t') return parseNote(text);
    const val = rest.trim();

    if (!val) {
      let nextPrefix = null;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (!lines[j].trim()) continue;
        if (lines[j].startsWith('  - ')) nextPrefix = '  - ';
        else if (lines[j].startsWith('- ')) nextPrefix = '- ';
        else if (lines[j][0] === ' ') return parseNote(text);
        break;
      }
      if (nextPrefix) {
        data[key] = [];
        activeListKey = key;
        activeListPrefix = nextPrefix;
      } else {
        data[key] = null;
      }
      continue;
    }

    if (val === '[]') {
      data[key] = [];
      continue;
    }

    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1);
      if (
        inner.includes('[')
        || inner.includes(']')
        || inner.includes('{')
        || inner.includes('}')
        || inner.includes('"')
        || inner.includes('\'')
        || inner.includes('#')
      ) {
        return parseNote(text);
      }
      const parts = inner.split(',');
      const arr = [];
      for (let p = 0; p < parts.length; p += 1) {
        if (!parts[p].trim()) return parseNote(text);
        const parsed = parseSimpleYamlScalar(parts[p]);
        if (!parsed.ok) return parseNote(text);
        arr.push(parsed.value);
      }
      data[key] = arr;
      continue;
    }

    if (val.startsWith('"') && (val.length < 2 || !val.endsWith('"'))) {
      const wrapped = parseWrappedDoubleQuoted(val, lines, i);
      if (!wrapped) return parseNote(text);
      data[key] = wrapped.value;
      i = wrapped.nextIndex;
      continue;
    }

    const parsed = parseSimpleYamlScalar(val);
    if (!parsed.ok) return parseNote(text);
    if (parsed.kind === 'plain') {
      const parts = [parsed.value];
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.startsWith('  ')) break;
        const trimmed = next.trim();
        if (!trimmed || trimmed.startsWith('- ') || trimmed.startsWith('#') || !isSafeYamlPlainFragment(trimmed)) {
          return parseNote(text);
        }
        parts.push(trimmed);
        i += 1;
      }
      data[key] = parts.join(' ');
    } else {
      if (i + 1 < lines.length && lines[i + 1].startsWith(' ')) return parseNote(text);
      data[key] = parsed.value;
    }
  }

  return { data, body: source.slice(bodyStart) };
}

async function noteStat(absolutePath, lstatImpl) {
  const stats = await lstatImpl(absolutePath);
  return stats.isFile() && !stats.isSymbolicLink() ? stats : null;
}

export async function searchNotes({
  vaultRoot,
  roots,
  scopeByRoot = null,
  fields = [],
  topics = [],
  topicsAny = [],
  tags = [],
  tagsAny = [],
  text = null,
  query = null,
  allTerms = false,
  sort = undefined,
  snippets = DEFAULT_SNIPPETS,
  limit = DEFAULT_LIMIT,
  projection = [...DEFAULT_FIELDS],
  readFileImpl = readFile,
  readdirImpl = readdir,
  lstatImpl = lstat,
} = {}) {
  if (typeof vaultRoot !== 'string' || !vaultRoot) throw new SearchError('invalid_vault');
  if (!Array.isArray(roots) || !roots.length) throw new SearchError('invalid_scope');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new SearchError('invalid_limit');

  const hasQuery = query !== null && query !== undefined;
  const queryConcepts = hasQuery ? extractQueryConcepts(query) : null;
  const conceptMatcher = queryConcepts ? buildConceptMatcher(queryConcepts) : null;
  const normalizedQueryPhrase = hasQuery ? normalizePhrase(query) : '';
  const effectiveSort = parseSort(sort, { hasQuery });
  const snippetsLimit = parseSnippets(snippets);
  const needle = typeof text === 'string' && text.trim() ? text.trim().toLowerCase() : null;
  const normalizedTopicsAny = normalizeListOption(topicsAny);
  const normalizedTagsAny = normalizeListOption(tagsAny)
    .map((tag) => tag.normalize('NFC').toLowerCase());

  const validatedRoots = roots.map((root) => validateScopeRoot(root));
  const resolvedVaultRoot = path.resolve(vaultRoot);

  // TOCTOU boundary: containment relies on point-in-time async lstat checks
  // during traversal and file opening; concurrent OS/vault mutations during a scan
  // remain bounded to cooperative same-user processes.
  let vaultExists = true;
  try {
    const vaultStats = await lstatImpl(resolvedVaultRoot);
    if (vaultStats.isSymbolicLink() || !vaultStats.isDirectory()) {
      throw new SearchError('invalid_vault', 'vaultRoot must be a non-symlink directory');
    }
  } catch (error) {
    if (error instanceof SearchError) throw error;
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      vaultExists = false;
    } else {
      throw error;
    }
  }

  const scannedEntries = [];
  const seenPaths = new Set();
  for (const { relativeRoot, segments } of validatedRoots) {
    const scope = inferScopeForRoot(relativeRoot, scopeByRoot);
    const absoluteRoot = path.resolve(resolvedVaultRoot, ...segments);
    const relativeToVault = path.relative(resolvedVaultRoot, absoluteRoot);
    if (
      !relativeToVault
      || relativeToVault === '..'
      || relativeToVault.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeToVault)
    ) {
      throw new SearchError('invalid_scope', `scope root escapes vault: ${relativeRoot}`);
    }
    if (!vaultExists) continue;

    let current = resolvedVaultRoot;
    let missingRoot = false;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]);
      let stats;
      try {
        stats = await lstatImpl(current);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          missingRoot = true;
          break;
        }
        throw error;
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new SearchError('invalid_scope', `scope root contains symlink or non-directory: ${relativeRoot}`);
      }
    }
    if (missingRoot) continue;

    for (const relativePath of await listMarkdown(readdirImpl, absoluteRoot, relativeRoot)) {
      if (seenPaths.has(relativePath)) continue;
      seenPaths.add(relativePath);
      scannedEntries.push({ path: relativePath, scope });
    }
  }
  scannedEntries.sort((left, right) => left.path.localeCompare(right.path));

  const outcomes = new Array(scannedEntries.length);
  let nextIndex = 0;
  const workerCount = Math.min(FILE_READ_CONCURRENCY, Math.max(1, scannedEntries.length));

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < scannedEntries.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const { path: relativePath, scope } = scannedEntries[idx];
      const absolutePath = path.resolve(resolvedVaultRoot, ...relativePath.split('/'));
      try {
        const stats = await noteStat(absolutePath, lstatImpl);
        if (!stats) {
          outcomes[idx] = { kind: 'skip' };
          continue;
        }
        const rawContent = readFileImpl === readFile
          ? await readFileImpl(absolutePath)
          : await readFileImpl(absolutePath, 'utf8');
        const rawBytes = Buffer.isBuffer(rawContent)
          ? rawContent
          : (rawContent instanceof Uint8Array
            ? Buffer.from(rawContent.buffer, rawContent.byteOffset, rawContent.byteLength)
            : Buffer.from(String(rawContent), 'utf8'));
        const rawText = Buffer.isBuffer(rawContent) || rawContent instanceof Uint8Array
          ? rawBytes.toString('utf8')
          : String(rawContent);
        const note = fastParseNote(rawText);
        const data = note.data;
        const queryIndex = conceptMatcher
          ? indexDocumentForQuery(relativePath, data, note.body, conceptMatcher, normalizedQueryPhrase)
          : null;

        let matched = true;
        if (!fields.every(({ key, value }) => scalarMatches(valueOf(data, key), value))) matched = false;
        else if (!topics.every((topic) => includesTopic(data, topic))) matched = false;
        else if (normalizedTopicsAny.length && !normalizedTopicsAny.some((topic) => includesTopic(data, topic))) matched = false;
        else if (!tags.every((tag) => includesTag(data, tag))) matched = false;
        else if (normalizedTagsAny.length && !normalizedTagsAny.some((tag) => includesTagCaseInsensitive(data, tag))) matched = false;
        else if (needle && !searchableText(data, note.body).includes(needle)) matched = false;
        else if (queryConcepts) {
          const required = allTerms ? queryConcepts.length : 1;
          if (queryIndex.matchedConceptCount < required) matched = false;
        }

        outcomes[idx] = {
          kind: 'valid',
          queryIndex,
          candidate: matched
            ? {
              path: relativePath,
              rawBytes,
              scope,
              data,
              body: queryConcepts && snippetsLimit > 0 ? note.body : '',
              classificationState: classificationStateOf(data),
              matchedConceptCount: queryIndex ? queryIndex.matchedConceptCount : 0,
              matchedTerms: queryIndex ? queryIndex.matchedTerms : [],
              lenByField: queryIndex ? queryIndex.lenByField : null,
              tfByField: queryIndex ? queryIndex.tfByField : null,
              phraseMatch: queryIndex ? queryIndex.phraseMatch : false,
              score: 0,
            }
            : null,
        };
      } catch (error) {
        outcomes[idx] = {
          kind: 'error',
          path: relativePath,
          code: error?.code === 'invalid_yaml' ? 'invalid_yaml' : 'read_failed',
        };
      }
    }
  }));

  const errors = [];
  let errorsTotal = 0;
  let validDocCount = 0;
  const totalLenByField = Object.fromEntries(BM25F_FIELDS.map(({ name }) => [name, 0]));
  const dfByConcept = Object.create(null);
  const matches = [];

  for (const outcome of outcomes) {
    if (!outcome || outcome.kind === 'skip') continue;
    if (outcome.kind === 'error') {
      errorsTotal += 1;
      if (errors.length < MAX_ERRORS) {
        errors.push({ path: outcome.path, code: outcome.code });
      }
      continue;
    }
    validDocCount += 1;
    if (outcome.queryIndex) {
      for (const { name } of BM25F_FIELDS) {
        totalLenByField[name] += outcome.queryIndex.lenByField[name];
      }
      for (const key of outcome.queryIndex.matchedTerms) {
        dfByConcept[key] = (dfByConcept[key] ?? 0) + 1;
      }
    }
    if (outcome.candidate) matches.push(outcome.candidate);
  }

  if (queryConcepts && matches.length) {
    const avgLenByField = {};
    for (const { name } of BM25F_FIELDS) {
      avgLenByField[name] = validDocCount > 0 ? totalLenByField[name] / validDocCount : 0;
    }
    for (const match of matches) {
      match.score = scoreDocumentBm25F({
        concepts: queryConcepts,
        tfByField: match.tfByField,
        lenByField: match.lenByField,
        avgLenByField,
        dfByConcept,
        docCount: validDocCount,
        phraseMatch: match.phraseMatch,
      });
    }
  }

  if (effectiveSort === 'relevance') {
    matches.sort((left, right) => {
      const byConcepts = right.matchedConceptCount - left.matchedConceptCount;
      if (byConcepts !== 0) return byConcepts;
      const byScore = Math.round(right.score * 1e4) - Math.round(left.score * 1e4);
      if (byScore !== 0) return byScore;
      const byDate = sortKey(right.data).localeCompare(sortKey(left.data));
      if (byDate !== 0) return byDate;
      return left.path.localeCompare(right.path);
    });
  } else {
    matches.sort((left, right) => {
      const byDate = sortKey(right.data).localeCompare(sortKey(left.data));
      if (byDate !== 0) return byDate;
      const byScore = Math.round(right.score * 1e4) - Math.round(left.score * 1e4);
      if (byScore !== 0) return byScore;
      return left.path.localeCompare(right.path);
    });
  }

  const sliced = matches.slice(0, limit);

  const page = sliced.map(({ path: notePath, data }) => {
    const record = { path: notePath };
    for (const key of projection) {
      const value = valueOf(data, key);
      if (value === undefined) continue;
      record[key] = value instanceof Date ? value.toISOString() : value;
    }
    return record;
  });

  const results = sliced.map((match) => {
    const entry = {
      path: match.path,
      sha256: createHash('sha256').update(match.rawBytes).digest('hex'),
      scope: match.scope,
      classification_state: match.classificationState,
      score: match.score,
      matched_concept_count: match.matchedConceptCount,
      matched_terms: match.matchedTerms,
      snippets: conceptMatcher && snippetsLimit > 0
        ? extractSnippetsWithMatcher(match.body, conceptMatcher, snippetsLimit)
        : [],
    };
    for (const key of RESULT_FRONTMATTER_FIELDS) {
      const value = valueOf(match.data, key);
      if (value === undefined) continue;
      entry[key] = value instanceof Date ? value.toISOString() : value;
    }
    return entry;
  });

  const counts = aggregateCounts(matches, page.length);

  return {
    schema: SCHEMA_VERSION,
    status: errorsTotal > 0 ? 'partial' : 'ok',
    complete: errorsTotal === 0,
    unreadableCount: errorsTotal,
    omittedErrorCount: Math.max(0, errorsTotal - MAX_ERRORS),
    vault: path.basename(vaultRoot),
    scanned: scannedEntries.length,
    matched: matches.length,
    returned: page.length,
    truncated: matches.length > page.length,
    query: queryConcepts
      ? {
        raw: query,
        concepts: queryConcepts.map((concept) => concept.key),
        allTerms: Boolean(allTerms),
        sort: effectiveSort,
      }
      : null,
    counts,
    notes: page,
    results,
    errors,
  };
}
