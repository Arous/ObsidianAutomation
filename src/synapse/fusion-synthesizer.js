import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { DEFAULT_DENY_PATHS, hasSensitiveText, isDenyPath } from './policy.js';

export const DEFAULT_AGY_MODEL = 'gemini-4-neon-high';
export const DEFAULT_AGY_EFFORT = 'high';
export const DEFAULT_AGY_TIMEOUT_SEC = 180;
const MAX_AGY_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_EXCERPT_CHARS = 420;
const MAX_SUMMARY_CHARS = 420;

export const FUSION_NOTE_JSON_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['title', 'thesis', 'role_matrix', 'fusion_steps', 'tradeoffs', 'mve', 'citations'],
  properties: {
    title: { type: 'string', minLength: 4, maxLength: 160 },
    thesis: { type: 'string', minLength: 10, maxLength: 1200 },
    role_matrix: {
      type: 'array',
      minItems: 2,
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'role', 'contribution'],
        properties: {
          path: { type: 'string', minLength: 1 },
          role: { type: 'string', minLength: 1, maxLength: 80 },
          contribution: { type: 'string', minLength: 1, maxLength: 320 },
        },
      },
    },
    fusion_steps: {
      type: 'array',
      minItems: 3,
      maxItems: 6,
      items: { type: 'string', minLength: 4, maxLength: 360 },
    },
    tradeoffs: { type: 'string', minLength: 8, maxLength: 1200 },
    mve: { type: 'string', minLength: 8, maxLength: 800 },
    citations: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'section'],
        properties: {
          path: { type: 'string', minLength: 1 },
          section: { type: 'string', minLength: 1, maxLength: 120 },
          quote: { type: 'string', maxLength: 240 },
        },
      },
    },
  },
});

function truncateText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizePathKey(value) {
  return String(value ?? '').normalize('NFC').replaceAll('\\', '/').replace(/^\/+/u, '').trim();
}

function isQuotaOrTimeoutError(text, code = null) {
  if (code === 'ETIMEDOUT' || code === 'timeout') return 'timeout';
  if (code === 'ENOENT') return 'agy_unavailable';
  const hay = String(text ?? '');
  if (/429|RESOURCE_EXHAUSTED|quota|rate[\s_-]?limit/iu.test(hay)) return 'quota_exhausted';
  if (/timed?\s*out|timeout/iu.test(hay)) return 'timeout';
  return null;
}

function collectDenyPaths(config) {
  const custom = config?.synapse?.external_judge?.deny_paths;
  if (Array.isArray(custom) && custom.length > 0) return custom;
  return DEFAULT_DENY_PATHS;
}

function isClusterPrivacyBlocked(cluster, evidence, config) {
  if (Boolean(cluster?.local_only)) return { blocked: true, reason: 'local_only_cluster' };
  const members = cluster?.members ?? [];
  const denyPaths = collectDenyPaths(config);
  for (const m of members) {
    if (Boolean(m?.local_only)) return { blocked: true, reason: 'local_only_member' };
    if (isDenyPath(m?.path, denyPaths)) return { blocked: true, reason: 'deny_path' };
    const ext = typeof m?.synapse_external === 'string' ? m.synapse_external.trim().toLowerCase() : null;
    if (ext === 'never') return { blocked: true, reason: 'note_opt_out' };
  }
  const promptText = buildGroundedPromptText(cluster, evidence);
  if (hasSensitiveText(promptText)) {
    return { blocked: true, reason: 'secret_detected' };
  }
  return { blocked: false, reason: 'public_cluster' };
}

