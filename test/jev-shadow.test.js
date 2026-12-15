import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { defaultConfig } from '../src/config.js';
import {
  buildSubjectDecisionQuestions,
  deriveSecondaryTopics,
  evaluateSubjectShadow,
  kstDateString,
  parseSecretContent,
  resolveOpenGatewayKey,
  runSubjectShadow,
} from '../src/jev-shadow.js';
import { processNote } from '../src/processor.js';
import { fetchVerifiedPublicInput, isVerifiedPublicEvidence, queuePublicInput } from '../src/public-input.js';
import { loadTaxonomy } from '../src/taxonomy.js';
import {
  parseCliArgs,
  readFrontmatterOnly,
  runBenchmark,
  selectSample,
  writeReportOutsideVault,
} from '../scripts/benchmark-jev-shadow.mjs';

const execFileAsync = promisify(execFile);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function makeVerifiedEvidence({ url = 'https://github.com/openai/openai-node', text = 'PUBLIC_EVIDENCE_TEXT' } = {}) {
  const fetchImpl = async (target) => {
    const s = String(target);
    if (s.includes('export.arxiv.org/api/query')) {
      const idMatch = /id_list=([^&]+)/u.exec(s);
      const id = decodeURIComponent(idMatch?.[1] ?? '2501.00001');
      return {
        ok: true,
        text: async () => `<feed><entry><id>https://arxiv.org/abs/${id}</id><title>Public Paper</title><summary>${text}</summary></entry></feed>`,
      };
    }
    if (s.endsWith('/readme')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          encoding: 'base64',
          content: Buffer.from(text, 'utf8').toString('base64'),
          sha: 'a'.repeat(40),
        }),
      };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({
        private: false,
        visibility: 'public',
        full_name: 'openai/openai-node',
      }),
    };
  };
  return fetchVerifiedPublicInput(url, { fetchImpl });
}

test('isVerifiedPublicEvidence enforces WeakSet boundary and evaluateSubjectShadow rejects unverified inputs', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-weakset-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const evidence = await makeVerifiedEvidence({ text: 'PUBLIC_ONLY_CONTENT' });
  assert.equal(isVerifiedPublicEvidence(evidence), true);
  assert.equal(isVerifiedPublicEvidence('RAW_VAULT_MARKDOWN_STRING'), false);
  assert.equal(isVerifiedPublicEvidence({ text: 'RAW_VAULT_OBJECT', provenance: { kind: 'github-public-repository' } }), false);
  assert.equal(isVerifiedPublicEvidence({ ...evidence }), false);
  assert.equal(isVerifiedPublicEvidence(null), false);

  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('must not call network for unverified evidence');
  };

  for (const bogus of ['RAW_NOTE_SECRET', { text: 'RAW_NOTE_SECRET' }, { ...evidence }, null]) {
    await assert.rejects(
      evaluateSubjectShadow({
        publicEvidence: bogus,
        fetchImpl,
        env: { OPENGATEWAY_API_KEY: 'og_test_secret', ORCA_USAGE_LEDGER_DIR: path.join(base, 'ledger') },
        homeDir: base,
      }),
      { code: 'public_source_unverifiable' },
    );
  }
  assert.equal(fetchCalls, 0);

  // runSubjectShadow fails open even on unverified input without calling network
  const failOpenRes = await runSubjectShadow({
    config: defaultConfig({ home: base }),
    stateRoot: path.join(base, 'state'),
    publicEvidence: 'RAW_VAULT_SECRET',
    fetchImpl,
    env: { OPENGATEWAY_API_KEY: 'og_test_secret', ORCA_USAGE_LEDGER_DIR: path.join(base, 'ledger') },
    homeDir: base,
  });
  assert.equal(failOpenRes.ok, false);
  assert.equal(failOpenRes.errorCode, 'public_source_unverifiable');
  assert.equal(fetchCalls, 0);
});

