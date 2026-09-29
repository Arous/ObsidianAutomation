import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import YAML from 'yaml';

import { parseNote, updateFrontmatter } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { processNote } from './processor.js';
import { completeJson } from './provider.js';
import { applyTransaction } from './vault.js';
import { compileExtraDrops, normalizeTaxonomyFields, taxonomyKey } from './taxonomy.js';

const RAW_FRONTMATTER = /^---(\r?\n)[\s\S]*?\1---(?:\1|$)/u;

export function repairInvalidFrontmatter(text) {
  try {
    parseNote(text);
    return { status: 'valid', text };
  } catch (error) {
    if (error.code !== 'invalid_yaml') return { status: 'unrepairable', text, error: error.code ?? 'invalid_yaml' };
  }
  const frontmatter = text.match(RAW_FRONTMATTER);
  if (!frontmatter) return { status: 'unrepairable', text, error: 'invalid_yaml' };
  const pattern = /^([ \t]*source_title:[ \t]*)([^\r\n]+)$/gmu;
  const matches = [...text.slice(0, frontmatter[0].length).matchAll(pattern)];
  if (matches.length !== 1) return { status: 'unrepairable', text, error: 'invalid_yaml' };
  const rawTitle = matches[0][2].trim();
  if (!rawTitle.includes(': ') || /^["'[{]/u.test(rawTitle)) {
    return { status: 'unrepairable', text, error: 'invalid_yaml' };
  }
  const repairedText = text.replace(pattern, `$1${JSON.stringify(rawTitle)}`);
  try {
    const repaired = parseNote(repairedText);
    const originalBody = text.slice(frontmatter[0].length);
    if (repaired.body !== originalBody || repaired.data.source_title !== rawTitle) {
      return { status: 'unrepairable', text, error: 'lossy_yaml_repair' };
    }
    return { status: 'repaired', text: repairedText, changes: [{ field: 'source_title', action: 'quote' }] };
  } catch {
    return { status: 'unrepairable', text, error: 'invalid_yaml' };
  }
}

function normalizedDomains(data, primaryDomain, taxonomy) {
  const values = Array.isArray(data.domains) ? data.domains : [];
  const selected = new Set([primaryDomain]);
  for (const value of values) {
    let mapped = value;
    if (value === '기술') mapped = primaryDomain;
    else if (value === 'AI 엔지니어링') mapped = '인공지능';
    else if (['개발 도구', 'AI 영상 생성'].includes(value)) continue;
    if (taxonomy.primaryDomains.has(mapped)) selected.add(mapped);
  }
  return [primaryDomain, ...taxonomy.primary_domains.filter((domain) => domain !== primaryDomain && selected.has(domain))].slice(0, 2);
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function planLegacyNote({
  relativePath,
  text,
  notesRoot,
  taxonomy,
  deprecatedPaths = new Set(),
  kind = 'all',
  primaryDomainOverride,
  extraDrops = null,
}) {
  if (!['all', 'taxonomy', 'metadata'].includes(kind)) throw new Error(`invalid migration kind: ${kind}`);
  let note;
  try {
    note = parseNote(text);
  } catch (error) {
    return { status: 'unrepairable', path: relativePath, error: error.code ?? 'invalid_yaml' };
  }
  if (note.data.classification_locked === true && !deprecatedPaths.has(relativePath)) {
    return { status: 'locked', path: relativePath };
  }
  const prefix = `${notesRoot}/`;
  if (!relativePath.startsWith(prefix)) return { status: 'out_of_scope', path: relativePath };
  const folderSegments = relativePath.slice(prefix.length).split('/').slice(0, -1);
  const override = primaryDomainOverride !== undefined;
  const primaryDomain = override ? primaryDomainOverride : folderSegments[0];
  if (!override && !taxonomy.primaryDomains.has(primaryDomain)) {
    return { status: 'unrepairable', path: relativePath, error: 'uncontrolled_folder_domain' };
  }
  const domains = normalizedDomains(note.data, primaryDomain, taxonomy);
  const normalized = normalizeTaxonomyFields(note.data, {
    taxonomy,
    mode: 'legacy',
    primaryDomain,
    evidence: `${note.data.title ?? ''}\n${note.body}`,
    domains,
    folderSegments,
    extraDrops,
  });
  const patch = {};
  const setIfChanged = (field, value) => {
    if (!sameValue(note.data[field], value)) patch[field] = value;
  };
  if (kind !== 'taxonomy') {
    setIfChanged('primary_domain', primaryDomain);
    setIfChanged('domains', domains);
    if (deprecatedPaths.has(relativePath)) {
      setIfChanged('maturity', 'deprecated');
      setIfChanged('classification_locked', true);
    }
  }
  if (kind !== 'metadata') {
    setIfChanged('tags', normalized.fields.tags);
    setIfChanged('topics', normalized.fields.topics);
    for (const field of ['entities', 'platforms', 'deployment']) {
      if (normalized.fields[field].length || note.data[field] != null) setIfChanged(field, normalized.fields[field]);
    }
    for (const field of ['license', 'maturity']) {
      if (normalized.fields[field] != null) setIfChanged(field, normalized.fields[field]);
    }
  }
  const nextText = Object.keys(patch).length ? updateFrontmatter(text, patch) : text;
  const after = { ...note.data, ...patch };
  const domainChanges = [];
  if (note.data.primary_domain !== primaryDomain) {
    domainChanges.push({ action: 'repair', field: 'primary_domain', value: note.data.primary_domain ?? null, result: primaryDomain });
  }
  if (!sameValue(note.data.domains, domains)) {
    domainChanges.push({ action: 'repair', field: 'domains', value: note.data.domains ?? null, result: domains });
  }
  return {
    status: nextText === text ? 'unchanged' : 'change',
    path: relativePath,
    before: note.data,
    after,
    text: nextText,
    changes: [
      ...(kind === 'taxonomy' ? [] : domainChanges),
      ...(kind === 'metadata' ? [] : normalized.changes),
    ],
    unresolved: kind === 'metadata' ? [] : normalized.unresolved,
    candidates: normalized.candidates,
    canonical: {
      tags: normalized.fields.tags.filter((value) => taxonomy.routes.get(taxonomyKey(value))?.role === 'tags'),
      topics: normalized.fields.topics.filter((value) => taxonomy.routes.get(taxonomyKey(value))?.role === 'topics'),
    },
  };
}

const toPosix = (value) => value.split(path.sep).join('/');

async function markdownFiles(vaultRoot, relativeRoot) {
  const start = await resolveSafeVaultPath(vaultRoot, relativeRoot);
  const files = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
        files.push(toPosix(path.relative(vaultRoot, absolute)));
      }
    }
  }
  await visit(start);
  return files.sort((left, right) => left.localeCompare(right, 'ko'));
}

