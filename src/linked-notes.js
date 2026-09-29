import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stateRoot as automationStateRoot } from './config.js';
import { parseNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { applyTransaction } from './vault.js';

const VERSION = 1;
const COVERAGE = '99 출처 점검.md';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const jsonHash = (value) => hash(JSON.stringify(value));
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const requireValue = (condition, code) => { if (!condition) fail(code); };
const normalize = (value) => value.normalize('NFC');
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;

async function optionalRead(file) {
  try { return await readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function exists(file) {
  try { await access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function atomicJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

function remoteUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail('invalid_source_url'); }
  requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, 'invalid_source_url');
  url.hash = '';
  return url.href;
}

function canonicalRemoteUrl(value) {
  const url = new URL(remoteUrl(value));
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/iu.test(key) || ['fbclid', 'gclid', 'xmt'].includes(key)) url.searchParams.delete(key);
  }
  return url.href;
}

function parseSourceUri(sourceUri) {
  let uri;
  try { uri = new URL(sourceUri); } catch { fail('invalid_source_uri'); }
  requireValue(uri.protocol === 'obsidian:' && uri.hostname === 'open', 'invalid_source_uri');
  const vaultName = uri.searchParams.get('vault');
  const file = uri.searchParams.get('file');
  requireValue(nonempty(vaultName) && nonempty(file), 'invalid_source_uri');
  return { vaultName: normalize(vaultName), sourceRelativePath: normalize(/\.md$/iu.test(file) ? file.replace(/\.md$/iu, '.md') : `${file}.md`) };
}

async function bindSource(sourceUri, vaultRoot) {
  const { vaultName, sourceRelativePath } = parseSourceUri(sourceUri);
  const root = await realpath(vaultRoot);
  requireValue(normalize(path.basename(root)) === vaultName, 'vault_name_path_mismatch');
  await resolveSafeVaultPath(root, sourceRelativePath);
  return { sourceUri, vaultRoot: root, sourceRelativePath, vaultName };
}