test('dynamic 20-subject + 7-form taxonomy mapping, __null__ decoding, and 0-secret telemetry', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-taxonomy-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const taxonomy = await loadTaxonomy();
  const questions = buildSubjectDecisionQuestions(taxonomy);
  assert.equal(questions.length, 2);
  assert.equal(questions[0].type, 'choice');
  assert.equal(questions[0].name, 'primary_topic');
  assert.equal(questions[0].choices.length, 20);
  const modelChoice = questions[0].choices.find((c) => c.value === '모델·추론·최적화');
  assert.ok(modelChoice);
  assert.match(modelChoice.description, /정의:/u);
  assert.match(modelChoice.description, /포함:/u);
  assert.match(modelChoice.description, /제외:/u);
  assert.match(modelChoice.description, /경계:/u);

  assert.equal(questions[1].type, 'choice');
  assert.equal(questions[1].name, 'resource_form');
  assert.equal(questions[1].choices.length, 7);
  assert.deepEqual(questions[1].choices.map((c) => c.value), ['도구', '라이브러리', '스킬', '방법론', '글', '모음', '__null__']);

  const longPublicText = `PUBLIC_HEAD_${'X'.repeat(30_000)}_TAIL_SHOULD_TRUNCATE`;
  const evidence = await makeVerifiedEvidence({ text: longPublicText });
  const ledgerDir = path.join(base, 'ledger');
  const fixedNow = new Date('2026-12-16T03:00:00.000Z');
  const requests = [];

  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      model: 'sionic-ai/jev-omni-2026',
      answers: [
        {
          name: 'primary_topic',
          choice: '개발 워크플로',
          confidence: 0.61,
          probabilities: [
            { value: '개발 워크플로', probability: 0.61 },
            { value: '에이전트 실행·관리', probability: 0.22 },
            { value: '요구사항·명세', probability: 0.14 },
            { value: '조사·지식관리', probability: 0.03 },
          ],
        },
        {
          name: 'resource_form',
          choice: '__null__',
          confidence: 0.72,
          probabilities: { __null__: 0.72, 도구: 0.21 },
        },
      ],
      usage: {
        prompt_tokens: 456,
        total_tokens: 456,
        cost: 0.00018,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const result = await evaluateSubjectShadow({
    publicEvidence: evidence,
    taxonomy,
    maxChars: 28_000,
    fetchImpl,
    env: { OPENGATEWAY_API_KEY: 'og_secret_do_not_log', ORCA_USAGE_LEDGER_DIR: ledgerDir },
    homeDir: base,
    now: () => fixedNow,
  });

  assert.equal(result.ok, true);
  assert.equal(result.truncatedInput, true);
  assert.equal(result.inputChars, 28_000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://apis.opengateway.ai/v1/decisions');
  assert.equal(requests[0].init.headers.authorization, 'Bearer og_secret_do_not_log');
  assert.equal(requests[0].body.model, 'sionic-ai/jev-omni');
  assert.equal(requests[0].body.input.length, 28_000);
  assert.equal(requests[0].body.input.includes('TAIL_SHOULD_TRUNCATE'), false);
  assert.equal(requests[0].body.questions.length, 2);

  assert.equal(result.primary_topic, '개발 워크플로');
  assert.equal(result.primary_confidence, 0.61);
  assert.equal(result.resource_form, null);
  assert.deepEqual(result.secondary_by_tau, {
    '0.10': ['에이전트 실행·관리', '요구사항·명세'],
    '0.15': ['에이전트 실행·관리'],
    '0.20': ['에이전트 실행·관리'],
  });
  assert.equal(result.telemetryWritten, true);

  const jevDir = path.join(ledgerDir, 'jev-decisions');
  assert.equal((await stat(jevDir)).mode & 0o777, 0o700);
  const telemetryFile = path.join(jevDir, `${kstDateString(fixedNow)}.jsonl`);
  assert.equal((await stat(telemetryFile)).mode & 0o777, 0o600);
  const rawTelemetry = await readFile(telemetryFile, 'utf8');
  assert.equal(rawTelemetry.includes('og_secret_do_not_log'), false);
  assert.equal(rawTelemetry.includes('PUBLIC_HEAD_'), false);
  const event = JSON.parse(rawTelemetry.trim());
  assert.deepEqual(Object.keys(event).sort(), [
    'billingType', 'botId', 'caller', 'eventId', 'httpStatus', 'inputTok', 'latencyMs',
    'mode', 'model', 'ok', 'outputTok', 'provider', 'questionCount', 'questionTypes',
    'rawCostUsd', 'resolvedModel', 'schemaVersion', 'tsMs', 'workloadCat',
  ].sort());
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.provider, 'opengateway');
  assert.equal(event.billingType, 'payg');
  assert.equal(event.botId, 'obsidian-bot');
  assert.equal(event.workloadCat, 'automation_digest');
  assert.equal(event.caller, 'obsidian-automation-jev-shadow');
  assert.equal(event.mode, 'shadow');
  assert.equal(event.outputTok, 0);
  assert.equal(event.inputTok, 456);
  assert.equal(event.rawCostUsd, 0.00018);
  assert.equal(event.questionCount, 2);
  assert.deepEqual(event.questionTypes, ['choice', 'choice']);
});

