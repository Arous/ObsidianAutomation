import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { isVerifiedPublicEvidence } from './public-input.js';
import { loadTaxonomy } from './taxonomy.js';

export const DEFAULT_OPENGATEWAY_URL = 'https://apis.opengateway.ai/v1';
export const DEFAULT_JEV_MODEL = 'sionic-ai/jev-omni';
export const DEFAULT_SHADOW_TIMEOUT_MS = 5000;
export const DEFAULT_SHADOW_MAX_CHARS = 28_000;
export const TAU_SEC_THRESHOLDS = Object.freeze([0.10, 0.15, 0.20]);
export const RESOURCE_FORM_NULL_SENTINEL = '__null__';

const KST_FORMATTER = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const RESOURCE_FORM_DESCRIPTIONS = Object.freeze({
  도구: '실행 가능한 CLI, 앱, 서비스, 플러그인, 에이전트 하네스 등 직접 사용하는 도구',
  라이브러리: '코드에 임포트하거나 통합하는 SDK, 프레임워크, 패키지, API 라이브러리',
  스킬: '에이전트·AI용 스킬, 프롬프트 패키지, 절차 지침 모음',
  방법론: '개발·설계·운영의 절차, 패턴, 아키텍처 가이드, 규율 및 방법론',
  글: '단일 아티클, 블로그 포스트, 논문, 릴리스 노트, 에세이, 발표·영상 해설',
  모음: '여러 도구나 링크를 큐레이션한 awesome 리스트, 디렉터리, 카탈로그',
  [RESOURCE_FORM_NULL_SENTINEL]: '위 6가지 형태 중 어디에도 명확히 해당하지 않거나 복합적이어서 null이 적절한 경우',
});

const fail = (code, message = code) => Object.assign(new Error(message), { code });

export function kstDateString(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  return KST_FORMATTER.format(Number.isFinite(value.getTime()) ? value : new Date());
}

export function resolveUsageLedgerDir({ env = process.env, homeDir = homedir() } = {}) {
  const override = typeof env?.ORCA_USAGE_LEDGER_DIR === 'string' ? env.ORCA_USAGE_LEDGER_DIR.trim() : '';
  return override || path.join(homeDir, '.orca', 'state', 'usage-ledger');
}