function buildGroundedPromptText(cluster, evidence) {
  const members = cluster?.members ?? [];
  const memberById = new Map(members.map((m) => [m.id, m]));
  const items = members.map((m, idx) => {
    const ev = evidence?.members?.find((e) => e.note_id === m.id) ?? null;
    const summary = truncateText(m.summary || m.title, MAX_SUMMARY_CHARS);
    const excerpt = truncateText(ev?.excerpt || '', MAX_PROMPT_EXCERPT_CHARS);
    const section = ev?.section || '_lead';
    const role = ev?.role || 'general';
    return [
      `[${idx + 1}] path: ${m.path}`,
      `title: ${truncateText(m.title, 180)}`,
      `kind: ${m.kind || 'note'} | topic: ${m.primary_topic || '미분류'} | chunk_role: ${role} | section: ${section}`,
      `summary: ${summary}`,
      excerpt ? `excerpt: ${excerpt}` : '',
    ].filter(Boolean).join('\n');
  });

  const sharedTerms = (evidence?.shared_terms ?? []).slice(0, 12);
  const sharedEntities = (evidence?.shared_entities ?? []).slice(0, 10);
  const header = [
    '당신은 Obsidian 지식 볼트의 N-Way 교차주제 융합 설계자입니다.',
    '아래 제공된 공개 노트 발췌만 근거로, 이 노트들을 실제로 결합해 새로운 워크플로/시스템/검증 절차를 만드는 구체적 융합 청사진 JSON을 생성하세요.',
    '반드시 제공된 JSON 스키마만 출력하고, 목록에 없는 경로·사실을 지어내지 마세요.',
    `클러스터 정보: member_count=${members.length}, mean_cos=${Number(cluster?.mean_cos ?? 0).toFixed(4)}, topics=${(cluster?.topics ?? []).join(', ')}`,
    sharedTerms.length ? `공통 용어: ${sharedTerms.join(', ')}` : '',
    sharedEntities.length ? `공통 엔티티: ${sharedEntities.join(', ')}` : '',
    '',
    '참여 노트 근거:',
    ...items.map((block) => `${block}\n`),
  ].filter((line) => line !== '').join('\n');

  // Ensure helper variable reference stays grounded if needed by callers
  void memberById;
  return header;
}

function validateSynthesisPayload(raw, cluster) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const thesis = typeof raw.thesis === 'string' ? raw.thesis.trim() : '';
  const tradeoffs = typeof raw.tradeoffs === 'string' ? raw.tradeoffs.trim() : '';
  const mve = typeof raw.mve === 'string' ? raw.mve.trim() : '';
  if (!title || title.length > 160) return null;
  if (!thesis || thesis.length > 1200) return null;
  if (!tradeoffs || tradeoffs.length > 1200) return null;
  if (!mve || mve.length > 800) return null;

  if (!Array.isArray(raw.fusion_steps) || raw.fusion_steps.length < 3 || raw.fusion_steps.length > 6) {
    return null;
  }
  const fusionSteps = raw.fusion_steps.map((s) => (typeof s === 'string' ? s.trim() : ''));
  if (fusionSteps.some((s) => s.length < 4 || s.length > 360)) return null;

  const memberPaths = new Set((cluster?.members ?? []).map((m) => normalizePathKey(m.path)));
  if (!Array.isArray(raw.role_matrix) || raw.role_matrix.length < 2 || raw.role_matrix.length > 5) {
    return null;
  }
  const roleMatrix = [];
  for (const row of raw.role_matrix) {
    if (!row || typeof row !== 'object') return null;
    const p = normalizePathKey(row.path);
    const role = typeof row.role === 'string' ? row.role.trim() : '';
    const contribution = typeof row.contribution === 'string' ? row.contribution.trim() : '';
    if (!p || !memberPaths.has(p) || !role || !contribution) return null;
    roleMatrix.push({ path: p, role: truncateText(role, 80), contribution: truncateText(contribution, 320) });
  }

  if (!Array.isArray(raw.citations) || raw.citations.length < 1 || raw.citations.length > 10) {
    return null;
  }
  const citations = [];
  for (const c of raw.citations) {
    if (!c || typeof c !== 'object') return null;
    const p = normalizePathKey(c.path);
    const section = typeof c.section === 'string' ? c.section.trim() : '';
    if (!p || !memberPaths.has(p) || !section) return null;
    const out = { path: p, section: truncateText(section, 120) };
    if (typeof c.quote === 'string' && c.quote.trim()) {
      out.quote = truncateText(c.quote, 240);
    }
    citations.push(out);
  }

  return {
    title,
    thesis,
    role_matrix: roleMatrix,
    fusion_steps: fusionSteps,
    tradeoffs,
    mve,
    citations,
  };
}