test('deriveSecondaryTopics excludes primary, sorts descending, caps at 2 across tau thresholds', () => {
  const probs = {
    '개발 워크플로': 0.50,
    '에이전트 실행·관리': 0.21,
    '요구사항·명세': 0.16,
    '조사·지식관리': 0.12,
    '메모리·컨텍스트': 0.10,
    '디자인·UI': 0.09,
  };
  const derived = deriveSecondaryTopics(probs, '개발 워크플로');
  assert.deepEqual(derived, {
    '0.10': ['에이전트 실행·관리', '요구사항·명세'],
    '0.15': ['에이전트 실행·관리', '요구사항·명세'],
    '0.20': ['에이전트 실행·관리'],
  });
});

test('evaluateSubjectShadow and runSubjectShadow fail open on HTTP errors, malformed schemas, timeouts, and missing keys', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-failopen-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const evidence = await makeVerifiedEvidence();
  const ledgerDir = path.join(base, 'ledger');
  const env = { OPENGATEWAY_API_KEY: 'og_key', ORCA_USAGE_LEDGER_DIR: ledgerDir };

  // 1. HTTP 500
  const err500 = await evaluateSubjectShadow({
    publicEvidence: evidence,
    fetchImpl: async () => new Response('upstream error', { status: 500 }),
    env,
    homeDir: base,
  });
  assert.equal(err500.ok, false);
  assert.equal(err500.errorCode, 'http_500');
  assert.equal(err500.httpStatus, 500);
  assert.equal(err500.telemetryWritten, true);

  // 2. Malformed schema (invalid choice)
  const badSchema = await evaluateSubjectShadow({
    publicEvidence: evidence,
    fetchImpl: async () => new Response(JSON.stringify({
      answers: [
        { name: 'primary_topic', choice: '존재하지않는주제', confidence: 0.9 },
        { name: 'resource_form', choice: '도구', confidence: 0.8 },
      ],
    }), { status: 200 }),
    env,
    homeDir: base,
  });
  assert.equal(badSchema.ok, false);
  assert.equal(badSchema.errorCode, 'malformed_schema');

  // 3. Timeout fail-open even when fetchImpl ignores AbortSignal
  const timedOut = await evaluateSubjectShadow({
    publicEvidence: evidence,
    timeoutMs: 25,
    fetchImpl: () => new Promise(() => {}),
    env,
    homeDir: base,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, 'shadow_timeout');
  assert.equal(timedOut.httpStatus, null);
  assert.equal(timedOut.telemetryWritten, true);

  // 4. Unconfigured key -> 0 fetch calls, 0 telemetry
  let called = 0;
  const unconfigured = await evaluateSubjectShadow({
    publicEvidence: evidence,
    fetchImpl: async () => { called += 1; return new Response('{}'); },
    env: { ORCA_USAGE_LEDGER_DIR: ledgerDir },
    homeDir: base,
  });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.errorCode, 'unconfigured');
  assert.equal(unconfigured.telemetryWritten, false);
  assert.equal(called, 0);

  // 5. Unsafe non-OpenGateway URL with default global fetch -> refused before network
  const unsafeEndpoint = await evaluateSubjectShadow({
    publicEvidence: evidence,
    baseUrl: 'https://evil.example.com/v1',
    env,
    homeDir: base,
  });
  assert.equal(unsafeEndpoint.ok, false);
  assert.equal(unsafeEndpoint.errorCode, 'unsafe_endpoint');
});

