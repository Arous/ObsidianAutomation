#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';

import { loadConfig, stateRoot as defaultStateRoot } from '../src/config.js';
import { evaluateSubjectShadow, TAU_SEC_THRESHOLDS } from '../src/jev-shadow.js';
import { resolveSafeVaultPath } from '../src/paths.js';
import { fetchVerifiedPublicInput, isQueueablePublicSource } from '../src/public-input.js';
import { loadTaxonomy } from '../src/taxonomy.js';

const DEFAULT_SAMPLE = 60;
const DEFAULT_SEED = 20261216;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_MAX_CHARS = 28_000;
const MAX_FRONTMATTER_BYTES = 64 * 1024;
const FRONTMATTER_OPEN = /^(?:\uFEFF)?---\r?\n/u;
const FRONTMATTER_CLOSE_STREAM = /\r?\n---\r?\n/u;
const FRONTMATTER_CLOSE_EOF = /\r?\n---(?:\r?\n|$)/u;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fold = (value) => (typeof value === 'string' ? value.normalize('NFC').toLowerCase() : '');
const within = (candidate, root) => Boolean(root) && (candidate === root || candidate.startsWith(`${root}/`));
const round4 = (value) => Math.round(value * 10_000) / 10_000;

export function parseCliArgs(argv) {
  const opts = {
    mode: null,
    sample: DEFAULT_SAMPLE,
    seed: DEFAULT_SEED,
    concurrency: DEFAULT_CONCURRENCY,
    maxChars: DEFAULT_MAX_CHARS,
    out: null,
    stateRoot: null,
    home: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      if (opts.mode === 'live') throw new Error('Cannot combine --dry-run and --live');
      opts.mode = 'dry-run';
    } else if (arg === '--live') {
      if (opts.mode === 'dry-run') throw new Error('Cannot combine --dry-run and --live');
      opts.mode = 'live';
    } else if (arg === '--sample') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value) || value < 1) throw new Error('--sample must be a positive integer');
      opts.sample = value;
    } else if (arg === '--seed') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value)) throw new Error('--seed must be an integer');
      opts.seed = value;
    } else if (arg === '--concurrency') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value) || value < 1 || value > 16) throw new Error('--concurrency must be an integer between 1 and 16');
      opts.concurrency = value;
    } else if (arg === '--max-chars') {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      if (!Number.isInteger(value) || value < 100) throw new Error('--max-chars must be an integer >= 100');
      opts.maxChars = value;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out requires a path');
      opts.out = value;
    } else if (arg === '--state-root' || arg === '--config-root') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a directory`);
      opts.stateRoot = value;
    } else if (arg === '--home') {
      const value = argv[++i];
      if (!value) throw new Error('--home requires a directory');
      opts.home = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  opts.mode = opts.mode ?? 'dry-run';
  return opts;
}

// Reads ONLY up to the closing YAML frontmatter fence so vault note bodies are never loaded.
export async function readFrontmatterOnly(filePath, { maxBytes = MAX_FRONTMATTER_BYTES } = {}) {
  let handle = null;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: 'not_regular_file', data: {} };

    const chunkSize = 4096;
    const chunks = [];
    let totalBytes = 0;
    let combined = '';
    let openMatch = null;
    let closeMatch = null;

    while (totalBytes < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - totalBytes);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, totalBytes);
      const eof = !bytesRead || (totalBytes + bytesRead) >= info.size;
      if (bytesRead) {
        chunks.push(buffer.subarray(0, bytesRead));
        totalBytes += bytesRead;
        combined = Buffer.concat(chunks).toString('utf8');
      }

      if (!openMatch) {
        if (combined.length < 4 && !eof) continue;
        openMatch = FRONTMATTER_OPEN.exec(combined);
        if (!openMatch) {
          return { ok: false, reason: 'no_frontmatter', data: {} };
        }
      }

      const afterOpen = combined.slice(openMatch[0].length);
      closeMatch = (eof ? FRONTMATTER_CLOSE_EOF : FRONTMATTER_CLOSE_STREAM).exec(afterOpen);
      if (closeMatch) {
        const yamlText = afterOpen.slice(0, closeMatch.index);
        const doc = YAML.parseDocument(yamlText);
        if (doc.errors.length) return { ok: false, reason: 'invalid_yaml', data: {} };
        const data = doc.toJS() ?? {};
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          return { ok: false, reason: 'invalid_yaml', data: {} };
        }
        return { ok: true, reason: null, data };
      }
      if (eof) break;
    }
    return { ok: false, reason: 'unterminated_frontmatter', data: {} };
  } catch (error) {
    if (error?.code === 'ELOOP') return { ok: false, reason: 'symlink_refused', data: {} };
    return { ok: false, reason: 'read_error', data: {} };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function walkMarkdownFiles(vaultRoot, relativeRoot) {
  const results = [];
  let rootAbsolute;
  try {
    rootAbsolute = await resolveSafeVaultPath(vaultRoot, relativeRoot);
  } catch {
    return results;
  }

  async function visit(currentDir, currentRel) {
    let dirStat;
    try {
      dirStat = await lstat(currentDir);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const nextRel = `${currentRel}/${entry.name}`;
      const nextAbs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await visit(nextAbs, nextRel);
      } else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
        results.push({ relativePath: nextRel.normalize('NFC'), absolutePath: nextAbs });
      }
    }
  }

  await visit(rootAbsolute, relativeRoot.normalize('NFC'));
  return results;
}

export function evaluateEligibility(relativePath, data, { config, taxonomy }) {
  const normalizedRel = relativePath.normalize('NFC');
  const foldedRel = fold(normalizedRel);
  const reviewRoot = fold(config.paths?.review);
  if (within(foldedRel, reviewRoot)) return { eligible: false, reason: 'review_folder' };
  if ((config.local_only_folders ?? []).some((root) => within(foldedRel, fold(root)))) {
    return { eligible: false, reason: 'local_only_folders' };
  }
  if (data.taxonomy_version !== taxonomy.taxonomy_revision) {
    return { eligible: false, reason: 'non_subject_v2' };
  }
  const primary = typeof data.primary_topic === 'string' ? data.primary_topic.trim() : '';
  if (!primary || !taxonomy.subjectNames.has(primary)) {
    return { eligible: false, reason: 'missing_or_invalid_primary_topic' };
  }
  if (Object.hasOwn(data, 'local_only') && data.local_only !== false) {
    return { eligible: false, reason: 'local_only' };
  }
  if (Object.hasOwn(data, 'classification_locked') && data.classification_locked !== false) {
    return { eligible: false, reason: 'classification_locked' };
  }
  if (data.classification_input_policy != null && !['public', 'public_source_only'].includes(data.classification_input_policy)) {
    return { eligible: false, reason: 'policy_blocked' };
  }
  if (!isQueueablePublicSource(data.source)) {
    return { eligible: false, reason: 'not_queueable_source' };
  }

  const goldSecondary = Array.isArray(data.secondary_topics)
    ? [...new Set(
      data.secondary_topics
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item && item !== primary && taxonomy.subjectNames.has(item)),
    )]
    : [];
  const goldForm = data.resource_form == null
    ? null
    : (typeof data.resource_form === 'string' && data.resource_form.trim() ? data.resource_form.trim() : null);

  return {
    eligible: true,
    reason: null,
    record: {
      noteHash12: sha256(normalizedRel).slice(0, 12),
      sortKey: normalizedRel,
      source: data.source,
      sourceAccessRelaxed: data.source_access === 'relaxed',
      goldPrimary: primary,
      goldSecondary,
      goldResourceForm: goldForm,
    },
  };
}

export async function scanEligibleNotes({ config, taxonomy }) {
  const notesDir = config?.paths?.notes;
  if (typeof notesDir !== 'string' || !notesDir.trim()) {
    throw new Error('config.paths.notes is required');
  }
  const files = await walkMarkdownFiles(config.vault_path, notesDir);
  const eligible = [];
  const excludedCounts = {
    frontmatter_error: 0,
    review_folder: 0,
    local_only_folders: 0,
    non_subject_v2: 0,
    missing_or_invalid_primary_topic: 0,
    local_only: 0,
    classification_locked: 0,
    policy_blocked: 0,
    not_queueable_source: 0,
  };

  for (const file of files) {
    const fm = await readFrontmatterOnly(file.absolutePath);
    if (!fm.ok) {
      excludedCounts.frontmatter_error += 1;
      continue;
    }
    const verdict = evaluateEligibility(file.relativePath, fm.data, { config, taxonomy });
    if (!verdict.eligible) {
      excludedCounts[verdict.reason] = (excludedCounts[verdict.reason] ?? 0) + 1;
      continue;
    }
    eligible.push(verdict.record);
  }

  eligible.sort((a, b) => a.sortKey.localeCompare(b.sortKey, 'en'));
  return { scannedCount: files.length, eligible, excludedCounts };
}

function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function selectSample(eligible, { sample = DEFAULT_SAMPLE, seed = DEFAULT_SEED } = {}) {
  const copy = [...eligible];
  const rng = createMulberry32(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.min(sample, copy.length));
}

function distributionOf(records) {
  const counts = {};
  for (const item of records) {
    counts[item.goldPrimary] = (counts[item.goldPrimary] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko')));
}

function jaccard(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  let inter = 0;
  for (const value of setA) {
    if (setB.has(value)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 1 : inter / union;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

export function computeBenchmarkMetrics(results, taxonomy) {
  const buckets = [
    { label: '[0.00, 0.50)', min: 0, max: 0.5, inclusiveMax: false, count: 0, correct: 0 },
    { label: '[0.50, 0.70)', min: 0.5, max: 0.7, inclusiveMax: false, count: 0, correct: 0 },
    { label: '[0.70, 0.85)', min: 0.7, max: 0.85, inclusiveMax: false, count: 0, correct: 0 },
    { label: '[0.85, 1.00]', min: 0.85, max: 1.0, inclusiveMax: true, count: 0, correct: 0 },
  ];

  let fetchErrorCount = 0;
  let shadowErrorCount = 0;
  const fetchErrorsByCode = {};
  const shadowErrorsByCode = {};
  let evaluatedCount = 0;
  let top1Hits = 0;
  let top3Hits = 0;
  let formHits = 0;
  let canonicalFormCount = 0;
  let canonicalFormHits = 0;

  const tauKeys = TAU_SEC_THRESHOLDS.map((t) => t.toFixed(2));
  const jaccardSums = Object.fromEntries(tauKeys.map((k) => [k, 0]));
  const nonEmptySums = Object.fromEntries(tauKeys.map((k) => [k, 0]));
  let nonEmptyCount = 0;
  const predSecCounts = Object.fromEntries(tauKeys.map((k) => [k, 0]));
  const confusionCounts = new Map();
  const latencies = [];
  let totalInputTok = 0;
  let inputTokSeen = 0;
  let totalCostUsd = 0;
  let costSeen = 0;

  for (const row of results) {
    if (typeof row.latency_ms === 'number' && Number.isFinite(row.latency_ms) && row.latency_ms >= 0) {
      latencies.push(row.latency_ms);
    }
    if (row.stage === 'fetch' && !row.ok) {
      fetchErrorCount += 1;
      fetchErrorsByCode[row.error_code] = (fetchErrorsByCode[row.error_code] ?? 0) + 1;
      continue;
    }
    if (!row.ok) {
      shadowErrorCount += 1;
      shadowErrorsByCode[row.error_code] = (shadowErrorsByCode[row.error_code] ?? 0) + 1;
      continue;
    }

    evaluatedCount += 1;
    if (row.top1_hit) top1Hits += 1;
    if (row.top3_hit) top3Hits += 1;
    if (row.form_hit) formHits += 1;

    const isCanonicalForm = row.gold_resource_form === null || taxonomy.resourceForms.has(row.gold_resource_form);
    if (isCanonicalForm) {
      canonicalFormCount += 1;
      if (row.form_hit) canonicalFormHits += 1;
    }

    const conf = row.pred_confidence ?? 0;
    for (const bucket of buckets) {
      const inLower = conf >= bucket.min;
      const inUpper = bucket.inclusiveMax ? conf <= bucket.max : conf < bucket.max;
      if (inLower && inUpper) {
        bucket.count += 1;
        if (row.top1_hit) bucket.correct += 1;
        break;
      }
    }

    if (!row.top1_hit && row.pred_primary) {
      const pairKey = `${row.gold_primary}\0${row.pred_primary}`;
      confusionCounts.set(pairKey, (confusionCounts.get(pairKey) ?? 0) + 1);
    }

    const goldSec = new Set(row.gold_secondary ?? []);
    if (goldSec.size > 0) nonEmptyCount += 1;
    for (const key of tauKeys) {
      const predList = row.pred_secondary_by_tau?.[key] ?? [];
      const predSec = new Set(predList);
      const score = jaccard(goldSec, predSec);
      jaccardSums[key] += score;
      predSecCounts[key] += predSec.size;
      if (goldSec.size > 0) nonEmptySums[key] += score;
    }

    if (typeof row.input_tok === 'number' && Number.isFinite(row.input_tok)) {
      totalInputTok += row.input_tok;
      inputTokSeen += 1;
    }
    if (typeof row.raw_cost_usd === 'number' && Number.isFinite(row.raw_cost_usd)) {
      totalCostUsd += row.raw_cost_usd;
      costSeen += 1;
    }
  }

  latencies.sort((a, b) => a - b);
  const confusionPairsTop10 = [...confusionCounts.entries()]
    .map(([key, count]) => {
      const [gold, predicted] = key.split('\0');
      return { gold, predicted, count };
    })
    .sort((a, b) => b.count - a.count || a.gold.localeCompare(b.gold, 'ko') || a.predicted.localeCompare(b.predicted, 'ko'))
    .slice(0, 10);

  return {
    evaluatedCount,
    fetchErrorCount,
    shadowErrorCount,
    fetchErrorsByCode,
    shadowErrorsByCode,
    top1Accuracy: evaluatedCount ? round4(top1Hits / evaluatedCount) : null,
    top3HitRate: evaluatedCount ? round4(top3Hits / evaluatedCount) : null,
    stratifiedTop1ByConfidence: Object.fromEntries(buckets.map((bucket) => [
      bucket.label,
      {
        count: bucket.count,
        correct: bucket.correct,
        accuracy: bucket.count ? round4(bucket.correct / bucket.count) : null,
      },
    ])),
    resourceFormAccuracy: evaluatedCount ? round4(formHits / evaluatedCount) : null,
    canonicalResourceFormAccuracy: canonicalFormCount ? round4(canonicalFormHits / canonicalFormCount) : null,
    canonicalResourceFormCount: canonicalFormCount,
    secondaryTopicsJaccard: Object.fromEntries(tauKeys.map((key) => [
      key,
      evaluatedCount ? round4(jaccardSums[key] / evaluatedCount) : null,
    ])),
    secondaryTopicsDetail: Object.fromEntries(tauKeys.map((key) => [
      key,
      {
        meanJaccard: evaluatedCount ? round4(jaccardSums[key] / evaluatedCount) : null,
        nonEmptyGoldJaccard: nonEmptyCount ? round4(nonEmptySums[key] / nonEmptyCount) : null,
        meanPredictedCount: evaluatedCount ? round4(predSecCounts[key] / evaluatedCount) : null,
      },
    ])),
    confusionPairsTop10,
    latencyMs: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length ? latencies.at(-1) : null,
      mean: latencies.length ? Math.round((latencies.reduce((acc, x) => acc + x, 0) / latencies.length) * 100) / 100 : null,
    },
    usageSummary: {
      inputTokTotal: inputTokSeen ? totalInputTok : null,
      rawCostUsdTotal: costSeen ? Math.round(totalCostUsd * 1_000_000) / 1_000_000 : null,
      pricedCalls: costSeen,
    },
  };
}

function isInsidePath(rootPath, targetPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export async function writeReportOutsideVault(outPath, vaultPath, report) {
  const resolvedOut = path.resolve(outPath);
  const outDir = path.dirname(resolvedOut);
  await mkdir(outDir, { recursive: true, mode: 0o700 });

  let vaultReal = path.resolve(vaultPath);
  try {
    vaultReal = await realpath(vaultReal);
  } catch {
    // Keep resolved path when vaultPath does not exist in isolated unit tests.
  }
  const outDirReal = await realpath(outDir);
  if (isInsidePath(vaultReal, outDirReal) || isInsidePath(vaultReal, path.resolve(outDirReal, path.basename(resolvedOut)))) {
    throw Object.assign(new Error('Refusing to write benchmark report inside Vault'), { code: 'report_inside_vault' });
  }

  let handle = null;
  try {
    handle = await open(
      resolvedOut,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const info = await handle.stat();
    if (!info.isFile()) throw Object.assign(new Error('Report path is not a regular file'), { code: 'unsafe_path' });
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw Object.assign(new Error('Refusing symlink report path'), { code: 'symlink_refused' });
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
  await chmod(outDir, 0o700).catch(() => {});
  return resolvedOut;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    for (;;) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const count = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

export async function runBenchmark(options = {}, deps = {}) {
  const mode = options.mode ?? 'dry-run';
  const sample = options.sample ?? DEFAULT_SAMPLE;
  const seed = options.seed ?? DEFAULT_SEED;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const homeDir = options.home ?? homedir();
  const effectiveStateRoot = options.stateRoot ?? defaultStateRoot({ home: homeDir });
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());

  const config = deps.config ?? await loadConfig({ home: homeDir, stateRoot: options.stateRoot });
  const taxonomy = deps.taxonomy ?? await loadTaxonomy();

  const { scannedCount, eligible, excludedCounts } = await scanEligibleNotes({ config, taxonomy });
  const sampled = selectSample(eligible, { sample, seed });

  const baseReport = {
    mode,
    timestamp: now().toISOString(),
    taxonomyRevision: taxonomy.taxonomy_revision,
    model: config.shadow_jev?.model ?? 'sionic-ai/jev-omni',
    seed,
    sampleRequested: sample,
    concurrency,
    maxChars,
    scannedCount,
    eligibleCount: eligible.length,
    sampledCount: sampled.length,
    excludedCounts,
    eligibleTopicDistribution: distributionOf(eligible),
    sampledTopicDistribution: distributionOf(sampled),
  };

  if (mode === 'dry-run') {
    if (options.out) {
      const reportPath = await writeReportOutsideVault(options.out, config.vault_path, baseReport);
      return { ...baseReport, reportPath };
    }
    return baseReport;
  }

  const fetchPublic = deps.fetchPublicInput ?? fetchVerifiedPublicInput;
  const evaluateShadow = deps.evaluateShadow ?? evaluateSubjectShadow;

  const itemResults = await runPool(sampled, concurrency, async (item) => {
    let publicEvidence;
    try {
      publicEvidence = await fetchPublic(item.source, {
        token: config.github?.token,
        relaxed: item.sourceAccessRelaxed,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.webRequestImpl ? { webRequestImpl: deps.webRequestImpl } : {}),
        ...(deps.dnsLookupImpl ? { dnsLookupImpl: deps.dnsLookupImpl } : {}),
      });
    } catch (error) {
      return {
        note_sha256_prefix: item.noteHash12,
        stage: 'fetch',
        ok: false,
        error_code: typeof error?.code === 'string' ? error.code : 'fetch_failed',
        gold_primary: item.goldPrimary,
        gold_secondary: item.goldSecondary,
        gold_resource_form: item.goldResourceForm,
        latency_ms: null,
      };
    }

    const evaluation = await evaluateShadow({
      publicEvidence,
      taxonomy,
      model: config.shadow_jev?.model,
      timeoutMs: config.shadow_jev?.timeout_ms,
      maxChars,
      baseUrl: deps.baseUrl,
      fetchImpl: deps.shadowFetchImpl ?? deps.fetchImpl ?? globalThis.fetch,
      env,
      homeDir,
      emitTelemetry: deps.emitTelemetry ?? true,
      now,
    });

    if (!evaluation.ok) {
      return {
        note_sha256_prefix: item.noteHash12,
        stage: 'shadow',
        ok: false,
        error_code: evaluation.errorCode ?? 'shadow_failed',
        gold_primary: item.goldPrimary,
        gold_secondary: item.goldSecondary,
        gold_resource_form: item.goldResourceForm,
        latency_ms: evaluation.latencyMs,
      };
    }

    const top1Hit = evaluation.primary_topic === item.goldPrimary;
    const top3Topics = (evaluation.top3_topics ?? []).map((entry) => entry.topic);
    const top3Hit = top1Hit || top3Topics.includes(item.goldPrimary);
    const formHit = evaluation.resource_form === item.goldResourceForm;

    return {
      note_sha256_prefix: item.noteHash12,
      stage: 'shadow',
      ok: true,
      error_code: null,
      gold_primary: item.goldPrimary,
      pred_primary: evaluation.primary_topic,
      pred_confidence: evaluation.primary_confidence,
      pred_margin: evaluation.primary_margin,
      top1_hit: top1Hit,
      top3_hit: top3Hit,
      gold_secondary: item.goldSecondary,
      pred_secondary_by_tau: evaluation.secondary_by_tau,
      gold_resource_form: item.goldResourceForm,
      pred_resource_form: evaluation.resource_form,
      form_hit: formHit,
      latency_ms: evaluation.latencyMs,
      input_tok: evaluation.usage?.inputTok ?? null,
      raw_cost_usd: evaluation.usage?.rawCostUsd ?? null,
    };
  });

  const metrics = computeBenchmarkMetrics(itemResults, taxonomy);
  const stamp = now().toISOString().replace(/[:.]/gu, '-');
  const outPath = options.out ?? path.join(effectiveStateRoot, 'shadow-jev', 'reports', `benchmark-live-${stamp}.json`);
  const fullReport = {
    ...baseReport,
    metrics,
    items: itemResults,
  };
  const reportPath = await writeReportOutsideVault(outPath, config.vault_path, fullReport);
  return { ...fullReport, reportPath };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log('Usage: node scripts/benchmark-jev-shadow.mjs [--sample <N=60>] [--seed <int=20261216>] [--concurrency <3>] [--max-chars <28000>] [--out <path>] [--dry-run | --live]');
    return 0;
  }
  const report = await runBenchmark(opts);
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

const isMain = () => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error?.message || String(error));
      process.exit(1);
    },
  );
}