function unwrapJsonCandidate(stdoutText) {
  const trimmed = String(stdoutText ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.structured_output && typeof parsed.structured_output === 'object') {
    return parsed.structured_output;
  }
  if (parsed.result !== undefined) {
    if (typeof parsed.result === 'string') {
      try {
        return JSON.parse(parsed.result);
      } catch {
        return null;
      }
    }
    if (parsed.result && typeof parsed.result === 'object') return parsed.result;
  }
  if (parsed.response !== undefined && typeof parsed.response === 'string') {
    try {
      return JSON.parse(parsed.response);
    } catch {
      return null;
    }
  }
  return parsed;
}

function ensureFusionSchemaFile(stateRoot) {
  const schemaDir = path.join(stateRoot, 'schemas');
  mkdirSync(schemaDir, { recursive: true, mode: 0o700 });
  const schemaPath = path.join(schemaDir, 'fusion-note.schema.json');
  writeFileSync(schemaPath, `${JSON.stringify(FUSION_NOTE_JSON_SCHEMA, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(schemaPath, 0o600);
  } catch {
    // ignore
  }
  return schemaPath;
}

function runSpawnWithStdin(bin, args, { prompt, timeoutMs, maxBuffer }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;

    const child = spawn(bin, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 2000).unref?.();
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      totalBytes += Buffer.byteLength(chunk, 'utf8');
      if (totalBytes > maxBuffer) {
        child.kill('SIGTERM');
        const err = new Error('agy_output_too_large');
        err.code = 'max_buffer';
        finish(err);
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (timedOut) {
        const err = new Error('agy_timeout');
        err.code = 'ETIMEDOUT';
        err.stderr = stderr;
        finish(err);
        return;
      }
      if (code !== 0) {
        const err = new Error(`agy_exit_${code}`);
        err.code = `exit_${code}`;
        err.stdout = stdout;
        err.stderr = stderr;
        finish(err);
        return;
      }
      finish(null, { stdout, stderr });
    });

    child.stdin.on('error', () => { /* ignore EPIPE if child exited early */ });
    child.stdin.end(prompt, 'utf8');
  });
}

function recordFusionAudit(db, { clusterSignature, provider, tier, bytes, nowIso }) {
  if (!db) return;
  try {
    db.prepare(`
      INSERT INTO external_audit(ts, pair_hash, provider, tier, fields, bytes)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(nowIso, String(clusterSignature ?? ''), provider, tier, 'fusion_cluster_chunks', bytes);
  } catch {
    // Non-fatal if audit table is unavailable in synthetic minimal fixtures.
  }
}