test('key resolution precedence, secret formats, and symlink refusal on credentials, ledger, and shadow logs', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-symlink-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  assert.equal(parseSecretContent('OPENGATEWAY_API_KEY="og_quoted_1"'), 'og_quoted_1');
  assert.equal(parseSecretContent('# comment\nkey: og_colon_2\n'), 'og_colon_2');
  assert.equal(parseSecretContent('  og_raw_3  '), 'og_raw_3');

  const home = path.join(base, 'home');
  const credDir = path.join(home, '.credentials');
  await mkdir(credDir, { recursive: true });
  const targetSecret = path.join(base, 'outside-secret.txt');
  await writeFile(targetSecret, 'OPENGATEWAY_API_KEY=og_should_never_read\n', { mode: 0o600 });

  // Symlink ~/.credentials/opengateway.ai.agent must be refused
  const defaultCred = path.join(credDir, 'opengateway.ai.agent');
  await symlink(targetSecret, defaultCred);
  const symRes = await resolveOpenGatewayKey({ env: {}, homeDir: home });
  assert.equal(symRes.configured, false);
  assert.equal(symRes.apiKey, null);
  assert.equal(symRes.errorCode, 'symlink_refused');

  // Symlink OPENGATEWAY_API_KEY_FILE must be refused and not fall back
  const linkKeyFile = path.join(base, 'key-link.txt');
  await symlink(targetSecret, linkKeyFile);
  const symFileRes = await resolveOpenGatewayKey({ env: { OPENGATEWAY_API_KEY_FILE: linkKeyFile }, homeDir: home });
  assert.equal(symFileRes.configured, false);
  assert.equal(symFileRes.errorCode, 'symlink_refused');

  // Regular file works cleanly for OPENGATEWAY_KEY_FILE and respects env precedence
  const realKeyFile = path.join(base, 'real-key.txt');
  await writeFile(realKeyFile, 'api_key: og_from_file\n', { mode: 0o600 });
  const okFileRes = await resolveOpenGatewayKey({ env: { OPENGATEWAY_KEY_FILE: realKeyFile }, homeDir: home });
  assert.equal(okFileRes.configured, true);
  assert.equal(okFileRes.apiKey, 'og_from_file');
  const directPrecedence = await resolveOpenGatewayKey({
    env: { OPENGATEWAY_API_KEY: 'og_direct', OPENGATEWAY_API_KEY_FILE: linkKeyFile, OPENGATEWAY_KEY_FILE: realKeyFile },
    homeDir: home,
  });
  assert.equal(directPrecedence.apiKey, 'og_direct');
  assert.equal(directPrecedence.source, 'env:OPENGATEWAY_API_KEY');

  // Symlink refusal on telemetry JSONL and shadow-jev JSONL
  const evidence = await makeVerifiedEvidence();
  const fixedNow = new Date('2026-12-16T03:00:00.000Z');
  const dateStr = kstDateString(fixedNow);
  const outsideTarget = path.join(base, 'outside-log.jsonl');
  await writeFile(outsideTarget, 'ORIGINAL\n');

  const ledgerDir = path.join(base, 'ledger');
  await mkdir(path.join(ledgerDir, 'jev-decisions'), { recursive: true });
  await symlink(outsideTarget, path.join(ledgerDir, 'jev-decisions', `${dateStr}.jsonl`));

  const stateRoot = path.join(base, 'state');
  await mkdir(path.join(stateRoot, 'shadow-jev'), { recursive: true });
  await symlink(outsideTarget, path.join(stateRoot, 'shadow-jev', `${dateStr}.jsonl`));

  const shadowResult = await runSubjectShadow({
    config: { shadow_jev: { enabled: true, timeout_ms: 2000, max_chars: 28_000, model: 'sionic-ai/jev-omni' } },
    stateRoot,
    publicEvidence: evidence,
    baselineClassification: { primary_topic: '개발 워크플로', secondary_topics: [], resource_form: '도구', taxonomy_version: 'subject-v2' },
    noteSha256: 'abcdef0123456789'.repeat(4),
    fetchImpl: async () => new Response(JSON.stringify({
      answers: [
        { name: 'primary_topic', choice: '개발 워크플로', confidence: 0.9, probabilities: { '개발 워크플로': 0.9 } },
        { name: 'resource_form', choice: '도구', confidence: 0.85, probabilities: { 도구: 0.85 } },
      ],
    }), { status: 200 }),
    env: { OPENGATEWAY_API_KEY: 'og_ok', ORCA_USAGE_LEDGER_DIR: ledgerDir },
    homeDir: home,
    now: () => fixedNow,
  });

  assert.equal(shadowResult.ok, true);
  assert.equal(shadowResult.telemetryWritten, false);
  assert.equal(shadowResult.telemetryError, 'symlink_refused');
  assert.equal(shadowResult.comparisonLogWritten, false);
  assert.equal(shadowResult.comparisonLogError, 'symlink_refused');
  assert.equal(await readFile(outsideTarget, 'utf8'), 'ORIGINAL\n');
});