export function parseSecretContent(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  if (!lines.length) return null;

  const stripQuotes = (value) => value.trim().replace(/^(['"])(.*)\1$/u, '$2').trim();
  for (const line of lines) {
    const preferred = /^OPENGATEWAY_API_KEY\s*=\s*(.+)$/u.exec(line);
    if (preferred) {
      const value = stripQuotes(preferred[1]);
      if (value) return value;
    }
  }
  const first = lines[0];
  const eqMatch = /^[A-Za-z0-9_.-]+\s*=\s*(.+)$/u.exec(first);
  if (eqMatch) return stripQuotes(eqMatch[1]) || null;
  const colonMatch = /^[A-Za-z0-9_.-]+\s*:\s*(\S.*)$/u.exec(first);
  if (colonMatch) return stripQuotes(colonMatch[1]) || null;
  return stripQuotes(first) || null;
}

async function lstatIfExists(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function expandHome(filePath, homeDir) {
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/')) return path.join(homeDir, filePath.slice(2));
  return filePath;
}

async function readSecretFileNoFollow(filePath) {
  let handle = null;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing', value: null };
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') return { status: 'symlink_refused', value: null };
    return { status: 'unreadable', value: null };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { status: 'not_regular_file', value: null };
    if (info.size > 65_536) return { status: 'file_too_large', value: null };
    const raw = await handle.readFile('utf8');
    const token = parseSecretContent(raw);
    return token ? { status: 'ok', value: token } : { status: 'empty', value: null };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function resolveOpenGatewayKey({ env = process.env, homeDir = homedir() } = {}) {
  const direct = typeof env?.OPENGATEWAY_API_KEY === 'string' ? env.OPENGATEWAY_API_KEY.trim() : '';
  if (direct) {
    return { configured: true, apiKey: direct, source: 'env:OPENGATEWAY_API_KEY', errorCode: null };
  }

  for (const envVar of ['OPENGATEWAY_API_KEY_FILE', 'OPENGATEWAY_KEY_FILE']) {
    const candidate = typeof env?.[envVar] === 'string' ? env[envVar].trim() : '';
    if (!candidate) continue;
    const resolved = expandHome(candidate, homeDir);
    const result = await readSecretFileNoFollow(resolved);
    if (result.status === 'ok') {
      return { configured: true, apiKey: result.value, source: `env:${envVar}`, errorCode: null };
    }
    if (result.status === 'symlink_refused' || result.status === 'not_regular_file') {
      return { configured: false, apiKey: null, source: null, errorCode: result.status };
    }
  }

  const credDir = path.join(homeDir, '.credentials');
  try {
    const dirInfo = await lstatIfExists(credDir);
    if (dirInfo && (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())) {
      return { configured: false, apiKey: null, source: null, errorCode: 'symlink_refused' };
    }
  } catch {
    return { configured: false, apiKey: null, source: null, errorCode: 'unreadable' };
  }

  const defaultPath = path.join(credDir, 'opengateway.ai.agent');
  const fallback = await readSecretFileNoFollow(defaultPath);
  if (fallback.status === 'ok') {
    return { configured: true, apiKey: fallback.value, source: 'credentials_file', errorCode: null };
  }
  if (fallback.status === 'symlink_refused' || fallback.status === 'not_regular_file') {
    return { configured: false, apiKey: null, source: null, errorCode: fallback.status };
  }
  return { configured: false, apiKey: null, source: null, errorCode: 'unconfigured' };
}

function resolveEndpointUrl(baseUrl, fetchImpl) {
  const candidate = (typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_OPENGATEWAY_URL).replace(/\/+$/u, '');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, url: null, errorCode: 'unsafe_endpoint' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, url: null, errorCode: 'unsafe_endpoint' };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:' && host === 'apis.opengateway.ai' && !parsed.port) {
    return { ok: true, url: candidate, errorCode: null };
  }
  const isCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch;
  if (isCustomFetch && ['http:', 'https:'].includes(parsed.protocol) && ['127.0.0.1', 'localhost', 'apis.opengateway.ai'].includes(host)) {
    return { ok: true, url: candidate, errorCode: null };
  }
  return { ok: false, url: null, errorCode: 'unsafe_endpoint' };
}

export function buildSubjectDecisionQuestions(taxonomy) {
  if (!taxonomy?.subjects?.length || !taxonomy?.resourceForms?.size) {
    throw fail('invalid_taxonomy', 'compiled taxonomy required');
  }
  const primaryQuestion = {
    type: 'choice',
    name: 'primary_topic',
    instructions: 'Select the single best subject-v2 primary_topic based strictly on each subject definition, inclusion scope, exclusion scope, and boundary.',
    choices: taxonomy.subjects.map((subject) => {
      const parts = [
        `정의: ${subject.definition}`,
        `포함: ${subject.include}`,
        `제외: ${subject.exclude}`,
      ];
      if (subject.boundary) parts.push(`경계: ${subject.boundary}`);
      return {
        value: subject.name,
        description: parts.join(' | '),
      };
    }),
  };

  const formValues = [...taxonomy.resourceForms, RESOURCE_FORM_NULL_SENTINEL];
  const resourceFormQuestion = {
    type: 'choice',
    name: 'resource_form',
    instructions: 'Select the matching resource_form for this public source, or __null__ if none of the 6 forms clearly fits.',
    choices: formValues.map((value) => ({
      value,
      description: RESOURCE_FORM_DESCRIPTIONS[value] ?? value,
    })),
  };

  return [primaryQuestion, resourceFormQuestion];
}

export function extractChoiceAnswer(answersMap, name, validValues) {
  const ans = answersMap?.[name];
  if (!ans || typeof ans !== 'object' || Array.isArray(ans)) {
    return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
  }
  const orderedValid = [...validValues];
  const validSet = new Set(orderedValid);
  const orderIndex = new Map(orderedValid.map((value, idx) => [value, idx]));
  const choice = typeof ans.choice === 'string' ? ans.choice.trim() : '';
  if (!choice || !validSet.has(choice)) {
    return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
  }

  const probabilities = {};
  if (Array.isArray(ans.probabilities)) {
    for (const item of ans.probabilities) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
      }
      const value = typeof item.value === 'string' ? item.value.trim() : '';
      const prob = Number(item.probability);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
        return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
      }
      if (validSet.has(value)) probabilities[value] = prob;
    }
  } else if (ans.probabilities && typeof ans.probabilities === 'object') {
    for (const [key, rawProb] of Object.entries(ans.probabilities)) {
      const prob = Number(rawProb);
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
        return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
      }
      const trimmed = key.trim();
      if (validSet.has(trimmed)) probabilities[trimmed] = prob;
    }
  } else if (ans.probabilities != null) {
    return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
  }

  let confidence;
  if (ans.confidence !== undefined && ans.confidence !== null) {
    confidence = Number(ans.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
    }
  } else if (Object.hasOwn(probabilities, choice)) {
    confidence = probabilities[choice];
  } else {
    return { valid: false, choice: null, confidence: null, probabilities: {}, margin: null, top3: [] };
  }

  if (!Object.hasOwn(probabilities, choice)) {
    probabilities[choice] = confidence;
  }

  const sorted = Object.entries(probabilities).sort((a, b) => (
    b[1] !== a[1]
      ? b[1] - a[1]
      : (orderIndex.get(a[0]) ?? Number.MAX_SAFE_INTEGER) - (orderIndex.get(b[0]) ?? Number.MAX_SAFE_INTEGER)
  ));
  const top1 = sorted[0]?.[1] ?? confidence;
  const top2 = sorted[1]?.[1] ?? 0;
  const margin = Number(Math.max(0, top1 - top2).toFixed(6));

  return {
    valid: true,
    choice,
    confidence,
    probabilities,
    margin,
    top3: sorted.slice(0, 3).map(([topic, probability]) => ({ topic, probability })),
  };
}