export function synthesizeFusionOffline(cluster, evidence) {
  const members = cluster?.members ?? [];
  const topics = [...new Set(members.map((m) => m.primary_topic).filter(Boolean))];
  const shortTitles = members.map((m) => truncateText(String(m.title ?? '').split(/\s+[—–-]\s+/u)[0] || m.title, 48));
  const title = truncateText(`[${members.length}-노트 융합] ${shortTitles.join(' × ')}`, 155);
  const sharedTerms = (evidence?.shared_terms ?? []).slice(0, 6);
  const bridgeHint = sharedTerms.length > 0
    ? ` 공통 용어(${sharedTerms.join(', ')})를 매개로 각 계층의 입출력 계약을 연결할 수 있습니다.`
    : '';
  const thesis = truncateText(
    `${topics.length || 1}개 주제(${topics.join(', ') || '미분류'})에 분산된 ${members.length}개 노트를 평균 코사인 ${Number(cluster?.mean_cos ?? 0).toFixed(2)} 기준으로 하나의 실행·검증 루프로 결합하는 구조화 오프라인 초안입니다.${bridgeHint}`,
    1150,
  );

  const roleLabels = ['입력·관측 계층', '핵심 실행 계층', '검증·감사 계층', '보조 피드백 계층', '확장 연동 계층'];
  const roleMatrix = members.map((m, i) => {
    const ev = evidence?.members?.find((e) => e.note_id === m.id) ?? null;
    const label = ev?.role && ev.role !== 'general' ? `${roleLabels[i % roleLabels.length]} (${ev.role})` : roleLabels[i % roleLabels.length];
    return {
      path: normalizePathKey(m.path),
      role: truncateText(label, 80),
      contribution: truncateText(`${m.primary_topic || '미분류'} · ${m.kind || 'note'} 관점에서 ${m.summary || m.title}`, 300),
    };
  });

  const fusionSteps = [
    `선행 단계에서 ${shortTitles[0]}의 산출물·제약 조건을 구조화해 다음 단계의 명시적 입력 스키마로 고정합니다.`,
    `${shortTitles[1] ?? shortTitles[0]} 계층을 연결해 첫 단계 출력을 실행·변환하고, 공통 경계(${sharedTerms.slice(0, 3).join(', ') || '인터페이스 계약'})를 검증합니다.`,
    members.length >= 3
      ? `${shortTitles.slice(2).join(', ')} 노트를 검증·확장 단계에 편입해 단일 페어 연결에서 놓치는 회귀·한계를 교차 확인합니다.`
      : '각 노트의 한계·예외 조건을 교차 점검해 실패 시 안전하게 중단하거나 폴백하는 가드를 추가합니다.',
    '최소 실험(MVE) 결과를 이 노트의 사람 검토 구역에 기록하고, 유용성이 확인되면 evergreen으로 고정합니다.',
  ].slice(0, 6);

  const tradeoffs = '이종 주제를 결합하므로 초기 인터페이스 정합성 맞추기와 컨텍스트 유지 비용이 증가합니다. 전체 파이프라인에 일괄 적용하기보다 경계 비용이 낮은 핵심 경로 1곳에만 우선 적용하는 것이 안전합니다.';
  const mve = `실제 작업 1건을 선정해 ${shortTitles[0]} 단독 적용 대비 ${members.length}-노트 결합 절차의 오류 탐지율과 소요 시간을 1회 비교 측정합니다.`;

  const citations = members.map((m) => {
    const ev = evidence?.members?.find((e) => e.note_id === m.id) ?? null;
    return {
      path: normalizePathKey(m.path),
      section: truncateText(ev?.section || '_lead', 120),
      ...(ev?.excerpt ? { quote: truncateText(ev.excerpt, 180) } : {}),
    };
  });

  return {
    outcome: 'synthesized',
    synthesizer: 'grounded_offline',
    reasoning_effort: null,
    content: {
      title,
      thesis,
      role_matrix: roleMatrix,
      fusion_steps: fusionSteps,
      tradeoffs,
      mve,
      citations,
    },
  };
}

