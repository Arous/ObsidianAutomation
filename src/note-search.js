import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { parseNote } from './note.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_DEPTH = 8;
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

function searchableText(data, body) {
  const parts = [body];
  for (const key of ['title', 'summary']) {
    const value = valueOf(data, key);
    if (typeof value === 'string') parts.push(value);
  }
  return parts.join('\n').toLocaleLowerCase();
}

function sortKey(data) {
  return [data.updated, data.created, data.accessed]
    .find((value) => typeof value === 'string' && value) ?? '';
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

async function noteStat(absolutePath, lstatImpl) {
  const stats = await lstatImpl(absolutePath);
  return stats.isFile() && !stats.isSymbolicLink() ? stats : null;
}

export async function searchNotes({
  vaultRoot,
  roots,
  fields = [],
  topics = [],
  tags = [],
  text = null,
  limit = DEFAULT_LIMIT,
  projection = [...DEFAULT_FIELDS],
  readFileImpl = readFile,
  readdirImpl = readdir,
  lstatImpl = lstat,
} = {}) {
  if (typeof vaultRoot !== 'string' || !vaultRoot) throw new SearchError('invalid_vault');
  if (!Array.isArray(roots) || !roots.length) throw new SearchError('invalid_scope');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new SearchError('invalid_limit');
  const needle = typeof text === 'string' && text.trim() ? text.trim().toLocaleLowerCase() : null;

  const scanned = [];
  const errors = [];
  for (const root of roots) {
    const relativeRoot = root.replace(/\/+$/u, '');
    const absoluteRoot = path.resolve(vaultRoot, ...relativeRoot.split('/'));
    for (const relativePath of await listMarkdown(readdirImpl, absoluteRoot, relativeRoot)) {
      scanned.push(relativePath);
    }
  }

  const matches = [];
  for (const relativePath of scanned.sort((left, right) => left.localeCompare(right))) {
    const absolutePath = path.resolve(vaultRoot, ...relativePath.split('/'));
    try {
      const stats = await noteStat(absolutePath, lstatImpl);
      if (!stats) continue;
      const note = parseNote(await readFileImpl(absolutePath, 'utf8'));
      const data = note.data;
      if (!fields.every(({ key, value }) => scalarMatches(valueOf(data, key), value))) continue;
      if (!topics.every((topic) => includesTopic(data, topic))) continue;
      if (!tags.every((tag) => includesTag(data, tag))) continue;
      if (needle && !searchableText(data, note.body).includes(needle)) continue;
      matches.push({ path: relativePath, data });
    } catch (error) {
      errors.push({
        path: relativePath,
        code: error?.code === 'invalid_yaml' ? 'invalid_yaml' : 'read_failed',
      });
    }
  }

  matches.sort((left, right) => {
    const ordering = sortKey(right.data, right.path).localeCompare(sortKey(left.data, left.path));
    return ordering !== 0 ? ordering : left.path.localeCompare(right.path);
  });

  const page = matches.slice(0, limit).map(({ path: notePath, data }) => {
    const record = { path: notePath };
    for (const key of projection) {
      const value = valueOf(data, key);
      if (value === undefined) continue;
      record[key] = value instanceof Date ? value.toISOString() : value;
    }
    return record;
  });

  return {
    vault: path.basename(vaultRoot),
    scanned: scanned.length,
    matched: matches.length,
    returned: page.length,
    truncated: matches.length > page.length,
    notes: page,
    errors,
  };
}