function domainOf(relativePath, notesRoot) {
  const prefix = `${notesRoot}/`;
  return relativePath.startsWith(prefix) ? relativePath.slice(prefix.length).split('/')[0] : null;
}

export async function planVaultMigration({ config, taxonomy, kind, domain, now = () => new Date() }) {
  if (!['taxonomy', 'metadata'].includes(kind)) throw new Error(`invalid migration kind: ${kind}`);
  if (domain && !taxonomy.primaryDomains.has(domain)) throw new Error(`unknown domain: ${domain}`);
  const deprecatedPaths = new Set(taxonomy.migration?.deprecated_notes ?? []);
  const externalPaths = new Set(taxonomy.migration?.external_local_only_notes ?? []);
  const notePaths = await markdownFiles(config.vault_path, config.paths.notes);
  const notes = [];
  for (const relativePath of notePaths) {
    if (domain && domainOf(relativePath, config.paths.notes) !== domain) continue;
    const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
    notes.push(planLegacyNote({
      relativePath,
      text: await readFile(filePath, 'utf8'),
      notesRoot: config.paths.notes,
      taxonomy,
      deprecatedPaths,
      kind,
    }));
  }

  const baseDeletions = [];
  if (kind === 'metadata' && !domain) {
    for (const relativePath of await markdownFiles(config.vault_path, config.paths.review)) {
      const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
      const text = await readFile(filePath, 'utf8');
      const repair = repairInvalidFrontmatter(text);
      if (repair.status === 'repaired') {
        notes.push({
          status: 'repair',
          path: relativePath,
          text: repair.text,
          before: {},
          after: parseNote(repair.text).data,
          changes: repair.changes,
          unresolved: [],
          candidates: [],
          requires_external_classification: externalPaths.has(relativePath),
        });
      } else if (repair.status === 'unrepairable') {
        notes.push({ status: 'unrepairable', path: relativePath, error: repair.error });
      }
    }
    for (const name of taxonomy.migration?.obsolete_bases ?? []) {
      const relativePath = `${config.paths.bases}/${name}`;
      try {
        await readFile(await resolveSafeVaultPath(config.vault_path, relativePath));
        baseDeletions.push(relativePath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  const summary = {
    scanned: notes.length,
    changed: notes.filter(({ status }) => ['change', 'repair'].includes(status)).length,
    unchanged: notes.filter(({ status }) => status === 'unchanged').length,
    locked: notes.filter(({ status }) => status === 'locked').length,
    unrepairable: notes.filter(({ status }) => status === 'unrepairable').length,
    unresolved: notes.reduce((total, note) => total + (note.unresolved?.length ?? 0), 0),
  };
  return {
    version: 1,
    kind,
    dry_run: true,
    domain: domain ?? null,
    generated_at: now().toISOString(),
    summary,
    notes,
    base_deletions: baseDeletions,
    taxonomy,
  };
}

export async function applyVaultMigration({ config, taxonomy, stateRoot, domain }) {
  if (!taxonomy?.routes) throw new Error('compiled taxonomy is required');
  if (domain && !taxonomy.primaryDomains.has(domain)) throw new Error(`unknown domain: ${domain}`);
  const deprecatedPaths = new Set(taxonomy.migration?.deprecated_notes ?? []);
  const notePaths = await markdownFiles(config.vault_path, config.paths.notes);
  const writes = new Map();
  const expected = new Map();
  const summary = { scanned: 0, changed: 0, locked: 0, unrepairable: 0 };
  for (const relativePath of notePaths) {
    if (domain && domainOf(relativePath, config.paths.notes) !== domain) continue;
    summary.scanned += 1;
    const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
    const text = await readFile(filePath, 'utf8');
    const plan = planLegacyNote({
      relativePath,
      text,
      notesRoot: config.paths.notes,
      taxonomy,
      deprecatedPaths,
      kind: 'taxonomy',
    });
    if (plan.status === 'change') {
      writes.set(relativePath, plan.text);
      expected.set(relativePath, text);
      summary.changed += 1;
    } else if (plan.status === 'locked') {
      summary.locked += 1;
    } else if (plan.status === 'unrepairable') {
      summary.unrepairable += 1;
    }
  }
  if (writes.size === 0) return { applied: false, transaction_id: null, ...summary };
  const transactionId = await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot,
    writes,
    expected,
  });
  return { applied: true, transaction_id: transactionId, ...summary };
}

function hasTaxonomyValues(data) {
  return ['tags', 'topics'].some((field) => Array.isArray(data[field])
    && data[field].some((value) => typeof value === 'string' && value.trim()));
}

function consolidationOverride(notesRoot, relativePath, data, taxonomy) {
  const folderSegments = relativePath.slice(`${notesRoot}/`.length).split('/').slice(0, -1);
  const folderDomain = folderSegments[0];
  const declared = data.primary_domain;
  if (typeof declared === 'string' && taxonomy.primaryDomains.has(declared) && declared !== folderDomain) {
    return declared;
  }
  return undefined;
}

function consolidationPlan({
  relativePath,
  text,
  note,
  notesRoot,
  taxonomy,
  deprecatedPaths,
  extraDrops,
}) {
  const folderSegments = relativePath.slice(`${notesRoot}/`.length).split('/').slice(0, -1);
  const folderDomain = folderSegments[0];
  const declared = note.data.primary_domain;
  if (!taxonomy.primaryDomains.has(folderDomain)
    && !(typeof declared === 'string' && taxonomy.primaryDomains.has(declared))) {
    return { status: 'domain_unknown', path: relativePath };
  }
  return planLegacyNote({
    relativePath,
    text,
    notesRoot,
    taxonomy,
    deprecatedPaths,
    kind: 'taxonomy',
    primaryDomainOverride: consolidationOverride(notesRoot, relativePath, note.data, taxonomy),
    extraDrops,
  });
}

export async function planConsolidation({ config, taxonomy, extraDrops = null, now = () => new Date() }) {
  if (!taxonomy?.routes) throw new Error('compiled taxonomy is required');
  const deprecatedPaths = new Set(taxonomy.migration?.deprecated_notes ?? []);
  const notes = [];
  for (const rootName of ['notes', 'review']) {
    const notesRoot = config.paths[rootName];
    for (const relativePath of await markdownFiles(config.vault_path, notesRoot)) {
      const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
      const text = await readFile(filePath, 'utf8');
      let note;
      try {
        note = parseNote(text);
      } catch {
        notes.push({ status: 'unrepairable', path: relativePath, error: 'invalid_yaml' });
        continue;
      }
      if (note.data.classification_locked === true) {
        notes.push({ status: 'locked', path: relativePath });
        continue;
      }
      if (!hasTaxonomyValues(note.data)) {
        notes.push({ status: 'no_values', path: relativePath });
        continue;
      }
      notes.push(consolidationPlan({
        relativePath,
        text,
        note,
        notesRoot,
        taxonomy,
        deprecatedPaths,
        extraDrops,
      }));
    }
  }
  const summary = {
    scanned: notes.length,
    changed: notes.filter(({ status }) => status === 'change').length,
    locked: notes.filter(({ status }) => status === 'locked').length,
    unrepairable: notes.filter(({ status }) => status === 'unrepairable').length,
    no_values: notes.filter(({ status }) => status === 'no_values').length,
    domain_unknown: notes.filter(({ status }) => status === 'domain_unknown').length,
    unresolved: notes.reduce((total, note) => total + (note.unresolved?.length ?? 0), 0),
  };
  return {
    version: 1,
    kind: 'consolidate',
    dry_run: true,
    domain: null,
    generated_at: now().toISOString(),
    summary,
    notes,
    base_deletions: [],
    taxonomy,
  };
}

export async function applyConsolidation({ config, taxonomy, stateRoot, extraDrops = null }) {
  if (!taxonomy?.routes) throw new Error('compiled taxonomy is required');
  const deprecatedPaths = new Set(taxonomy.migration?.deprecated_notes ?? []);
  const writes = new Map();
  const expected = new Map();
  const summary = { scanned: 0, changed: 0, locked: 0, unrepairable: 0, no_values: 0, domain_unknown: 0 };
  for (const rootName of ['notes', 'review']) {
    const notesRoot = config.paths[rootName];
    for (const relativePath of await markdownFiles(config.vault_path, notesRoot)) {
      summary.scanned += 1;
      const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
      const text = await readFile(filePath, 'utf8');
      let note;
      try {
        note = parseNote(text);
      } catch {
        summary.unrepairable += 1;
        continue;
      }
      if (note.data.classification_locked === true) {
        summary.locked += 1;
        continue;
      }
      if (!hasTaxonomyValues(note.data)) {
        summary.no_values += 1;
        continue;
      }
      const plan = consolidationPlan({
        relativePath,
        text,
        note,
        notesRoot,
        taxonomy,
        deprecatedPaths,
        extraDrops,
      });
      if (plan.status === 'change') {
        writes.set(relativePath, plan.text);
        expected.set(relativePath, text);
        summary.changed += 1;
      } else if (plan.status === 'unrepairable') {
        summary.unrepairable += 1;
      } else if (plan.status === 'domain_unknown') {
        summary.domain_unknown += 1;
      }
    }
  }
  if (writes.size === 0) return { applied: false, transaction_id: null, ...summary };
  const transactionId = await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot,
    writes,
    expected,
  });
  return { applied: true, transaction_id: transactionId, ...summary };
}