async function synthesizeWithLocalLlm(cluster, evidence, config, fetchImpl = globalThis.fetch) {
  const localCfg = config?.providers?.local;
  const baseUrl = typeof localCfg?.base_url === 'string' ? localCfg.base_url.replace(/\/+$/u, '') : '';
  const model = typeof localCfg?.model === 'string' ? localCfg.model : '';
  if (!baseUrl || !model || typeof fetchImpl !== 'function') return null;

  const prompt = buildGroundedPromptText(cluster, evidence);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Return strict JSON matching the requested fusion blueprint fields only.' },
          { role: 'user', content: `${prompt}\nJSON Schema:\n${JSON.stringify(FUSION_NOTE_JSON_SCHEMA)}` },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rawContent = data?.choices?.[0]?.message?.content;
    const candidate = unwrapJsonCandidate(rawContent);
    const validated = validateSynthesisPayload(candidate, cluster);
    if (!validated) return null;
    return {
      outcome: 'synthesized',
      synthesizer: `local:${model}`,
      reasoning_effort: null,
      content: validated,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function synthesizeFusionWithAgy(cluster, evidence, {
  config = null,
  stateRoot,
  db = null,
  model = DEFAULT_AGY_MODEL,
  effort = DEFAULT_AGY_EFFORT,
  timeoutSec = DEFAULT_AGY_TIMEOUT_SEC,
  agyBin = 'agy',
  execFileImpl = null,
  now = () => new Date(),
} = {}) {
  const privacy = isClusterPrivacyBlocked(cluster, evidence, config);
  if (privacy.blocked) {
    return {
      outcome: 'blocked_privacy',
      reason: privacy.reason,
      synthesizer: 'none',
    };
  }
  if (!stateRoot || typeof stateRoot !== 'string') {
    return {
      outcome: 'pending_synthesis',
      reason: 'state_root_missing',
      synthesizer: 'pending_synthesis',
    };
  }

  const schemaPath = ensureFusionSchemaFile(stateRoot);
  const prompt = buildGroundedPromptText(cluster, evidence);
  const args = [
    '--print',
    '--model', model,
    '--effort', effort,
    '--output-format', 'json',
    '--json-schema', schemaPath,
    '--disable-slash-commands',
    '--print-timeout', `${timeoutSec}s`,
  ];
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const nowIso = (typeof now === 'function' ? now() : new Date(now)).toISOString();
  const providerLabel = `agy:${model}`;

  recordFusionAudit(db, {
    clusterSignature: cluster?.cluster_signature ?? '',
    provider: providerLabel,
    tier: 'public',
    bytes: promptBytes,
    nowIso,
  });

  try {
    const timeoutMs = Math.max(1000, timeoutSec * 1000 + 5000);
    const result = execFileImpl
      ? await execFileImpl(agyBin, args, {
        input: prompt,
        prompt,
        timeout: timeoutMs,
        maxBuffer: MAX_AGY_STDOUT_BYTES,
        encoding: 'utf8',
        shell: false,
      })
      : await runSpawnWithStdin(agyBin, args, {
        prompt,
        timeoutMs,
        maxBuffer: MAX_AGY_STDOUT_BYTES,
      });

    const stdoutText = typeof result === 'string' ? result : (result?.stdout ?? '');
    const candidate = unwrapJsonCandidate(stdoutText);
    const validated = validateSynthesisPayload(candidate, cluster);
    if (!validated) {
      return {
        outcome: 'pending_synthesis',
        reason: 'invalid_json',
        synthesizer: 'pending_synthesis',
      };
    }

    return {
      outcome: 'synthesized',
      synthesizer: providerLabel,
      reasoning_effort: effort,
      content: validated,
    };
  } catch (err) {
    const errText = `${err?.message ?? ''}\n${err?.stderr ?? ''}\n${err?.stdout ?? ''}`;
    const classified = isQuotaOrTimeoutError(errText, err?.code) ?? 'agy_failed';
    return {
      outcome: 'pending_synthesis',
      reason: classified,
      synthesizer: 'pending_synthesis',
    };
  }
}

export async function synthesizeFusionCluster(cluster, evidence, {
  config = null,
  stateRoot = null,
  db = null,
  noAgy = false,
  allowLocalLlm = false,
  fetchImpl = globalThis.fetch,
  execFileImpl = null,
  agyBin = 'agy',
  model = DEFAULT_AGY_MODEL,
  effort = DEFAULT_AGY_EFFORT,
  timeoutSec = DEFAULT_AGY_TIMEOUT_SEC,
  now = () => new Date(),
} = {}) {
  const privacy = isClusterPrivacyBlocked(cluster, evidence, config);
  if (privacy.blocked) {
    if (allowLocalLlm) {
      const localResult = await synthesizeWithLocalLlm(cluster, evidence, config, fetchImpl);
      if (localResult) return { ...localResult, privacy_reason: privacy.reason };
    }
    return {
      ...synthesizeFusionOffline(cluster, evidence),
      privacy_reason: privacy.reason,
    };
  }

  if (noAgy) {
    return synthesizeFusionOffline(cluster, evidence);
  }

  return synthesizeFusionWithAgy(cluster, evidence, {
    config,
    stateRoot,
    db,
    model,
    effort,
    timeoutSec,
    agyBin,
    execFileImpl,
    now,
  });
}