export function deriveSecondaryTopics(probabilities, primaryTopic, {
  thresholds = TAU_SEC_THRESHOLDS,
  maxSecondary = 2,
  subjectOrder = null,
} = {}) {
  const orderMap = subjectOrder instanceof Map
    ? subjectOrder
    : Array.isArray(subjectOrder)
      ? new Map(subjectOrder.map((name, idx) => [name, idx]))
      : null;

  const candidates = Object.entries(probabilities ?? {})
    .filter(([topic, prob]) => topic !== primaryTopic && typeof prob === 'number' && Number.isFinite(prob))
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      if (orderMap) {
        return (orderMap.get(a[0]) ?? Number.MAX_SAFE_INTEGER) - (orderMap.get(b[0]) ?? Number.MAX_SAFE_INTEGER);
      }
      return a[0].localeCompare(b[0], 'ko');
    });

  const out = {};
  for (const tau of thresholds) {
    const key = Number(tau).toFixed(2);
    out[key] = candidates
      .filter(([, prob]) => prob >= tau)
      .slice(0, maxSecondary)
      .map(([topic]) => topic);
  }
  return out;
}

function parseUsage(payload, response) {
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : {};
  const rawInput = usage.prompt_tokens ?? usage.input_tokens ?? usage.total_tokens ?? null;
  const inputTok = typeof rawInput === 'number' && Number.isFinite(rawInput) && rawInput >= 0
    ? Math.trunc(rawInput)
    : null;
  const headerCost = response?.headers?.get?.('x-opengateway-cost');
  const parsedHeaderCost = headerCost != null && String(headerCost).trim() !== '' ? Number(headerCost) : null;
  const rawCostCandidate = usage.cost ?? usage.total_cost ?? parsedHeaderCost;
  const rawCostUsd = typeof rawCostCandidate === 'number' && Number.isFinite(rawCostCandidate) && rawCostCandidate >= 0
    ? rawCostCandidate
    : null;
  return { inputTok, outputTok: 0, rawCostUsd };
}

