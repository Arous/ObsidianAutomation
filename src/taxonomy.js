import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

function codedError(message) {
  const error = new Error(message);
  error.code = 'invalid_taxonomy';
  return error;
}

export function taxonomyKey(value) {
  return String(value ?? '').normalize('NFC').trim().toLocaleLowerCase('en-US')
    .replace(/[\s_-]+/gu, '-');
}

function list(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw codedError(`${field} must be a string array`);
  }
  return value.map((item) => item.trim());
}

export function compileTaxonomy(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== 1) throw codedError('unsupported taxonomy');
  const primaryDomains = new Set(list(raw.primary_domains, 'primary_domains'));
  if (primaryDomains.size === 0) throw codedError('primary_domains is empty');
  const routes = new Map();

  function addRoute(value, route) {
    const key = taxonomyKey(value);
    if (!key) throw codedError('empty taxonomy value');
    const previous = routes.get(key);
    if (previous && (previous.role !== route.role || previous.value !== route.value)) {
      throw codedError(`ambiguous taxonomy alias: ${value}`);
    }
    routes.set(key, route);
  }

  function entries(section, role, valueKey = 'name') {
    const result = listEntries(section?.entries, role);
    for (const entry of result) {
      const value = entry[valueKey];
      if (typeof value !== 'string' || !value.trim()) throw codedError(`invalid ${role} value`);
      const route = { ...entry, role, value: value.trim() };
      addRoute(value, route);
      for (const alias of list(entry.aliases, `${role}.aliases`)) addRoute(alias, route);
    }
    return result;
  }

  const tags = entries(raw.tags, 'tags');
  const topics = entries(raw.topics, 'topics');
  for (const entry of tags) {
    if (!['architecture', 'interface', 'workflow', 'quality'].includes(entry.category)) {
      throw codedError(`invalid tag category: ${entry.category}`);
    }
    if (!['active', 'provisional'].includes(entry.status)) throw codedError(`invalid tag status: ${entry.status}`);
  }
  for (const entry of topics) {
    if (entry.domain !== 'shared' && !primaryDomains.has(entry.domain)) {
      throw codedError(`invalid topic domain: ${entry.domain}`);
    }
    if (!['active', 'provisional'].includes(entry.status)) throw codedError(`invalid topic status: ${entry.status}`);
  }

  const entities = entries(raw.entities, 'entities');
  const verdictValues = (raw.verdict?.values ?? []).map((value) => String(value ?? '').trim()).filter(Boolean);
  if (new Set(verdictValues).size !== verdictValues.length) throw codedError('duplicate verdict value');
  const properties = {};
  for (const role of ['license', 'maturity', 'platforms', 'deployment']) {
    properties[role] = listEntries(raw.properties?.[role], role);
    for (const entry of properties[role]) {
      if (typeof entry.value !== 'string' || !entry.value.trim()) throw codedError(`invalid ${role} value`);
      const route = { ...entry, role, value: entry.value.trim() };
      addRoute(entry.value, route);
      for (const alias of list(entry.aliases, `${role}.aliases`)) addRoute(alias, route);
    }
  }
  for (const entry of listEntries(raw.drop, 'drop')) {
    if (typeof entry.value !== 'string' || !entry.value.trim()) throw codedError('invalid drop value');
    const route = { ...entry, role: 'drop', value: entry.value.trim() };
    addRoute(entry.value, route);
    for (const alias of list(entry.aliases, 'drop.aliases')) addRoute(alias, route);
  }

  return {
    ...raw,
    primaryDomains,
    routes,
    tags: { ...raw.tags, entries: tags },
    topics: { ...raw.topics, entries: topics },
    entities: { ...raw.entities, entries: entities },
    properties,
  };
}

export function compileExtraDrops(raw) {
  const values = Array.isArray(raw) ? raw : raw?.values;
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || !value.trim())) {
    throw codedError('invalid extra drops');
  }
  return new Set(values.map((value) => taxonomyKey(value)));
}

export async function loadTaxonomy(filePath = DEFAULT_TAXONOMY) {
  let raw;
  try {
    raw = YAML.parse(await readFile(filePath, 'utf8'));
  } catch (cause) {
    const error = codedError('taxonomy could not be loaded');
    error.cause = cause;
    throw error;
  }
  return compileTaxonomy(raw);
}