function sourceEntries(text) {
  const { body } = parseNote(text);
  const offset = text.slice(0, text.length - body.length).split('\n').length - 1;
  const lines = body.split(/\r?\n/u);
  const entries = [];
  const remaining = lines.map((line) => line);
  let fenced = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(```|~~~)/u.test(lines[index])) { fenced = !fenced; continue; }
    if (fenced) continue;
    let line = lines[index];
    const found = [];
    line = line.replace(/!?\[\[([^\]]+)\]\]/gu, (match, target) => {
      found.push({ kind: 'local', target: target.split('|')[0].split('#')[0], label: target, embed: match.startsWith('!') });
      return '';
    });
    line = line.replace(/\[([^\]]*)\]\((https?:\/\/[^\s]+?)\)/gu, (_match, label, url) => {
      found.push({ kind: 'remote', target: url, label }); return '';
    });
    line = line.replace(/https?:\/\/[^\s<>]+/gu, (url) => {
      found.push({ kind: 'remote', target: url.replace(/[.,;]+$/u, ''), label: '' }); return '';
    });
    if (!found.length) continue;
    remaining[index] = '';
    let annotation = line.trim().replace(/^[-*]\s*/u, '');
    if (!annotation) {
      for (const adjacent of [index + 1, index - 1]) {
        const candidate = remaining[adjacent]?.trim();
        if (candidate && !/https?:\/\/|\[\[|^\d+[.)]\s|^#/u.test(candidate)) {
          annotation = candidate; remaining[adjacent] = ''; break;
        }
      }
    }
    for (const entry of found) entries.push({ ...entry, annotation, line: index + offset + 1 });
  }
  let prose = [];
  let start = 0;
  const flush = () => {
    const content = prose.join('\n').trim();
    if (content) entries.push({ kind: 'prose', target: content, text: content, annotation: '', line: start + offset + 1 });
    prose = [];
  };
  for (let index = 0; index < remaining.length; index += 1) {
    const line = remaining[index];
    if (/^\[\^[^\]]+\]:\s*$/u.test(line.trim())) continue;
    if (!line.trim() && !prose.length) continue;
    if ((/^\s*\d+[.)]\s/u.test(line) && prose.some((value) => value.trim())) || (!line && entries.some((entry) => entry.line === index + offset + 1))) flush();
    if (!prose.length) start = index;
    prose.push(line);
  }
  flush();
  return entries.sort((a, b) => a.line - b.line);
}

async function fileIndex(root, excluded) {
  const files = [];
  async function visit(relative = '') {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (normalize(next) === normalize(excluded)) continue;
      if (entry.isDirectory()) await visit(next);
      else if (entry.isFile()) files.push(next);
    }
  }
  await visit();
  return files;
}

async function inventory(binding, source, outputDir) {
  const resources = new Map();
  let indexed;
  for (const entry of sourceEntries(source)) {
    let identity;
    let contentHash = null;
    let localPath = null;
    let status = null;
    if (entry.kind === 'remote') identity = remoteUrl(entry.target);
    else if (entry.kind === 'prose') {
      identity = hash(normalize(entry.text)); contentHash = hash(entry.text);
    } else {
      const target = normalize(entry.target);
      const candidates = [target, ...(!path.extname(target) ? [`${target}.md`] : [])];
      const matches = [];
      for (const candidate of candidates) {
        const absolute = await resolveSafeVaultPath(binding.vaultRoot, candidate);
        if (await optionalRead(absolute) !== null) matches.push(candidate);
      }
      if (!matches.length) {
        indexed ??= await fileIndex(binding.vaultRoot, outputDir);
        matches.push(...indexed.filter((file) => candidates.some((candidate) => normalize(file) === candidate || normalize(path.basename(file)) === candidate)));
      }
      const unique = [...new Set(matches)];
      status = unique.length === 1 ? 'present' : unique.length ? 'ambiguous' : 'missing';
      localPath = unique.length === 1 ? unique[0] : null;
      identity = normalize(localPath ?? target);
      if (localPath) contentHash = hash(await readFile(await resolveSafeVaultPath(binding.vaultRoot, localPath)));
    }
    const id = `${entry.kind}-${hash(identity).slice(0, 20)}`;
    let resource = resources.get(id);
    if (!resource) {
      resource = { id, kind: entry.kind, target: entry.target, identity, localPath, localStatus: status, contentHash, occurrences: [], ...(entry.kind === 'prose' ? { text: entry.text } : {}) };
      resources.set(id, resource);
    }
    resource.occurrences.push({ line: entry.line, annotation: entry.annotation, label: entry.label ?? '', originalTarget: entry.target });
  }
  for (const resource of resources.values()) {
    resource.inputHash = jsonHash([resource.identity, resource.contentHash, resource.localStatus, resource.occurrences.map(({ annotation, label }) => [annotation, label])]);
  }
  return [...resources.values()];
}

function markers(jobId) {
  return { begin: `<!-- linked-note-refresh:${jobId}:begin -->`, end: `<!-- linked-note-refresh:${jobId}:end -->` };
}

function generatedBlock(text, jobId) {
  const { begin, end } = markers(jobId);
  const start = text.indexOf(begin);
  const finish = text.indexOf(end);
  requireValue(start !== -1 && finish > start && text.indexOf(begin, start + 1) === -1 && text.indexOf(end, finish + 1) === -1, 'generated_content_modified');
  return { start, finish: finish + end.length, content: text.slice(start, finish + end.length) };
}

async function resolveOutputPath(binding, outputDir, target = '') {
  const relative = target ? `${outputDir}/${target}` : outputDir;
  const absolute = await resolveSafeVaultPath(binding.vaultRoot, relative);
  let current = binding.vaultRoot;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    try { requireValue(!(await lstat(current)).isSymbolicLink(), 'target_symlink'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return absolute;
}

async function outputSnapshot(binding, outputDir, manifest) {
  const directory = await resolveOutputPath(binding, outputDir);
  const snapshot = {};
  async function visit(relative) {
    let entries;
    try { entries = await readdir(path.join(directory, relative), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      requireValue(!entry.isSymbolicLink(), 'target_symlink');
      const target = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(target);
      else {
        const bytes = await readFile(await resolveSafeVaultPath(binding.vaultRoot, `${outputDir}/${target}`));
        const previous = manifest?.outputs?.[target];
        if (previous) {
          const currentHash = previous.kind === 'markdown' ? hash(generatedBlock(bytes.toString('utf8'), manifest.jobId).content) : hash(bytes);
          requireValue(currentHash === previous.managedHash, 'generated_content_modified');
        }
        snapshot[target] = hash(bytes);
      }
    }
  }
  await visit('');
  for (const target of Object.keys(manifest?.outputs ?? {})) requireValue(snapshot[target], 'generated_content_missing');
  return snapshot;
}

async function recover(jobDir, binding) {
  const pendingPath = path.join(jobDir, 'pending.json');
  const bytes = await optionalRead(pendingPath);
  if (!bytes) return;
  const pending = JSON.parse(bytes);
  const matches = async (states) => {
    for (const [relative, expected] of Object.entries(states)) {
      const current = await optionalRead(await resolveSafeVaultPath(binding.vaultRoot, relative));
      if ((current === null ? null : hash(current)) !== expected) return false;
    }
    return true;
  };
  if (await matches(pending.after)) await atomicJson(path.join(jobDir, 'manifest.json'), pending.manifest);
  else requireValue(await matches(pending.before), 'refresh_recovery_conflict');
  await rm(pendingPath);
}

export async function planLinkedNotes({ sourceUri, vaultRoot, stateRoot = path.join(automationStateRoot(), 'linked-refresh'), refreshRemote = false }) {
  requireValue(nonempty(sourceUri), 'source_uri_required');
  const { vaultName, sourceRelativePath } = parseSourceUri(sourceUri);
  const uriId = jsonHash([vaultName, sourceRelativePath]);
  if (!vaultRoot) {
    const bindingBytes = await optionalRead(path.join(stateRoot, 'bindings', `${uriId}.json`));
    requireValue(bindingBytes !== null, 'vault_root_required');
    vaultRoot = JSON.parse(bindingBytes).vaultRoot;
  }
  const binding = await bindSource(sourceUri, vaultRoot);
  const jobId = jsonHash([normalize(binding.vaultRoot), binding.sourceRelativePath]).slice(0, 24);
  const jobDir = path.join(stateRoot, jobId);
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  requireValue(!(await exists(path.join(jobDir, 'apply.lock'))), 'refresh_locked');
  await recover(jobDir, binding);
  const manifestBytes = await optionalRead(path.join(jobDir, 'manifest.json'));
  const previous = manifestBytes ? JSON.parse(manifestBytes) : null;
  const outputDir = `${path.basename(binding.sourceRelativePath, '.md')} - 분석`;
  const source = await readFile(await resolveSafeVaultPath(binding.vaultRoot, binding.sourceRelativePath), 'utf8');
  const resources = await inventory(binding, source, outputDir);
  const preimages = await outputSnapshot(binding, outputDir, previous);
  const needsVisit = resources.filter((resource) => {
    const before = previous?.resources?.[resource.id];
    return !before?.evidence || (resource.kind === 'remote' ? refreshRemote : before.contentHash !== resource.contentHash || before.localStatus !== resource.localStatus);
  }).map(({ id }) => id);
  const needsAnalysis = resources.filter((resource) => needsVisit.includes(resource.id) || previous?.resources?.[resource.id]?.inputHash !== resource.inputHash).map(({ id }) => id);
  const sourceHash = hash(source);
  const basisDigest = jsonHash([VERSION, sourceHash, resources.map(({ id, inputHash }) => [id, inputHash])]);
  const unchanged = previous?.basisDigest === basisDigest && !needsVisit.length && !needsAnalysis.length;
  if (unchanged) return { status: 'unchanged', jobId, outputDir, coverage: previous.coverage, needsVisit: [], needsAnalysis: [], changedTargets: [] };
  const planId = randomUUID();
  const plan = { schemaVersion: VERSION, planId, jobId, jobDir, ...binding, outputDir, sourceHash, basisDigest, resources, needsVisit, needsAnalysis, removedIds: Object.keys(previous?.resources ?? {}).filter((id) => !resources.some((resource) => resource.id === id)), preimages, manifestHash: manifestBytes ? hash(manifestBytes) : null, previous };
  const planPath = path.join(jobDir, 'plans', `${planId}.json`);
  await atomicJson(planPath, plan);
  await atomicJson(path.join(stateRoot, 'bindings', `${uriId}.json`), binding);
  return { status: 'planned', planPath, planId, jobId, basisDigest, outputDir, resources, needsVisit, needsAnalysis, removedIds: plan.removedIds, targets: Object.keys(previous?.outputs ?? {}) };
}

function recordsById(records, activeIds) {
  requireValue(Array.isArray(records), 'invalid_packet');
  const mapped = new Map();
  for (const record of records) {
    requireValue(record && activeIds.has(record.id) && !mapped.has(record.id), 'invalid_resource_id');
    mapped.set(record.id, record);
  }
  return mapped;
}

function validateEvidence(record, resource) {
  requireValue(record.inputHash === resource.inputHash, 'evidence_input_mismatch');
  requireValue(['read', 'partial', 'blocked', 'unreadable', 'missing', 'ambiguous'].includes(record.status), 'invalid_evidence_status');
  requireValue(nonempty(record.accessedAt) && Number.isFinite(Date.parse(record.accessedAt)), 'invalid_access_time');
  requireValue(typeof record.content === 'string' && Array.isArray(record.citations), 'invalid_evidence');
  requireValue(Array.isArray(record.attempts) && record.attempts.length && record.attempts.every((attempt) => ['read', 'browser', 'image', 'local'].includes(attempt.method) && nonempty(attempt.url) && nonempty(attempt.outcome)), 'visit_evidence_required');
  if (resource.kind === 'remote') {
    requireValue(record.requestedUrl === resource.target && record.attempts.some((attempt) => attempt.url === resource.target), 'original_visit_required');
    if (record.finalUrl !== null) remoteUrl(record.finalUrl);
    requireValue(!['read', 'partial'].includes(record.status) || nonempty(record.finalUrl), 'final_url_required');
  }
  if (resource.kind === 'local' && ['missing', 'ambiguous'].includes(resource.localStatus)) {
    requireValue(record.status === resource.localStatus, 'local_access_status_mismatch');
  }
  const readable = ['read', 'partial'].includes(record.status);
  requireValue(readable ? nonempty(record.content) && record.citations.length > 0 : !record.content.trim() && nonempty(record.reason), 'substantive_evidence_required');
  if (record.status !== 'read') requireValue(nonempty(record.reason), 'evidence_reason_required');
  const ids = new Set();
  for (const citation of record.citations) {
    requireValue(nonempty(citation.id) && nonempty(citation.text) && !ids.has(citation.id), 'invalid_citation');
    ids.add(citation.id);
  }
  return { ...record, contentHash: hash(record.content) };
}

function validateAnalysis(record, resource, evidence, categories) {
  requireValue(record.inputHash === resource.inputHash, 'analysis_input_mismatch');
  requireValue(['title', 'summary', 'application', 'limitations'].every((key) => typeof record[key] === 'string') && nonempty(record.title) && nonempty(record.summary), 'invalid_analysis');
  requireValue(Array.isArray(record.categoryIds) && record.categoryIds.every((id) => categories.has(id)) && Array.isArray(record.findings), 'invalid_analysis');
  const citations = new Set(evidence.citations.map(({ id }) => id));
  for (const finding of record.findings) requireValue(nonempty(finding.text) && Array.isArray(finding.citationIds) && finding.citationIds.length && finding.citationIds.every((id) => citations.has(id)), 'unsupported_finding');
  if (!['read', 'partial'].includes(evidence.status)) requireValue(!record.categoryIds.length && !record.findings.length, 'unavailable_content_claim');
  return record;
}

function safeAsset(content, kind) {
  if (kind === 'png') {
    requireValue(content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'invalid_png');
    return;
  }
  const text = content.toString('utf8');
  requireValue(kind === 'svg' ? /<svg\b/iu.test(text) : /<html\b/iu.test(text), 'invalid_asset');
  requireValue(!/<(?:script|iframe|object|embed|base|form)\b|\bon\w+\s*=|javascript\s*:|@import|<link\b|<!ENTITY|\bsrcset\s*=|http-equiv\s*=/iu.test(text), 'unsafe_asset');
  for (const match of text.matchAll(/url\(([^)]+)\)/giu)) {
    const target = match[1].trim().replace(/^(['"])(.*)\1$/u, '$2');
    requireValue(target.startsWith('#') || target.startsWith('data:'), 'external_asset');
  }
  for (const match of text.matchAll(/<([a-z][\w:-]*)\b[^>]*?\b(?:src|href|xlink:href)\s*=\s*(["'])(.*?)\2/giu)) {
    if (match[1].toLowerCase() === 'a') continue;
    requireValue(match[3].startsWith('#') || match[3].startsWith('data:'), 'external_asset');
  }
}

async function outputBytes(output, packetPath) {
  requireValue((typeof output.content === 'string') !== (typeof output.contentPath === 'string'), 'output_content_required');
  if (typeof output.content === 'string') return Buffer.from(output.content);
  const root = await realpath(path.dirname(packetPath));
  const requested = path.resolve(root, output.contentPath);
  const real = await realpath(requested);
  requireValue(real.startsWith(`${root}${path.sep}`), 'unsafe_content_path');
  return readFile(real);
}

function coverageBody(plan, resources) {
  const escape = (value) => String(value).replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ');
  const lines = ['# 출처 점검', '', `원본: [[${plan.sourceRelativePath.replace(/\.md$/u, '')}]]`, '', '상태는 실제 접근 결과입니다. 부분 접근과 차단을 전체 원문 분석으로 간주하지 않습니다.', '', '| 출처 ID | 원본 위치 | 접근 상태 | 최종 주소 / 로컬 파일 | 한계 |', '| --- | --- | --- | --- | --- |'];
  for (const resource of Object.values(resources)) lines.push(`| ${resource.id} | ${resource.occurrences.map(({ line }) => `L${line}`).join(', ')} | ${resource.evidence.status} | ${escape(resource.evidence.finalUrl ?? resource.localPath ?? '원본 본문')} | ${escape(resource.evidence.reason ?? resource.analysis.limitations)} |`);
  return `${lines.join('\n')}\n`;
}

export async function applyLinkedNotes({ planPath, packetPath, dryRun = false }) {
  const plan = JSON.parse(await readFile(planPath, 'utf8'));
  const packet = JSON.parse(await readFile(packetPath, 'utf8'));
  requireValue(plan.schemaVersion === VERSION && packet.schemaVersion === VERSION && packet.planId === plan.planId && packet.basisDigest === plan.basisDigest, 'packet_plan_mismatch');
  const binding = await bindSource(plan.sourceUri, plan.vaultRoot);
  requireValue(binding.vaultRoot === plan.vaultRoot && binding.sourceRelativePath === plan.sourceRelativePath, 'stale_plan');
  const lockPath = path.join(plan.jobDir, 'apply.lock');
  try { await mkdir(lockPath); } catch (error) { if (error.code === 'EEXIST') fail('refresh_locked'); throw error; }
  try {
    const manifestPath = path.join(plan.jobDir, 'manifest.json');
    const currentManifest = await optionalRead(manifestPath);
    requireValue((currentManifest === null ? null : hash(currentManifest)) === plan.manifestHash, 'stale_plan');
    const source = await readFile(await resolveSafeVaultPath(plan.vaultRoot, plan.sourceRelativePath), 'utf8');
    requireValue(hash(source) === plan.sourceHash, 'stale_plan');
    const currentResources = await inventory(binding, source, plan.outputDir);
    requireValue(jsonHash(currentResources) === jsonHash(plan.resources), 'stale_plan');
    const currentOutputs = await outputSnapshot(binding, plan.outputDir, plan.previous);
    requireValue(jsonHash(Object.entries(currentOutputs).sort()) === jsonHash(Object.entries(plan.preimages).sort()), 'stale_plan');
    const activeIds = new Set(plan.resources.map(({ id }) => id));
    const evidence = recordsById(packet.evidence, activeIds);
    const analyses = recordsById(packet.analyses, activeIds);
    requireValue(plan.needsVisit.every((id) => evidence.has(id)) && plan.needsAnalysis.every((id) => analyses.has(id)), 'incomplete_coverage');
    requireValue(Array.isArray(packet.categories), 'invalid_categories');
    const categories = new Set();
    for (const category of packet.categories) {
      requireValue(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(category.id) && nonempty(category.label) && !categories.has(category.id), 'invalid_categories');
      categories.add(category.id);
    }
    requireValue((plan.previous?.categories ?? []).every(({ id }) => categories.has(id)), 'category_identity_removed');
    const resources = {};
    for (const resource of plan.resources) {
      const previous = plan.previous?.resources?.[resource.id];
      const nextEvidence = evidence.has(resource.id) ? validateEvidence(evidence.get(resource.id), resource) : previous?.evidence;
      requireValue(nextEvidence, 'incomplete_coverage');
      const nextAnalysis = analyses.has(resource.id) ? validateAnalysis(analyses.get(resource.id), resource, nextEvidence, categories) : previous?.analysis;
      requireValue(nextAnalysis, 'incomplete_coverage');
      const canonicalIdentity = resource.kind === 'remote' && ['read', 'partial'].includes(nextEvidence.status)
        ? canonicalRemoteUrl(nextEvidence.finalUrl)
        : resource.identity;
      resources[resource.id] = {
        ...resource,
        canonicalId: `${resource.kind}-${hash(canonicalIdentity).slice(0, 20)}`,
        evidence: nextEvidence,
        analysis: nextAnalysis,
      };
    }
    const analysisDigest = jsonHash([
      Object.values(resources).sort((a, b) => a.id.localeCompare(b.id)).map((resource) => {
        const { accessedAt, attempts, ...substantiveEvidence } = resource.evidence;
        return [resource.id, resource.inputHash, substantiveEvidence, resource.analysis];
      }),
      packet.categories,
    ]);
    const analysisChanged = plan.previous && plan.previous.analysisDigest !== analysisDigest;
    requireValue(Array.isArray(packet.outputs), 'invalid_outputs');
    const submitted = new Set();
    const kinds = new Set();
    for (const output of packet.outputs) {
      requireValue(nonempty(output.path) && output.path === normalize(output.path) && !submitted.has(output.path) && output.path !== COVERAGE, 'invalid_output_target');
      requireValue({ markdown: '.md', svg: '.svg', html: '.html', png: '.png' }[output.kind] === path.extname(output.path), 'invalid_output_kind');
      await resolveOutputPath(binding, plan.outputDir, output.path);
      submitted.add(output.path); kinds.add(output.kind);
    }
    requireValue(['markdown', 'svg', 'html'].every((kind) => kinds.has(kind)), 'visual_outputs_required');
    requireValue(Object.keys(plan.previous?.outputs ?? {}).every((target) => target === COVERAGE || submitted.has(target)), 'output_target_removed');
    const outputs = [...packet.outputs, { path: COVERAGE, kind: 'markdown', content: coverageBody(plan, resources) }];
    const writes = new Map();
    const expected = new Map([[plan.sourceRelativePath, source]]);
    for (const resource of plan.resources) {
      if (!resource.localPath) continue;
      const bytes = await readFile(await resolveSafeVaultPath(plan.vaultRoot, resource.localPath));
      requireValue(hash(bytes) === resource.contentHash, 'stale_plan');
      expected.set(resource.localPath, bytes);
    }
    const outputState = {};
    const before = {};
    const after = {};
    for (const output of outputs) {
      const relative = `${plan.outputDir}/${output.path}`;
      requireValue(relative !== plan.sourceRelativePath && !plan.resources.some(({ localPath }) => localPath && normalize(localPath) === relative), 'source_target_collision');
      const current = await optionalRead(await resolveOutputPath(binding, plan.outputDir, output.path));
      const previous = plan.previous?.outputs?.[output.path];
      requireValue(current === null || previous, 'target_collision');
      let bytes = await outputBytes(output, packetPath);
      let managedHash;
      if (output.kind === 'markdown') {
        const text = bytes.toString('utf8');
        requireValue(!text.includes('<!-- linked-note-refresh:') && !/^---\s*$/mu.test(text.split('\n')[0]), 'invalid_generated_markdown');
        const { begin, end } = markers(plan.jobId);
        const block = `${begin}\n${text.trimEnd()}\n${end}`;
        managedHash = hash(block);
        if (current) {
          const currentText = current.toString('utf8');
          const priorBlock = generatedBlock(currentText, plan.jobId);
          bytes = Buffer.from(currentText.slice(0, priorBlock.start) + block + currentText.slice(priorBlock.finish));
        } else bytes = Buffer.from(`---\nlinked_refresh_owner: ${plan.jobId}\n---\n\n${block}\n\n## 내 메모\n\n`);
      } else {
        safeAsset(bytes, output.kind);
        managedHash = hash(bytes);
      }
      if (analysisChanged && output.path !== COVERAGE && previous?.managedHash === managedHash) {
        requireValue(nonempty(output.unchangedReason), 'unchanged_output_reason_required');
      }
      outputState[output.path] = { kind: output.kind, managedHash, hash: hash(bytes), analysisDigest, ...(output.unchangedReason ? { unchangedReason: output.unchangedReason } : {}) };
      before[relative] = current === null ? null : hash(current);
      after[relative] = hash(bytes);
      if (current === null || !current.equals(bytes)) { writes.set(relative, bytes); expected.set(relative, current); }
    }
    const coverage = {};
    for (const resource of Object.values(resources)) coverage[resource.evidence.status] = (coverage[resource.evidence.status] ?? 0) + 1;
    coverage.resources = plan.resources.length;
    coverage.occurrences = plan.resources.reduce((sum, resource) => sum + resource.occurrences.length, 0);
    coverage.canonicalResources = new Set(Object.values(resources).map(({ canonicalId }) => canonicalId)).size;
    coverage.remote = {};
    for (const resource of Object.values(resources).filter(({ kind }) => kind === 'remote')) {
      coverage.remote[resource.evidence.status] = (coverage.remote[resource.evidence.status] ?? 0) + 1;
    }
    const manifest = { schemaVersion: VERSION, jobId: plan.jobId, sourceUri: plan.sourceUri, vaultRoot: plan.vaultRoot, sourceRelativePath: plan.sourceRelativePath, outputDir: plan.outputDir, sourceHash: plan.sourceHash, basisDigest: plan.basisDigest, analysisDigest, resources, categories: packet.categories, outputs: outputState, coverage };
    const result = { status: dryRun ? 'dry-run' : writes.size ? 'applied' : 'unchanged', changedTargets: [...writes.keys()], coverage, jobDir: plan.jobDir };
    if (dryRun) return result;
    await atomicJson(path.join(plan.jobDir, 'pending.json'), { before, after, manifest });
    if (writes.size) result.transactionId = await applyTransaction({ vaultRoot: plan.vaultRoot, stateRoot: plan.jobDir, writes, expected });
    await atomicJson(manifestPath, manifest);
    await rm(path.join(plan.jobDir, 'pending.json'));
    return result;
  } finally { await rm(lockPath, { recursive: true, force: true }); }
}
