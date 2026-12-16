import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

import {
  DEFAULT_JEV_MODEL,
  DEFAULT_OPENGATEWAY_URL,
  resolveOpenGatewayKey,
} from '../jev-shadow.js';
import {
  buildL1Payload,
  DEFAULT_MAX_SUMMARY_CHARS,
  evaluateExternalPolicy,
  hasSensitiveText,
} from './policy.js';

export const JEV_PROMPT_VERSION = 'v2';

export const JEV_RELATIONS = Object.freeze([
  'implements',
  'alternative',
  'complements',
  'extends',
  'same_area_only',
  'unrelated',
]);

export const JEV_V2_PREDICATE = "Note B deserves a direct link from note A only if they share a specific mechanism, problem, or technique: B implements or replaces A's core approach, B solves A's stated limitation, or both tackle the same narrow technical problem (even in different products). Two items of the same category (two skill packs, two plugins for the same agent, two design workflows) are NOT enough unless one directly builds on or evaluates the other.";

export const DEFAULT_JEV_TIMEOUT_MS = 15_000;
export const DEFAULT_JEV_CONCURRENCY = 4;
export const JEV_FALLBACK_COST_PER_M_INPUT_USD = 0.0126;

const JEV_RELATION_SET = new Set(JEV_RELATIONS);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function resolveNoteBodyHash(note) {
  const existing = note?.body_hash ?? note?.bodyHash;
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  return sha256(`${String(note?.title ?? '')}\0${String(note?.summary ?? '')}`);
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

function resolveJevModel(config, explicitModel = null) {
  if (typeof explicitModel === 'string' && explicitModel.trim()) {
    return explicitModel.trim().replace(/^opengateway:/u, '').trim() || DEFAULT_JEV_MODEL;
  }
  const firstProvider = config?.synapse?.external_judge?.providers?.[0];
  if (typeof firstProvider === 'string' && firstProvider.trim()) {
    const stripped = firstProvider.trim().replace(/^opengateway:/u, '').trim();
    if (stripped) return stripped;
  }
  return DEFAULT_JEV_MODEL;
}

function resolveProviderName(config) {
  const firstProvider = config?.synapse?.external_judge?.providers?.[0];
  if (typeof firstProvider === 'string' && firstProvider.includes(':')) {
    const prefix = firstProvider.split(':')[0].trim();
    if (prefix) return prefix;
  }
  return 'opengateway';
}

function resolveNowIso(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  return (Number.isFinite(date.getTime()) ? date : new Date()).toISOString();
}

function parseUsage(payload, response) {
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : {};
  const rawInput = usage.prompt_tokens ?? usage.input_tokens ?? usage.total_tokens ?? null;
  const inputNum = rawInput != null && typeof rawInput !== 'boolean' && String(rawInput).trim() !== ''
    ? Number(rawInput)
    : null;
  const input_tokens = inputNum != null && Number.isFinite(inputNum) && inputNum >= 0
    ? Math.trunc(inputNum)
    : 0;

  const headerCost = response?.headers?.get?.('x-opengateway-cost');
  const parsedHeaderCost = headerCost != null && String(headerCost).trim() !== '' ? Number(headerCost) : null;
  const rawCostCandidate = usage.cost ?? usage.total_cost ?? parsedHeaderCost;
  const costNum = rawCostCandidate != null && typeof rawCostCandidate !== 'boolean' && String(rawCostCandidate).trim() !== ''
    ? Number(rawCostCandidate)
    : null;
  const cost_usd = costNum != null && Number.isFinite(costNum) && costNum >= 0
    ? costNum
    : (input_tokens / 1e6) * JEV_FALLBACK_COST_PER_M_INPUT_USD;

  return { input_tokens, cost_usd };
}

function parseDecisionPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.answers)) {
    return { valid: false, prob: null, relation: null };
  }
  const answersMap = {};
  for (const ans of payload.answers) {
    if (ans && typeof ans === 'object' && typeof ans.name === 'string' && ans.name) {
      answersMap[ans.name] = ans;
    }
  }
  const worth = answersMap.worth_linking;
  if (!worth || typeof worth !== 'object') {
    return { valid: false, prob: null, relation: null };
  }
  const rawProb = worth.probability;
  if (rawProb === undefined || rawProb === null || typeof rawProb === 'boolean' || String(rawProb).trim() === '') {
    return { valid: false, prob: null, relation: null };
  }
  const prob = Number(rawProb);
  if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
    return { valid: false, prob: null, relation: null };
  }
  const rawChoice = typeof answersMap.relation?.choice === 'string' ? answersMap.relation.choice.trim() : '';
  const relation = JEV_RELATION_SET.has(rawChoice) ? rawChoice : 'unrelated';
  return { valid: true, prob, relation };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isTransientFailure(errorCode, httpStatus) {
  return errorCode === 'jev_timeout'
    || errorCode === 'network_error'
    || httpStatus === 408
    || httpStatus === 429
    || (httpStatus != null && httpStatus >= 500 && httpStatus < 600);
}