export function taxonomyPrompt(taxonomy) {
  if (!taxonomy?.routes) throw codedError('compiled taxonomy is required');
  const tags = {};
  for (const entry of taxonomy.tags.entries.filter(({ status }) => status === 'active')) {
    (tags[entry.category] ??= []).push(entry.name);
  }
  const topics = {};
  for (const entry of taxonomy.topics.entries.filter(({ status }) => status === 'active')) {
    (topics[entry.domain] ??= []).push(entry.name);
  }
  const propertyValues = Object.fromEntries(Object.entries(taxonomy.properties)
    .map(([field, entries]) => [field, entries.map(({ value }) => value)]));
  return {
    primary_domains: [...taxonomy.primary_domains],
    verdict: taxonomy.verdict?.values ?? [],
    folder_categories: taxonomy.folder_categories ?? {},
    tags,
    topics,
    entities: { mode: 'official-name-open-list', aliases: taxonomy.entities.entries.map(({ name }) => name) },
    properties: propertyValues,
    limits: {
      domains: 2,
      tags_total: Number(taxonomy.tags.total_limit) || 6,
      tags_per_category: Number(taxonomy.tags.category_limit) || 2,
      topics_suggested: [Number(taxonomy.topics.suggested_min) || 3, Number(taxonomy.topics.suggested_max) || 5],
      topics_hard: Number(taxonomy.topics.hard_limit) || 8,
      entities: Number(taxonomy.entities.limit) || 5,
    },
  };
}

function listEntries(value, field) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw codedError(`${field} must be an object array`);
  }
  return value;
}

function evidenceCount(evidence, route) {
  const haystack = taxonomyKey(evidence);
  return [route.value, ...(route.aliases ?? [])].reduce((best, value) => {
    const needle = taxonomyKey(value);
    if (!needle) return best;
    let count = 0;
    let offset = 0;
    while ((offset = haystack.indexOf(needle, offset)) !== -1) {
      count += 1;
      offset += needle.length;
    }
    return Math.max(best, count);
  }, 0);
}

function limited(items, limit, evidence, changes) {
  if (!Number.isFinite(limit) || items.length <= limit) return items;
  const ranked = items.map((item, index) => ({
    item,
    index,
    evidence: evidenceCount(evidence, item.route),
    priority: Number(item.route.priority) || 0,
  })).sort((a, b) => b.evidence - a.evidence || b.priority - a.priority || a.index - b.index);
  const kept = new Set(ranked.slice(0, limit).map(({ item }) => item.key));
  for (const { item } of ranked.slice(limit)) changes.push({ action: 'limit', field: item.field, value: item.input });
  return items.filter((item) => kept.has(item.key));
}