export async function loadExtraDrops(filePath) {
  return compileExtraDrops(YAML.parse(await readFile(filePath, 'utf8')));
}

function externalPreviewError() {
  const error = new Error('external preview path is not explicitly approved');
  error.code = 'external_preview_scope';
  return error;
}

export async function addExternalPreviews(report, {
  config,
  taxonomy,
  stateRoot,
  complete = completeJson,
  process = processNote,
}) {
  if (report.kind !== 'metadata' || report.dry_run !== true) throw externalPreviewError();
  const allowed = new Set(taxonomy.migration?.external_local_only_notes ?? []);
  const targets = report.notes.filter(({ requires_external_classification }) => requires_external_classification);
  if (targets.length > 5 || targets.some(({ path: relativePath }) => !allowed.has(relativePath))) {
    throw externalPreviewError();
  }
  const providers = {
    ...config.providers,
    primary: 'openai',
    fallback: null,
    openai: { ...config.providers?.openai },
  };
  for (const note of targets) {
    const result = await process({
      config,
      taxonomy,
      stateRoot,
      relativePath: note.path,
      dryRun: true,
      includePrivateCandidates: false,
      readText: async () => note.text,
      complete: (request) => complete({ ...request, providers, localOnly: false }),
    });
    note.external_preview = {
      status: result.status,
      action: result.action,
      proposed_path: result.proposed_path,
      error: result.error,
      provider: 'openai',
      model: providers.openai?.model,
      classification: result.classification,
    };
  }
  report.summary.external_previews = targets.length;
  report.summary.external_preview_successes = targets.filter(({ external_preview: preview }) => (
    preview?.status === 'dry-run' && preview.classification
  )).length;
  report.summary.external_preview_failures = targets.length - report.summary.external_preview_successes;
  return report;
}