test('processNote keeps shadow_jev.enabled=false as a strict no-op and isolates shadow_jev.enabled=true failures', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-proc-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const vault = path.join(base, 'vault');
  const stateRoot = path.join(base, 'state');
  const ledgerDir = path.join(base, 'ledger');
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, '90 검토'), { recursive: true });

  const cfgDefault = defaultConfig({ home: base });
  assert.deepEqual(cfgDefault.shadow_jev, {
    enabled: false,
    timeout_ms: 5000,
    max_chars: 28_000,
    model: 'sionic-ai/jev-omni',
  });

  const source = 'https://github.com/openai/openai-node';
  const noteRel = '00 수집함/PRIVATE_NOTE_TITLE.md';
  const noteText = `---\ntitle: PRIVATE_SECRET_TITLE\nsource: ${source}\ncreated: 2026-12-15\n---\nPRIVATE_SECRET_BODY\n`;
  await writeFile(path.join(vault, noteRel), noteText);

  const cfgDisabled = { ...cfgDefault, vault_path: vault, local_only_folders: [] };
  await queuePublicInput({ config: cfgDisabled, stateRoot, relativePath: noteRel, source, text: noteText });

  const ghFetch = async (url) => {
    const target = String(url);
    if (target.endsWith('/readme')) {
      return { ok: true, text: async () => JSON.stringify({ encoding: 'base64', content: Buffer.from('PUBLIC_GITHUB_README').toString('base64'), sha: 'b'.repeat(40) }) };
    }
    return { ok: true, text: async () => JSON.stringify({ private: false, visibility: 'public', full_name: 'openai/openai-node' }) };
  };
  const complete = async () => ({
    value: {
      primary_topic: '개발 워크플로',
      secondary_topics: ['에이전트 실행·관리'],
      summary: '공개 근거 요약',
      resource_form: '라이브러리',
      taxonomy_version: 'subject-v2',
    },
  });

  let shadowCalls = 0;
  const resDisabled = await processNote({
    config: cfgDisabled,
    stateRoot,
    relativePath: noteRel,
    dryRun: true,
    fetchImpl: ghFetch,
    complete,
    runShadow: async () => { shadowCalls += 1; },
  });
  assert.equal(resDisabled.status, 'dry-run');
  assert.equal(shadowCalls, 0);

  // Enabled=true: even when shadow throws / OpenGateway returns 503, processNote returns exact same classification
  const cfgEnabled = {
    ...cfgDisabled,
    shadow_jev: { ...cfgDisabled.shadow_jev, enabled: true, timeout_ms: 500 },
  };
  const shadowPayloads = [];
  const fixedNow = new Date('2026-12-16T03:00:00.000Z');
  const resEnabled = await processNote({
    config: cfgEnabled,
    stateRoot,
    relativePath: noteRel,
    dryRun: true,
    fetchImpl: ghFetch,
    complete,
    now: () => fixedNow,
    shadowEnv: { OPENGATEWAY_API_KEY: 'og_proc_secret', ORCA_USAGE_LEDGER_DIR: ledgerDir },
    shadowHomeDir: base,
    shadowFetchImpl: async (url, init) => {
      shadowPayloads.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        answers: [
          {
            name: 'primary_topic',
            choice: '에이전트 실행·관리',
            confidence: 0.55,
            probabilities: { '에이전트 실행·관리': 0.55, '개발 워크플로': 0.30 },
          },
          { name: 'resource_form', choice: '라이브러리', confidence: 0.80, probabilities: { 라이브러리: 0.80 } },
        ],
        usage: { prompt_tokens: 100, cost: 0.00005 },
      }), { status: 200 });
    },
  });

  assert.equal(resEnabled.status, 'dry-run');
  assert.equal(resEnabled.classification.primary_topic, '개발 워크플로');
  assert.equal(shadowPayloads.length, 1);
  assert.equal(shadowPayloads[0].input, 'PUBLIC_GITHUB_README');
  assert.equal(JSON.stringify(shadowPayloads[0]).includes('PRIVATE_SECRET_TITLE'), false);
  assert.equal(JSON.stringify(shadowPayloads[0]).includes('PRIVATE_SECRET_BODY'), false);

  const shadowLogPath = path.join(stateRoot, 'shadow-jev', `${kstDateString(fixedNow)}.jsonl`);
  assert.equal((await stat(shadowLogPath)).mode & 0o777, 0o600);
  const shadowLogRaw = await readFile(shadowLogPath, 'utf8');
  assert.equal(shadowLogRaw.includes('PRIVATE_SECRET_TITLE'), false);
  assert.equal(shadowLogRaw.includes('PRIVATE_SECRET_BODY'), false);
  assert.equal(shadowLogRaw.includes('PRIVATE_NOTE_TITLE'), false);
  assert.equal(shadowLogRaw.includes('openai/openai-node'), false);
  assert.equal(shadowLogRaw.includes('og_proc_secret'), false);
  const shadowEntry = JSON.parse(shadowLogRaw.trim());
  assert.equal(shadowEntry.note_sha256_prefix, sha256(noteText).slice(0, 12));
  assert.equal(shadowEntry.shadow.primary_topic, '에이전트 실행·관리');
  assert.equal(shadowEntry.agree_primary, false);
  assert.equal(shadowEntry.agree_top3, true);
  assert.equal(shadowEntry.agree_resource_form, true);

  // If runShadow throws unexpectedly, processNote still succeeds fail-open
  const resThrowingShadow = await processNote({
    config: cfgEnabled,
    stateRoot,
    relativePath: noteRel,
    dryRun: true,
    fetchImpl: ghFetch,
    complete,
    runShadow: async () => { throw new Error('unexpected crash'); },
  });
  assert.equal(resThrowingShadow.status, 'dry-run');
  assert.equal(resThrowingShadow.classification.primary_topic, '개발 워크플로');
});