export function normalizeTaxonomyFields(value, {
  taxonomy,
  mode = 'generated',
  primaryDomain,
  evidence = '',
  domains = [],
  folderSegments = [],
  extraDrops = null,
} = {}) {
  if (!taxonomy?.routes) throw codedError('compiled taxonomy is required');
  if (!['generated', 'legacy'].includes(mode)) throw codedError('invalid normalization mode');
  if (extraDrops != null && !(extraDrops instanceof Set)) throw codedError('extra drops must be a Set');
  const output = { tags: [], topics: [], entities: [], platforms: [], deployment: [] };
  const collected = { tags: [], topics: [], entities: [] };
  const seen = Object.fromEntries(Object.keys(output).map((field) => [field, new Set()]));
  const candidates = [];
  const unresolved = [];
  const changes = [];
  const structuralKeys = new Set([...domains, ...folderSegments].map(taxonomyKey));

  function add(field, canonical, route, input, sourceField) {
    const key = taxonomyKey(canonical);
    if (seen[field].has(key)) return;
    seen[field].add(key);
    if (field === 'tags' || field === 'topics' || field === 'entities') {
      collected[field].push({ key, value: canonical, route, input, field, sourceField });
    } else {
      output[field].push(canonical);
    }
    if (canonical !== input || field !== sourceField) {
      changes.push({ action: field === sourceField ? 'canonicalize' : 'move', from: sourceField, to: field, value: input, result: canonical });
    }
  }

  function unresolvedValue(field, input, reason, route) {
    if (mode === 'generated') {
      candidates.push({ field, value: input, proposed: route?.value ?? null, reason });
      return;
    }
    if (field === 'license' || field === 'maturity') {
      unresolved.push({ field, value: input, reason });
      return;
    }
    add(field, input, { role: field, value: input, priority: 0 }, input, field);
    unresolved.push({ field, value: input, reason });
  }

  function routeValue(input, sourceField) {
    if (['tags', 'topics'].includes(sourceField) && structuralKeys.has(taxonomyKey(input))) {
      changes.push({ action: 'duplicate', field: sourceField, value: input });
      return;
    }
    const route = taxonomy.routes.get(taxonomyKey(input));
    if (!route) {
      if (extraDrops?.has(taxonomyKey(input)) && ['tags', 'topics'].includes(sourceField)) {
        changes.push({ action: 'drop', field: sourceField, value: input });
        return;
      }
      if (sourceField === 'entities') return add('entities', input, { role: 'entities', value: input }, input, sourceField);
      if (sourceField === 'platforms') return add('platforms', taxonomyKey(input), { role: 'platforms', value: input }, input, sourceField);
      if (sourceField === 'license') {
        output.license = taxonomyKey(input);
        return;
      }
      return unresolvedValue(sourceField, input, 'unknown');
    }
    if (route.role === 'drop') {
      changes.push({ action: 'drop', field: sourceField, value: input });
      return;
    }
    if ((route.role === 'tags' || route.role === 'topics') && route.status !== 'active') {
      return unresolvedValue(sourceField, input, 'provisional', route);
    }
    if (route.role === 'topics' && route.domain !== 'shared' && route.domain !== primaryDomain) {
      return unresolvedValue(sourceField, input, 'wrong_domain', route);
    }
    if (route.role === 'license' || route.role === 'maturity') {
      if (output[route.role] && output[route.role] !== route.value) {
        return unresolvedValue(sourceField, input, 'property_conflict', route);
      }
      output[route.role] = route.value;
      if (sourceField !== route.role || input !== route.value) {
        changes.push({ action: sourceField === route.role ? 'canonicalize' : 'move', from: sourceField, to: route.role, value: input, result: route.value });
      }
      return;
    }
    add(route.role, route.value, route, input, sourceField);
  }

  for (const field of ['tags', 'topics', 'entities', 'platforms', 'deployment']) {
    for (const input of list(value?.[field], field)) routeValue(input, field);
  }
  for (const field of ['license', 'maturity']) {
    if (value?.[field] != null && String(value[field]).trim()) routeValue(String(value[field]).trim(), field);
  }

  const categoryLimit = Number(taxonomy.tags.category_limit) || 2;
  const controlledTags = collected.tags.filter(({ route }) => route.status === 'active');
  const unresolvedTags = collected.tags.filter(({ route }) => route.status !== 'active');
  const tagGroups = new Map();
  for (const item of controlledTags) {
    const group = tagGroups.get(item.route.category) ?? [];
    group.push(item);
    tagGroups.set(item.route.category, group);
  }
  const categoryLimited = [...tagGroups.values()].flatMap((items) => limited(items, categoryLimit, evidence, changes));
  const tags = limited(categoryLimited, Number(taxonomy.tags.total_limit) || 6, evidence, changes);
  const controlledTopics = collected.topics.filter(({ route }) => route.status === 'active');
  const unresolvedTopics = collected.topics.filter(({ route }) => route.status !== 'active');
  const topics = limited(controlledTopics, Number(taxonomy.topics.hard_limit) || 8, evidence, changes);
  const entities = limited(collected.entities, Number(taxonomy.entities.limit) || 5, evidence, changes);

  output.tags = [...tags, ...unresolvedTags].map(({ value: item }) => item);
  output.topics = [...topics, ...unresolvedTopics].map(({ value: item }) => item);
  output.entities = entities.map(({ value: item }) => item);
  return { fields: output, candidates, unresolved, changes };
}

export async function recordTaxonomyCandidates(stateRoot, notePath, candidates, { now = () => new Date() } = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  // ponytail: the worker is single-threaded; add a file lock if multiple workers are ever supported.
  const filePath = path.join(stateRoot, 'taxonomy-candidates.json');
  let report = { version: 1, candidates: [] };
  try {
    report = JSON.parse(await readFile(filePath, 'utf8'));
    if (report.version !== 1 || !Array.isArray(report.candidates)) throw codedError('invalid candidate report');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const timestamp = now().toISOString();
  for (const candidate of candidates) {
    const value = candidate.proposed ?? taxonomyKey(candidate.value);
    if (!value || typeof candidate.field !== 'string' || typeof candidate.reason !== 'string') {
      throw codedError('invalid candidate');
    }
    let entry = report.candidates.find((item) => item.field === candidate.field && item.value === value);
    if (!entry) {
      entry = {
        field: candidate.field,
        value,
        proposed: candidate.proposed ?? null,
        reason: candidate.reason,
        notes: [],
        first_seen_at: timestamp,
      };
      report.candidates.push(entry);
    }
    if (!entry.notes.includes(notePath)) entry.notes.push(notePath);
    entry.notes.sort((left, right) => left.localeCompare(right, 'ko'));
    entry.last_seen_at = timestamp;
    entry.ready_for_review = entry.notes.length >= 2;
  }
  report.candidates.sort((left, right) => left.field.localeCompare(right.field) || left.value.localeCompare(right.value, 'ko'));
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, filePath);
  return filePath;
}

const DEFAULT_TAXONOMY = new URL('../config/taxonomy.yaml', import.meta.url);