const REPORT_FIELDS = [
  'primary_domain', 'domains', 'tags', 'topics', 'entities', 'license', 'maturity',
  'platforms', 'deployment', 'classification_locked',
];

function selectMetadata(data = {}) {
  return Object.fromEntries(REPORT_FIELDS.filter((field) => data[field] !== undefined).map((field) => [field, data[field]]));
}

function reportValue(report) {
  const mappings = new Map();
  const notes = report.notes.map((note) => {
    for (const change of note.changes ?? []) {
      const key = JSON.stringify([change.field, change.value, change.action, change.result]);
      const current = mappings.get(key) ?? { ...change, count: 0, paths: [] };
      current.count += 1;
      current.paths.push(note.path);
      mappings.set(key, current);
    }
    return {
      path: note.path,
      status: note.status,
      ...(note.error ? { error: note.error } : {}),
      before: selectMetadata(note.before),
      after: selectMetadata(note.after),
      changes: note.changes ?? [],
      unresolved: note.unresolved ?? [],
      candidates: note.candidates ?? [],
      ...(note.requires_external_classification ? { requires_external_classification: true } : {}),
      ...(note.external_preview ? { external_preview: note.external_preview } : {}),
    };
  });
  return {
    version: report.version,
    kind: report.kind,
    dry_run: true,
    domain: report.domain,
    generated_at: report.generated_at,
    summary: report.summary,
    base_deletions: report.base_deletions,
    vocabulary: {
      tags: report.taxonomy.tags.entries.map(({ name, category, status, aliases = [] }) => ({ name, category, status, aliases })),
      topics: report.taxonomy.topics.entries.map(({ name, domain, status, aliases = [] }) => ({ name, domain, status, aliases })),
    },
    mappings: [...mappings.values()],
    notes,
  };
}