export function buildJevPairInput(noteA, noteB, { maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS } = {}) {
  const a = buildL1Payload(noteA, maxSummaryChars);
  const b = buildL1Payload(noteB, maxSummaryChars);
  const input = `노트 A: ${a.title}\n${a.summary}\n\n노트 B: ${b.title}\n${b.summary}`;
  return {
    input,
    bytes: Buffer.byteLength(input, 'utf8'),
    fields: 'title,summary',
  };
}

export function computeJevCacheKey(noteA, noteB, promptVersion = JEV_PROMPT_VERSION) {
  const aHash = resolveNoteBodyHash(noteA);
  const bHash = resolveNoteBodyHash(noteB);
  return sha256(`${aHash}:${bHash}:${promptVersion}`);
}

export function computePairAuditHash(noteA, noteB) {
  return sha256(`${String(noteA?.path ?? '')}\0${String(noteB?.path ?? '')}`);
}

export async function judgePairWithJev({
  db = null,
  noteA,
  noteB,
  config = null,
  apiKey = null,
  baseUrl = null,
  model = null,
  timeoutMs = DEFAULT_JEV_TIMEOUT_MS,
  maxRetries = 1,
  retryDelayMs = 250,
  refresh = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir = homedir(),
  now = () => new Date(),
  _keyResolution = null,
  _onHttpAttempt = null,
} = {}) {
  // 1. Privacy policy boundary (L0 fail-closed, opt-out, deny_paths, L1 secrets).
  const policy = evaluateExternalPolicy(noteA, noteB, config);
  if (!policy.allowed) {
    return {
      ok: false,
      skipped: true,
      fallback: false,
      policy,
      prob: null,
      relation: null,
      cached: false,
      input_tokens: 0,
      cost_usd: 0,
      errorCode: policy.reason,
    };
  }

  // 2. Pair cache lookup by body_hash + prompt_version.
  const cacheKey = computeJevCacheKey(noteA, noteB, JEV_PROMPT_VERSION);
  const hasNoteIds = noteA?.id != null && noteB?.id != null;
  if (db && !refresh && hasNoteIds) {
    const cachedRow = db.prepare(`
      SELECT weight, reason
      FROM edge
      WHERE src_id = ? AND dst_id = ? AND kind = 'jev_judge'
    `).get(noteA.id, noteB.id);
    if (cachedRow && typeof cachedRow.reason === 'string') {
      try {
        const reasonObj = JSON.parse(cachedRow.reason);
        if (
          reasonObj
          && reasonObj.cache_key === cacheKey
          && typeof cachedRow.weight === 'number'
          && Number.isFinite(cachedRow.weight)
        ) {
          return {
            ok: true,
            skipped: false,
            fallback: false,
            policy,
            prob: cachedRow.weight,
            relation: JEV_RELATION_SET.has(reasonObj.relation) ? reasonObj.relation : 'unrelated',
            cached: true,
            input_tokens: 0,
            cost_usd: 0,
            errorCode: null,
          };
        }
      } catch {
        // Ignore corrupted cache metadata and re-evaluate.
      }
    }
  }

  const fallbackResult = (errorCode, input_tokens = 0, cost_usd = 0) => ({
    ok: false,
    skipped: false,
    fallback: true,
    policy,
    prob: null,
    relation: null,
    cached: false,
    input_tokens,
    cost_usd,
    errorCode,
  });

  // 3. Validate endpoint & resolve API key.
  const endpoint = resolveEndpointUrl(baseUrl ?? env?.OPENGATEWAY_BASE_URL, fetchImpl);
  if (!endpoint.ok) {
    return fallbackResult(endpoint.errorCode);
  }

  let keyResolution = _keyResolution;
  if (!keyResolution) {
    if (typeof apiKey === 'string' && apiKey.trim()) {
      keyResolution = { configured: true, apiKey: apiKey.trim(), errorCode: null };
    } else {
      try {
        keyResolution = await resolveOpenGatewayKey({ env, homeDir });
      } catch {
        return fallbackResult('key_resolution_failed');
      }
    }
  }
  if (!keyResolution?.configured || !keyResolution.apiKey) {
    return fallbackResult(keyResolution?.errorCode ?? 'unconfigured');
  }

  // 4. Build L1 payload and run defense-in-depth secret check before network egress.
  const extCfg = config?.synapse?.external_judge ?? {};
  const maxSummaryChars = policy.maxSummaryChars
    ?? (Number.isInteger(extCfg.max_summary_chars) && extCfg.max_summary_chars > 0
      ? extCfg.max_summary_chars
      : DEFAULT_MAX_SUMMARY_CHARS);
  const payload = buildJevPairInput(noteA, noteB, { maxSummaryChars });
  if (policy.tier === 'L1' && hasSensitiveText(payload.input)) {
    return {
      ok: false,
      skipped: true,
      fallback: false,
      policy: { allowed: false, tier: 'L1', reason: 'secret_detected' },
      prob: null,
      relation: null,
      cached: false,
      input_tokens: 0,
      cost_usd: 0,
      errorCode: 'secret_detected',
    };
  }

  const effectiveModel = resolveJevModel(config, model);
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.trunc(Number(timeoutMs))
    : DEFAULT_JEV_TIMEOUT_MS;
  const effectiveMaxRetries = Number.isFinite(Number(maxRetries)) && Number(maxRetries) >= 0
    ? Math.trunc(Number(maxRetries))
    : 1;
  const effectiveRetryDelayMs = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) >= 0
    ? Number(retryDelayMs)
    : 250;

  const requestBody = JSON.stringify({
    model: effectiveModel,
    input: payload.input,
    questions: [
      {
        type: 'predicate',
        name: 'worth_linking',
        instructions: JEV_V2_PREDICATE,
      },
      {
        type: 'choice',
        name: 'relation',
        instructions: 'Primary relation of note B to note A.',
        choices: JEV_RELATIONS.map((v) => ({ value: v, description: v.replaceAll('_', ' ') })),
      },
    ],
  });

  const pairHash = computePairAuditHash(noteA, noteB);
  const providerName = resolveProviderName(config);
  const insertAuditStmt = db
    ? db.prepare(`
        INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
    : null;

  let finalErrorCode = 'network_error';
  let finalTokens = 0;
  let finalCost = 0;

  for (let attempt = 0; attempt <= effectiveMaxRetries; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;
    let timer = null;
    let response = null;
    let rawText = '';
    let httpStatus = null;
    let errorCode = null;
    let parsedBody = null;

    // 5-6. Execute HTTP call outside any SQLite transaction.
    try {
      const timeoutError = Object.assign(new Error('jev_timeout'), { code: 'jev_timeout' });
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(timeoutError);
          reject(timeoutError);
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
          body: requestBody,
          redirect: 'error',
          signal: controller.signal,
        });
        const text = await resp.text();
        return { resp, text };
      })();
      requestPromise.catch(() => {});

      const settled = await Promise.race([requestPromise, timeoutPromise]);
      response = settled.resp;
      rawText = settled.text;
      httpStatus = typeof response?.status === 'number' ? response.status : null;
    } catch (error) {
      if (timedOut || error?.code === 'jev_timeout' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        errorCode = 'jev_timeout';
      } else {
        errorCode = 'network_error';
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    // 7. Record outbound attempt in external_audit (pair hash + metadata only, zero prose/paths).
    const attemptTs = resolveNowIso(now);
    _onHttpAttempt?.();
    if (insertAuditStmt) {
      insertAuditStmt.run(
        attemptTs,
        pairHash,
        providerName,
        policy.tier,
        payload.fields,
        payload.bytes,
      );
    }

    if (!errorCode && !response?.ok) {
      errorCode = httpStatus ? `http_${httpStatus}` : 'http_error';
    }

    if (!errorCode) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        errorCode = 'malformed_json';
      }
    }

    const usage = parsedBody ? parseUsage(parsedBody, response) : { input_tokens: 0, cost_usd: 0 };
    finalTokens = usage.input_tokens;
    finalCost = usage.cost_usd;

    // 8. Parse predicate probability & relation choice.
    if (!errorCode) {
      const parsedDecision = parseDecisionPayload(parsedBody);
      if (!parsedDecision.valid) {
        errorCode = 'malformed_schema';
      } else {
        // 9. Cache successful judgment in edge table.
        if (db && hasNoteIds) {
          db.prepare(`
            INSERT INTO edge(src_id, dst_id, kind, weight, reason, updated_at)
            VALUES (?, ?, 'jev_judge', ?, ?, ?)
            ON CONFLICT(src_id, dst_id, kind) DO UPDATE SET
              weight = excluded.weight,
              reason = excluded.reason,
              updated_at = excluded.updated_at
          `).run(
            noteA.id,
            noteB.id,
            parsedDecision.prob,
            JSON.stringify({
              cache_key: cacheKey,
              relation: parsedDecision.relation,
              prompt_version: JEV_PROMPT_VERSION,
              model: effectiveModel,
              tier: policy.tier,
            }),
            attemptTs,
          );
        }

        return {
          ok: true,
          skipped: false,
          fallback: false,
          policy,
          prob: parsedDecision.prob,
          relation: parsedDecision.relation,
          cached: false,
          input_tokens: usage.input_tokens,
          cost_usd: usage.cost_usd,
          errorCode: null,
        };
      }
    }

    finalErrorCode = errorCode;
    if (attempt < effectiveMaxRetries && isTransientFailure(errorCode, httpStatus)) {
      if (effectiveRetryDelayMs > 0) {
        await sleep(effectiveRetryDelayMs * (attempt + 1));
      }
      continue;
    }
    break;
  }

  // 10. Graceful fallback on unrecoverable API/schema failure.
  return fallbackResult(finalErrorCode, finalTokens, finalCost);
}

export async function judgePairsBatch({
  db = null,
  pairs = [],
  config = null,
  apiKey = null,
  baseUrl = null,
  model = null,
  concurrency = DEFAULT_JEV_CONCURRENCY,
  refresh = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir = homedir(),
  timeoutMs = DEFAULT_JEV_TIMEOUT_MS,
  maxRetries = 1,
  retryDelayMs = 250,
  now = () => new Date(),
} = {}) {
  const workItems = [];
  const seenKeys = new Set();

  for (let idx = 0; idx < (pairs?.length ?? 0); idx += 1) {
    const item = pairs[idx];
    const noteA = Array.isArray(item) ? item[0] : item?.noteA;
    const noteB = Array.isArray(item) ? item[1] : item?.noteB;
    if (!noteA || !noteB) continue;
    const key = noteA.id != null && noteB.id != null
      ? `${noteA.id}:${noteB.id}`
      : `${String(noteA.path ?? idx)}:${String(noteB.path ?? idx)}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    workItems.push({ key, noteA, noteB });
  }

  const effectiveModel = resolveJevModel(config, model);
  let preResolvedKey = null;
  if (workItems.length > 0) {
    if (typeof apiKey === 'string' && apiKey.trim()) {
      preResolvedKey = { configured: true, apiKey: apiKey.trim(), errorCode: null };
    } else {
      try {
        preResolvedKey = await resolveOpenGatewayKey({ env, homeDir });
      } catch {
        preResolvedKey = { configured: false, apiKey: null, errorCode: 'key_resolution_failed' };
      }
    }
  }

  const rawConcurrency = Number(concurrency);
  const effectiveConcurrency = Number.isFinite(rawConcurrency)
    ? Math.max(1, Math.min(Math.trunc(rawConcurrency), 8))
    : DEFAULT_JEV_CONCURRENCY;

  const results = new Map();
  let apiCalls = 0;
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < workItems.length) {
      const current = workItems[nextIndex];
      nextIndex += 1;
      const res = await judgePairWithJev({
        db,
        noteA: current.noteA,
        noteB: current.noteB,
        config,
        apiKey,
        baseUrl,
        model: effectiveModel,
        timeoutMs,
        maxRetries,
        retryDelayMs,
        refresh,
        fetchImpl,
        env,
        homeDir,
        now,
        _keyResolution: preResolvedKey,
        _onHttpAttempt: () => { apiCalls += 1; },
      });
      results.set(current.key, res);
    }
  };

  if (workItems.length > 0) {
    const workerCount = Math.min(effectiveConcurrency, workItems.length);
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const errorCodes = new Set();
  const stats = {
    total: workItems.length,
    evaluated: 0,
    cached: 0,
    api_calls: apiCalls,
    fallbacks: 0,
    input_tokens: 0,
    cost_usd: 0,
    l1_allowed: 0,
    l1_blocked_disabled: 0,
    l1_blocked_opt_out: 0,
    l1_blocked_deny_path: 0,
    l1_blocked_secret: 0,
    errors_count: 0,
    error_codes: [],
  };

  for (const item of workItems) {
    const res = results.get(item.key);
    if (!res) continue;

    if (res.ok) stats.evaluated += 1;
    if (res.cached) stats.cached += 1;
    if (res.fallback) {
      stats.fallbacks += 1;
      stats.errors_count += 1;
      if (res.errorCode) errorCodes.add(res.errorCode);
    }

    stats.input_tokens += res.input_tokens ?? 0;
    stats.cost_usd += res.cost_usd ?? 0;

    if (res.policy?.tier === 'L1') {
      if (res.policy.allowed) stats.l1_allowed += 1;
      else if (res.policy.reason === 'note_opt_out') stats.l1_blocked_opt_out += 1;
      else if (res.policy.reason === 'deny_path') stats.l1_blocked_deny_path += 1;
      else if (res.policy.reason === 'secret_detected') stats.l1_blocked_secret += 1;
    } else if (res.policy?.reason === 'local_only_disabled') {
      stats.l1_blocked_disabled += 1;
    }
  }

  stats.cost_usd = Number(stats.cost_usd.toFixed(12));
  stats.error_codes = [...errorCodes];

  return { results, stats };
}