test('benchmark --dry-run excludes local_only, locked, local_only_folders, non-v2, and non-queueable notes with 0 network calls', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'jev-bench-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  const vault = path.join(base, 'vault');
  const stateRoot = path.join(base, 'state');
  await mkdir(path.join(vault, '10 노트/개발 워크플로'), { recursive: true });
  await mkdir(path.join(vault, '10 노트/비공개폴더'), { recursive: true });
  await mkdir(path.join(vault, '90 검토'), { recursive: true });
  await mkdir(stateRoot, { recursive: true });

  const config = {
    ...defaultConfig({ home: base }),
    vault_path: vault,
    local_only_folders: ['10 노트/비공개폴더'.normalize('NFD')],
  };
  await writeFile(path.join(stateRoot, 'config.json'), JSON.stringify(config));

  // Eligible notes (2)
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/eligible-1.md'),
    '---\ntitle: SECRET_TITLE_1\nsource: https://github.com/openai/openai-node\ntaxonomy_version: subject-v2\nprimary_topic: 개발 워크플로\nsecondary_topics: [에이전트 실행·관리]\nresource_form: 라이브러리\n---\nSECRET_BODY_CANARY_1\n',
  );
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/eligible-2.md'),
    '---\ntitle: SECRET_TITLE_2\nsource: https://arxiv.org/abs/2501.00001\ntaxonomy_version: subject-v2\nprimary_topic: 모델·추론·최적화\nsecondary_topics: []\nresource_form: 글\nclassification_locked: false\n---\nSECRET_BODY_CANARY_2\n',
  );

  // Excluded notes
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/local-only.md'),
    '---\nsource: https://github.com/openai/openai-python\ntaxonomy_version: subject-v2\nprimary_topic: 개발 워크플로\nlocal_only: true\n---\nLOCAL_ONLY_BODY\n',
  );
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/locked.md'),
    '---\nsource: https://github.com/openai/openai-go\ntaxonomy_version: subject-v2\nprimary_topic: 개발 워크플로\nclassification_locked: true\n---\nLOCKED_BODY\n',
  );
  await writeFile(
    path.join(vault, '10 노트/비공개폴더/folder-excluded.md'),
    '---\nsource: https://github.com/openai/openai-java\ntaxonomy_version: subject-v2\nprimary_topic: 개발 워크플로\n---\nFOLDER_BODY\n',
  );
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/v1.md'),
    '---\nsource: https://github.com/openai/openai-ruby\ntaxonomy_version: subject-v1\nprimary_topic: 개발 워크플로\n---\nV1_BODY\n',
  );
  await writeFile(
    path.join(vault, '10 노트/개발 워크플로/http-source.md'),
    '---\nsource: http://insecure.example.com/post\ntaxonomy_version: subject-v2\nprimary_topic: 개발 워크플로\n---\nHTTP_BODY\n',
  );

  // Verify frontmatter reader stops before body and refuses symlinks
  const fm = await readFrontmatterOnly(path.join(vault, '10 노트/개발 워크플로/eligible-1.md'));
  assert.equal(fm.ok, true);
  assert.equal(fm.data.primary_topic, '개발 워크플로');
  const symNote = path.join(vault, '10 노트/개발 워크플로/symlink.md');
  await symlink(path.join(vault, '10 노트/개발 워크플로/eligible-1.md'), symNote);
  const symFm = await readFrontmatterOnly(symNote);
  assert.equal(symFm.ok, false);
  assert.equal(symFm.reason, 'symlink_refused');

  // Assert 0 network calls in dry-run
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('unexpected network in dry-run'); };
  t.after(() => { globalThis.fetch = savedFetch; });

  const report = await runBenchmark({ mode: 'dry-run', sample: 60, seed: 20261216, stateRoot, home: base });
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.scannedCount, 7);
  assert.equal(report.eligibleCount, 2);
  assert.equal(report.sampledCount, 2);
  assert.deepEqual(report.excludedCounts, {
    frontmatter_error: 0,
    review_folder: 0,
    local_only_folders: 1,
    non_subject_v2: 1,
    missing_or_invalid_primary_topic: 0,
    local_only: 1,
    classification_locked: 1,
    policy_blocked: 0,
    not_queueable_source: 1,
  });

  // CLI subprocess dry-run check
  const outReport = path.join(base, 'dry-report.json');
  const { stdout } = await execFileAsync(process.execPath, [
    path.resolve('scripts/benchmark-jev-shadow.mjs'),
    '--sample', '10',
    '--seed', '20261216',
    '--state-root', stateRoot,
    '--home', base,
    '--out', outReport,
    '--dry-run',
  ]);
  const cliJson = JSON.parse(stdout);
  assert.equal(cliJson.eligibleCount, 2);
  assert.equal((await stat(outReport)).mode & 0o777, 0o600);

  // Report inside vault must be refused
  await assert.rejects(
    writeReportOutsideVault(path.join(vault, '10 노트', 'leak.json'), vault, { ok: true }),
    { code: 'report_inside_vault' },
  );

  // Seeded sampling determinism
  const pool = [{ sortKey: 'a' }, { sortKey: 'b' }, { sortKey: 'c' }, { sortKey: 'd' }];
  assert.deepEqual(selectSample(pool, { sample: 3, seed: 42 }), selectSample(pool, { sample: 3, seed: 42 }));

  // Mutual exclusion CLI check
  assert.throws(() => parseCliArgs(['--dry-run', '--live']), /Cannot combine/);

  // Live mode metrics check with mocked public source & mocked Jev fetch (0 vault bodies sent!)
  const liveOut = path.join(base, 'live-report.json');
  const liveFetchCalls = [];
  const liveReport = await runBenchmark(
    { mode: 'live', sample: 2, seed: 20261216, concurrency: 2, stateRoot, home: base, out: liveOut },
    {
      config,
      env: { OPENGATEWAY_API_KEY: 'og_bench_secret', ORCA_USAGE_LEDGER_DIR: path.join(base, 'ledger') },
      fetchPublicInput: async (sourceUrl) => makeVerifiedEvidence({
        url: sourceUrl,
        text: `VERIFIED_PUBLIC_TEXT_FOR_${sourceUrl}`,
      }),
      shadowFetchImpl: async (_url, init) => {
        const req = JSON.parse(init.body);
        liveFetchCalls.push(req);
        const isRepo = req.input.includes('openai-node');
        return new Response(JSON.stringify({
          model: 'sionic-ai/jev-omni',
          answers: isRepo
            ? [
              {
                name: 'primary_topic',
                choice: '개발 워크플로',
                confidence: 0.88,
                probabilities: { '개발 워크플로': 0.88, '에이전트 실행·관리': 0.16 },
              },
              { name: 'resource_form', choice: '라이브러리', confidence: 0.91, probabilities: { 라이브러리: 0.91 } },
            ]
            : [
              {
                name: 'primary_topic',
                choice: '조사·지식관리',
                confidence: 0.52,
                probabilities: { '조사·지식관리': 0.52, '모델·추론·최적화': 0.31, '개발 워크플로': 0.12 },
              },
              { name: 'resource_form', choice: '글', confidence: 0.77, probabilities: { 글: 0.77 } },
            ],
          usage: { prompt_tokens: 200, cost: 0.0001 },
        }), { status: 200 });
      },
    },
  );

  assert.equal(liveFetchCalls.length, 2);
  for (const req of liveFetchCalls) {
    assert.equal(req.input.includes('SECRET_BODY_CANARY'), false);
    assert.equal(req.input.includes('SECRET_TITLE'), false);
  }
  assert.equal(liveReport.metrics.evaluatedCount, 2);
  assert.equal(liveReport.metrics.top1Accuracy, 0.5);
  assert.equal(liveReport.metrics.top3HitRate, 1);
  assert.equal(liveReport.metrics.resourceFormAccuracy, 1);
  assert.deepEqual(liveReport.metrics.secondaryTopicsJaccard, { '0.10': 0.5, '0.15': 0.5, '0.20': 0 });
  assert.deepEqual(liveReport.metrics.confusionPairsTop10, [
    { gold: '모델·추론·최적화', predicted: '조사·지식관리', count: 1 },
  ]);
  assert.equal(liveReport.metrics.stratifiedTop1ByConfidence['[0.85, 1.00]'].accuracy, 1);
  assert.equal(liveReport.metrics.stratifiedTop1ByConfidence['[0.50, 0.70)'].accuracy, 0);
  assert.ok(liveReport.metrics.latencyMs.p50 >= 0);
  assert.ok(liveReport.metrics.latencyMs.p95 >= liveReport.metrics.latencyMs.p50);
  assert.ok(liveReport.metrics.latencyMs.max >= liveReport.metrics.latencyMs.p95);

  const savedReportRaw = await readFile(liveOut, 'utf8');
  for (const secret of ['SECRET_TITLE', 'SECRET_BODY_CANARY', 'eligible-1', 'eligible-2', 'og_bench_secret', 'https://github.com', 'https://arxiv.org']) {
    assert.equal(savedReportRaw.includes(secret), false);
  }
});