function markdownReport(details) {
  const lines = [
    `# Taxonomy ${details.kind} dry-run`,
    '',
    `- 생성: ${details.generated_at}`,
    `- 도메인: ${details.domain ?? '전체'}`,
    `- 스캔: ${details.summary.scanned}`,
    `- 변경 제안: ${details.summary.changed}`,
    `- 잠금: ${details.summary.locked}`,
    `- 수리 불가: ${details.summary.unrepairable}`,
    `- 미해결 값: ${details.summary.unresolved}`,
    '',
    '## 노트',
    '',
    '| 경로 | 상태 | 미해결 |',
    '|---|---:|---:|',
    ...details.notes.map((note) => `| ${note.path.replaceAll('|', '\\|')} | ${note.status} | ${note.unresolved?.length ?? 0} |`),
    '',
    '## 미해결 값',
    '',
  ];
  for (const note of details.notes) {
    for (const item of note.unresolved ?? []) lines.push(`- ${note.path}: ${item.field} = ${item.value} (${item.reason})`);
  }
  if (!details.notes.some(({ unresolved }) => unresolved.length)) lines.push('- 없음');
  return `${lines.join('\n')}\n`;
}

export async function writeMigrationReport(report, { reportsRoot }) {
  const directory = path.join(reportsRoot, report.generated_at.replace(/[:.]/gu, '-'));
  await mkdir(directory, { recursive: true });
  const details = reportValue(report);
  const json = path.join(directory, `${report.kind}.json`);
  const markdown = path.join(directory, `${report.kind}.md`);
  await Promise.all([
    writeFile(json, `${JSON.stringify(details, null, 2)}\n`, { flag: 'wx' }),
    writeFile(markdown, markdownReport(details), { flag: 'wx' }),
  ]);
  return { directory, json, markdown };
}