async function ensureSafeSubdir(baseDir, subDirName, { boundaryRoot = null } = {}) {
  const resolvedBase = path.resolve(baseDir);
  if (boundaryRoot) {
    const resolvedBoundary = path.resolve(boundaryRoot);
    const rel = path.relative(resolvedBoundary, resolvedBase);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const bStat = await lstatIfExists(resolvedBoundary);
      if (bStat && (bStat.isSymbolicLink() || !bStat.isDirectory())) throw fail('symlink_refused');
      let cursor = resolvedBoundary;
      for (const segment of rel.split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, segment);
        const info = await lstatIfExists(cursor);
        if (info) {
          if (info.isSymbolicLink() || !info.isDirectory()) throw fail('symlink_refused');
        } else {
          await mkdir(cursor, { mode: 0o700 });
          await chmod(cursor, 0o700);
        }
      }
    }
  }

  const baseStat = await lstatIfExists(resolvedBase);
  if (baseStat) {
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw fail('symlink_refused');
  } else {
    await mkdir(resolvedBase, { recursive: true, mode: 0o700 });
    const createdStat = await lstat(resolvedBase);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) throw fail('symlink_refused');
    await chmod(resolvedBase, 0o700);
  }

  const subDir = path.join(resolvedBase, subDirName);
  const subStat = await lstatIfExists(subDir);
  if (subStat) {
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) throw fail('symlink_refused');
  } else {
    await mkdir(subDir, { mode: 0o700 });
  }
  await chmod(subDir, 0o700);

  let dirHandle = null;
  try {
    dirHandle = await open(subDir, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
    const verified = await dirHandle.stat();
    if (!verified.isDirectory()) throw fail('unsafe_path');
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') throw fail('symlink_refused');
    throw error;
  } finally {
    await dirHandle?.close().catch(() => {});
  }
  return subDir;
}

export async function appendJsonlNoFollow(baseDir, subDirName, fileName, record, { boundaryRoot = null } = {}) {
  const subDir = await ensureSafeSubdir(baseDir, subDirName, { boundaryRoot });
  const filePath = path.join(subDir, fileName);
  let handle = null;
  try {
    handle = await open(
      filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const info = await handle.stat();
    if (!info.isFile()) throw fail('unsafe_path');
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
  } catch (error) {
    if (error?.code === 'ELOOP') throw fail('symlink_refused');
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
  return filePath;
}

export async function evaluateSubjectShadow({
  publicEvidence,
  taxonomy: suppliedTaxonomy,
  model = DEFAULT_JEV_MODEL,
  timeoutMs = DEFAULT_SHADOW_TIMEOUT_MS,
  maxChars = DEFAULT_SHADOW_MAX_CHARS,
  baseUrl,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir = homedir(),
  emitTelemetry = true,
  now = () => new Date(),
} = {}) {
  // Hard privacy boundary: raw vault note text/objects never pass this check.
  if (!publicEvidence || typeof publicEvidence !== 'object' || !isVerifiedPublicEvidence(publicEvidence) || typeof publicEvidence.text !== 'string') {
    throw fail('public_source_unverifiable');
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_SHADOW_TIMEOUT_MS;
  const effectiveMaxChars = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : DEFAULT_SHADOW_MAX_CHARS;
  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_JEV_MODEL;
  const truncatedInput = publicEvidence.text.length > effectiveMaxChars;
  const inputText = publicEvidence.text.slice(0, effectiveMaxChars);

  const emptyResult = ({
    errorCode,
    httpStatus = null,
    resolvedModel = null,
    latencyMs = 0,
    usage = { inputTok: null, outputTok: 0, rawCostUsd: null },
    telemetryWritten = false,
    telemetryError = null,
  }) => ({
    ok: false,
    errorCode,
    httpStatus,
    model: effectiveModel,
    resolvedModel,
    latencyMs,
    truncatedInput,
    inputChars: inputText.length,
    primary_topic: null,
    primary_confidence: null,
    primary_margin: null,
    top3_topics: [],
    primary_probabilities: {},
    secondary_by_tau: null,
    resource_form: null,
    resource_form_confidence: null,
    usage,
    telemetryWritten,
    ...(telemetryError ? { telemetryError } : {}),
  });

  let taxonomy;
  try {
    taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  } catch {
    return emptyResult({ errorCode: 'invalid_taxonomy' });
  }

  const endpoint = resolveEndpointUrl(baseUrl ?? env?.OPENGATEWAY_BASE_URL, fetchImpl);
  if (!endpoint.ok) {
    return emptyResult({ errorCode: endpoint.errorCode });
  }

  let keyResolution;
  try {
    keyResolution = await resolveOpenGatewayKey({ env, homeDir });
  } catch {
    return emptyResult({ errorCode: 'key_resolution_failed' });
  }
  if (!keyResolution.configured) {
    return emptyResult({ errorCode: keyResolution.errorCode ?? 'unconfigured' });
  }

  let questions;
  try {
    questions = buildSubjectDecisionQuestions(taxonomy);
  } catch {
    return emptyResult({ errorCode: 'invalid_taxonomy' });
  }

  const t0 = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  let response = null;
  let rawText = '';
  let httpStatus = null;
  let errorCode = null;
  let payload = null;

  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(fail('shadow_timeout'));
        reject(fail('shadow_timeout'));
      }, effectiveTimeoutMs);
      timer.unref?.();
    });

    const requestPromise = (async () => {
      const resp = await fetchImpl(`${endpoint.url}/decisions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${keyResolution.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          model: effectiveModel,
          input: inputText,
          questions,
        }),
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await resp.text();
      return { resp, text };
    })();

    const settled = await Promise.race([requestPromise, timeoutPromise]);
    response = settled.resp;
    rawText = settled.text;
    httpStatus = typeof response?.status === 'number' ? response.status : null;
  } catch (error) {
    if (timedOut || error?.code === 'shadow_timeout' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      errorCode = 'shadow_timeout';
    } else {
      errorCode = 'network_error';
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  const latencyMs = Math.round((performance.now() - t0) * 100) / 100;

  if (!errorCode && !response?.ok) {
    errorCode = httpStatus ? `http_${httpStatus}` : 'http_error';
  }

  if (!errorCode) {
    try {
      payload = JSON.parse(rawText);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.answers)) {
        errorCode = 'malformed_schema';
      }
    } catch {
      errorCode = 'malformed_json';
    }
  }

  const resolvedModel = typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : null;
  const usage = payload ? parseUsage(payload, response) : { inputTok: null, outputTok: 0, rawCostUsd: null };

  let primaryParsed = null;
  let formParsed = null;
  if (!errorCode) {
    const answersMap = {};
    for (const ans of payload.answers) {
      if (ans && typeof ans === 'object' && typeof ans.name === 'string' && ans.name) {
        answersMap[ans.name] = ans;
      }
    }
    primaryParsed = extractChoiceAnswer(answersMap, 'primary_topic', taxonomy.subjectNames);
    formParsed = extractChoiceAnswer(answersMap, 'resource_form', [...taxonomy.resourceForms, RESOURCE_FORM_NULL_SENTINEL]);
    if (!primaryParsed.valid || !formParsed.valid) {
      errorCode = 'malformed_schema';
    }
  }

  const ok = errorCode === null;
  let telemetryWritten = false;
  let telemetryError = null;
  if (emitTelemetry) {
    const currentDate = now();
    const tsMs = currentDate.getTime();
    const telemetryRecord = {
      schemaVersion: 1,
      eventId: randomUUID(),
      tsMs,
      provider: 'opengateway',
      billingType: 'payg',
      model: effectiveModel,
      resolvedModel,
      botId: 'obsidian-bot',
      workloadCat: 'automation_digest',
      caller: 'obsidian-automation-jev-shadow',
      mode: 'shadow',
      httpStatus,
      ok,
      latencyMs,
      inputTok: usage.inputTok,
      outputTok: 0,
      rawCostUsd: usage.rawCostUsd,
      questionCount: 2,
      questionTypes: ['choice', 'choice'],
    };
    try {
      const ledgerBase = resolveUsageLedgerDir({ env, homeDir });
      const boundaryRoot = typeof env?.ORCA_USAGE_LEDGER_DIR === 'string' && env.ORCA_USAGE_LEDGER_DIR.trim()
        ? null
        : homeDir;
      await appendJsonlNoFollow(ledgerBase, 'jev-decisions', `${kstDateString(currentDate)}.jsonl`, telemetryRecord, { boundaryRoot });
      telemetryWritten = true;
    } catch (error) {
      telemetryError = typeof error?.code === 'string' ? error.code : 'telemetry_write_failed';
    }
  }

  if (!ok) {
    return emptyResult({
      errorCode,
      httpStatus,
      resolvedModel,
      latencyMs,
      usage,
      telemetryWritten,
      telemetryError,
    });
  }

  const subjectOrder = taxonomy.subjects.map((subject) => subject.name);
  const secondaryByTau = deriveSecondaryTopics(primaryParsed.probabilities, primaryParsed.choice, { subjectOrder });
  const mappedResourceForm = formParsed.choice === RESOURCE_FORM_NULL_SENTINEL ? null : formParsed.choice;

  return {
    ok: true,
    errorCode: null,
    httpStatus,
    model: effectiveModel,
    resolvedModel,
    latencyMs,
    truncatedInput,
    inputChars: inputText.length,
    primary_topic: primaryParsed.choice,
    primary_confidence: primaryParsed.confidence,
    primary_margin: primaryParsed.margin,
    top3_topics: primaryParsed.top3,
    primary_probabilities: primaryParsed.probabilities,
    secondary_by_tau: secondaryByTau,
    resource_form: mappedResourceForm,
    resource_form_confidence: formParsed.confidence,
    usage,
    telemetryWritten,
    ...(telemetryError ? { telemetryError } : {}),
  };
}

export async function runSubjectShadow({
  config,
  stateRoot,
  publicEvidence,
  taxonomy,
  baselineClassification = null,
  noteSha256 = null,
  baseUrl,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir = homedir(),
  emitTelemetry = true,
  now = () => new Date(),
} = {}) {
  try {
    if (!publicEvidence || typeof publicEvidence !== 'object' || !isVerifiedPublicEvidence(publicEvidence)) {
      return { ok: false, errorCode: 'public_source_unverifiable', telemetryWritten: false, comparisonLogWritten: false };
    }

    const shadowConfig = config?.shadow_jev ?? {};
    const evaluation = await evaluateSubjectShadow({
      publicEvidence,
      taxonomy,
      model: shadowConfig.model ?? DEFAULT_JEV_MODEL,
      timeoutMs: shadowConfig.timeout_ms ?? DEFAULT_SHADOW_TIMEOUT_MS,
      maxChars: shadowConfig.max_chars ?? DEFAULT_SHADOW_MAX_CHARS,
      baseUrl,
      fetchImpl,
      env,
      homeDir,
      emitTelemetry,
      now,
    });

    let comparisonLogWritten = false;
    let comparisonLogError = null;
    if (stateRoot) {
      try {
        const currentDate = now();
        const shaPrefix = typeof noteSha256 === 'string' && /^[a-f0-9]{12,64}$/iu.test(noteSha256)
          ? noteSha256.slice(0, 12).toLowerCase()
          : null;
        const baselinePrimary = baselineClassification?.primary_topic ?? null;
        const baselineForm = baselineClassification ? (baselineClassification.resource_form ?? null) : undefined;
        const record = {
          tsMs: currentDate.getTime(),
          timestamp: currentDate.toISOString(),
          taxonomy_version: taxonomy?.taxonomy_revision ?? baselineClassification?.taxonomy_version ?? 'subject-v2',
          note_sha256_prefix: shaPrefix,
          provenance_kind: typeof publicEvidence.provenance?.kind === 'string' ? publicEvidence.provenance.kind : null,
          baseline: baselineClassification
            ? {
              primary_topic: baselinePrimary,
              secondary_topics: Array.isArray(baselineClassification.secondary_topics) ? baselineClassification.secondary_topics : [],
              resource_form: baselineForm,
            }
            : null,
          shadow: {
            ok: evaluation.ok,
            errorCode: evaluation.errorCode,
            model: evaluation.model,
            resolvedModel: evaluation.resolvedModel,
            latencyMs: evaluation.latencyMs,
            truncatedInput: evaluation.truncatedInput,
            inputChars: evaluation.inputChars,
            primary_topic: evaluation.primary_topic,
            primary_confidence: evaluation.primary_confidence,
            primary_margin: evaluation.primary_margin,
            top3_topics: evaluation.top3_topics,
            secondary_by_tau: evaluation.secondary_by_tau,
            resource_form: evaluation.resource_form,
            resource_form_confidence: evaluation.resource_form_confidence,
          },
          agree_primary: evaluation.ok && baselinePrimary ? evaluation.primary_topic === baselinePrimary : null,
          agree_top3: evaluation.ok && baselinePrimary ? evaluation.top3_topics.some((item) => item.topic === baselinePrimary) : null,
          agree_resource_form: evaluation.ok && baselineClassification ? evaluation.resource_form === baselineForm : null,
        };
        await appendJsonlNoFollow(stateRoot, 'shadow-jev', `${kstDateString(currentDate)}.jsonl`, record);
        comparisonLogWritten = true;
      } catch (error) {
        comparisonLogError = typeof error?.code === 'string' ? error.code : 'comparison_log_failed';
      }
    }

    return {
      ...evaluation,
      comparisonLogWritten,
      ...(comparisonLogError ? { comparisonLogError } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: typeof error?.code === 'string' ? error.code : 'shadow_unexpected_error',
      telemetryWritten: false,
      comparisonLogWritten: false,
    };
  }
}
