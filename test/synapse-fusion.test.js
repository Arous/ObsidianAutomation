import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../src/config.js';
import { updateFrontmatter, validateNote } from '../src/note.js';
import {
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_FUSION_CONFIG,
  buildSynapseGuide,
  discoverFusionClusters,
  int8ToBuffer,
  listFusions,
  openSynapseDb,
  quantizeInt8,
  renderFusionNoteMarkdown,
  runFusionDiscovery,
  synthesizeFusionWithAgy,
} from '../src/synapse/index.js';

const DIM = 8;

function vecBuffer(values) {
  return int8ToBuffer(quantizeInt8(Float32Array.from(values)));
}

async function createFusionFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'synapse-fusion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, '30 아이디어', '융합'), { recursive: true });
  await mkdir(state, { recursive: true });
  const cfg = defaultConfig({ home: root });
  cfg.vault_path = vault;
  cfg.synapse.db_path = path.join(state, 'synapse.db');
  return { root, vault, state, cfg, dbPath: cfg.synapse.db_path };
}

async function seedNote(db, vault, {
  relPath,
  title,
  kind = 'repo',
  topic = '개발 워크플로',
  summary = '테스트용 공개 노트 요약입니다.',
  vec,
  localOnly = 0,
  role = 'method',
  section = '동작 방식',
  chunkText = '핵심 메커니즘 설명입니다.',
  bodyHash = null,
}) {
  const md = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `primary_topic: ${JSON.stringify(topic)}`,
    `local_only: ${localOnly ? 'true' : 'false'}`,
    '---',
    `# ${title}`,
    '',
    `## ${section}`,
    chunkText,
    '',
  ].join('\n');
  const absPath = path.join(vault, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, md, 'utf8');

  const bHash = bodyHash ?? `hash_${Buffer.from(relPath).toString('hex').slice(0, 12)}`;
  const buf = vecBuffer(vec);
  const row = db.prepare(`
    INSERT INTO note(path, meta_hash, body_hash, title, kind, primary_topic, summary, local_only, note_vec, indexed_at)
    VALUES (?, 'm1', ?, ?, ?, ?, ?, ?, ?, '2026-12-20T00:00:00.000Z')
    RETURNING id
  `).get(relPath, bHash, title, kind, topic, summary, localOnly, buf);

  db.prepare(`
    INSERT INTO chunk(note_id, ord, section, role, content_hash, text, tokens_ko_en, vec)
    VALUES (?, 0, ?, ?, 'ch1', ?, 'core', ?)
  `).run(row.id, section, role, chunkText, buf);
  return { id: row.id, path: relPath, title, body_hash: bHash, md };
}

test('discoverFusionClusters rejects near-duplicate and same-product pairs and builds 3-note clusters', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  try {
    // Same-product near-duplicate pair (cos > 0.90 + same prefix)
    await seedNote(db, env.vault, {
      relPath: '10 노트/gpt6-a.md',
      title: 'GPT-6 Astra 시대의 스킬 재설계',
      topic: '메모리·컨텍스트',
      vec: [1, 0, 0, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/gpt6-b.md',
      title: 'GPT-6 Astra — 스킬과 프롬프트 다시 생각하기',
      topic: '개발 워크플로',
      vec: [0.99, 0.14, 0, 0, 0, 0, 0, 0],
    });

    // Diverse 3-note cluster (pairwise cosines ~0.71, strictly inside 0.58..0.86, distinct topics & kinds)
    await seedNote(db, env.vault, {
      relPath: '10 노트/chrome-mcp.md',
      title: 'Chrome DevTools MCP — 브라우저 관측기',
      kind: 'repo',
      topic: '웹 자동화·수집',
      role: 'method',
      vec: [0, 0.84, 0.54, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/ui-harness.md',
      title: 'ui-harness — macOS 통합 UI 실행기',
      kind: 'repo',
      topic: '데스크톱·앱 자동화',
      role: 'mechanism',
      vec: [0, 0.84, 0, 0.54, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/openqodex.md',
      title: 'OpenQodex — 푸시 전 코드 그래프 리뷰어',
      kind: 'paper',
      topic: '개발 워크플로',
      role: 'limitation',
      vec: [0, 0.84, 0, 0, 0.54, 0, 0, 0],
    });

    const disc = discoverFusionClusters(db, { config: env.cfg, limit: 10 });
    assert.ok(disc.rejected_near_dup_pairs >= 1, 'should reject near-dup GPT-6 pair');
    assert.equal(disc.clusters.length, 1);
    const c = disc.clusters[0];
    assert.equal(c.member_count, 3);
    assert.equal(c.signal, 'cross_topic_bridge_nway');
    assert.equal(c.topics.length, 3);
    assert.equal(c.half_life_days, 60);
    assert.deepEqual(c.members.map((m) => m.path).sort(), [
      '10 노트/chrome-mcp.md',
      '10 노트/openqodex.md',
      '10 노트/ui-harness.md',
    ]);
  } finally {
    db.close();
  }
});

test('runFusionDiscovery invokes agy with verified args, logs external_audit, writes 6-section note + sentinel + bidirectional backlinks', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  const n1 = await seedNote(db, env.vault, { relPath: '10 노트/a.md', title: 'Alpha 관측기', topic: '웹 자동화·수집', kind: 'repo', vec: [0.84, 0.54, 0, 0, 0, 0, 0, 0] });
  const n2 = await seedNote(db, env.vault, { relPath: '10 노트/b.md', title: 'Beta 실행기', topic: '데스크톱·앱 자동화', kind: 'repo', vec: [0.84, 0, 0.54, 0, 0, 0, 0, 0] });
  const n3 = await seedNote(db, env.vault, { relPath: '10 노트/c.md', title: 'Gamma 검증기', topic: '개발 워크플로', kind: 'paper', vec: [0.84, 0, 0, 0.54, 0, 0, 0, 0] });
  db.close();

  const calls = [];
  const fakeExec = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return {
      stdout: JSON.stringify({
        structured_output: {
          title: '3-노트 통합 검증 파이프라인',
          thesis: '관측기, 실행기, 검증기를 단일 피드백 루프로 연결합니다.',
          role_matrix: [
            { path: n1.path, role: '관측기', contribution: '실행 중 DOM 및 네트워크 트레이스 수집' },
            { path: n2.path, role: '실행기', contribution: '시나리오 구동 및 UI 제어' },
            { path: n3.path, role: '검증기', contribution: '사전 코드 그래프 기반 회귀 탐지' },
          ],
          fusion_steps: [
            'Gamma 검증기로 영향 범위를 먼저 축소합니다.',
            'Beta 실행기에 필터링된 대상만 전달해 구동합니다.',
            'Alpha 관측기가 수집한 트레이스를 단일 체크리스트로 반환합니다.',
          ],
          tradeoffs: '초기 스키마 매핑 비용이 들지만 전체 테스트 실행 시간이 크게 단축됩니다.',
          mve: '단일 PR에서 필터 전/후 실행 시간과 결함 탐지율을 1회 측정합니다.',
          citations: [
            { path: n1.path, section: '동작 방식', quote: '핵심 메커니즘 설명입니다.' },
          ],
        },
      }),
    };
  };

  const res = await runFusionDiscovery({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    writeNotes: true,
    execFileImpl: fakeExec,
    now: () => new Date('2026-12-20T01:00:00.000Z'),
  });

  assert.equal(res.synthesized_count, 1);
  assert.equal(res.written_notes_count, 1);
  assert.equal(res.backlinks_updated_count, 3);
  assert.equal(res.errors.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'agy');
  const printIdx = calls[0].args.indexOf('--print');
  assert.ok(printIdx >= 0);
  assert.notEqual(calls[0].args[printIdx + 1], '--model');
  assert.ok(calls[0].args[printIdx + 1]?.includes('참여 노트 근거:'));
  assert.ok(calls[0].args.includes(DEFAULT_AGY_MODEL));
  assert.ok(calls[0].args.includes(DEFAULT_AGY_EFFORT));
  assert.ok(calls[0].args.includes('--json-schema'));
  assert.ok(calls[0].args.includes('--disable-slash-commands'));
  assert.ok(calls[0].args.includes('180s'));
  assert.equal(calls[0].opts.shell, false);

  const fusionNotePath = res.fusions[0].note_path;
  assert.ok(fusionNotePath.startsWith('30 아이디어/융합/fusion-'));
  const fusionMd = await readFile(path.join(env.vault, fusionNotePath), 'utf8');
  const parsedFusion = validateNote(fusionMd);
  assert.equal(parsedFusion.data.type, 'fusion-bridge');
  assert.equal(parsedFusion.data.member_count, 3);
  assert.equal(parsedFusion.data.generated_by, 'agy:gemini-4-neon-high');
  assert.match(fusionMd, /## 융합 핵심 가설/);
  assert.match(fusionMd, /## 참여 노트별 역할 분담/);
  assert.match(fusionMd, /## 구체적 융합 방법/);
  assert.match(fusionMd, /## 충돌·트레이드오프 및 한계/);
  assert.match(fusionMd, /## 즉시 검증 가능한 최소 실험 \(MVE\)/);
  assert.match(fusionMd, /<!-- synapse:provenance:start -->/);
  assert.match(fusionMd, /<!-- synapse:provenance:end -->/);
  assert.match(fusionMd, /## 사람 검토 메모 & 실험 결과/);

  // Bidirectional synapse_fusions backlink on every source note
  const expectedLink = `[[${fusionNotePath.replace(/\.md$/u, '')}]]`;
  for (const src of [n1, n2, n3]) {
    const updatedSrc = await readFile(path.join(env.vault, src.path), 'utf8');
    const parsedSrc = validateNote(updatedSrc);
    assert.deepEqual(parsedSrc.data.synapse_fusions, [expectedLink]);
    assert.ok(updatedSrc.includes('핵심 메커니즘 설명입니다.'));
  }

  // Audit log & guide fusion_counts
  const ro = openSynapseDb(env.dbPath, { readOnly: true });
  const audits = ro.prepare('SELECT provider, tier, fields, bytes FROM external_audit').all();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].provider, 'agy:gemini-4-neon-high');
  assert.equal(audits[0].tier, 'public');
  assert.ok(audits[0].bytes > 50);
  ro.close();

  const listed = listFusions({ config: env.cfg, stateRoot: env.state, status: 'active' });
  assert.equal(listed.fusions_total, 1);
  const guide = buildSynapseGuide({
    config: env.cfg,
    stateRoot: env.state,
    dbPath: env.dbPath,
    now: () => new Date('2026-12-20T01:30:00.000Z'),
  });
  assert.deepEqual(guide.fusion_counts, {
    total: 1,
    active: 1,
    pending_synthesis: 0,
    fresh: 1,
    aging: 0,
    stale: 0,
    needs_review: 0,
    evergreen: 0,
    archived: 0,
    archive_proposed: 0,
  });
});

test('runFusionDiscovery isolates local_only clusters with zero agy calls and degrades gracefully on 429 quota error', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  // local_only cluster (pairwise cos ~0.71)
  await seedNote(db, env.vault, { relPath: '10 노트/priv-a.md', title: 'Private Alpha', topic: '메모리·컨텍스트', kind: 'paper', localOnly: 1, vec: [0.84, 0.54, 0, 0, 0, 0, 0, 0] });
  await seedNote(db, env.vault, { relPath: '10 노트/priv-b.md', title: 'Private Beta', topic: '개발 워크플로', kind: 'paper', localOnly: 1, vec: [0.84, 0, 0.54, 0, 0, 0, 0, 0] });
  // public cluster that will hit 429 (pairwise cos ~0.71)
  await seedNote(db, env.vault, { relPath: '10 노트/pub-x.md', title: 'Public Xray', topic: '웹 자동화·수집', kind: 'repo', vec: [0, 0, 0, 0, 0.84, 0.54, 0, 0] });
  await seedNote(db, env.vault, { relPath: '10 노트/pub-y.md', title: 'Public Yoke', topic: '배포·운영', kind: 'repo', vec: [0, 0, 0, 0, 0.84, 0, 0.54, 0] });
  db.close();

  let agyCalls = 0;
  const fakeQuotaExec = async () => {
    agyCalls += 1;
    const err = new Error('RESOURCE_EXHAUSTED (code 429): quota reached');
    err.stderr = '429 quota exceeded';
    throw err;
  };

  const res = await runFusionDiscovery({
    config: env.cfg,
    stateRoot: env.state,
    apply: true,
    writeNotes: true,
    execFileImpl: fakeQuotaExec,
    now: () => new Date('2026-12-20T01:00:00.000Z'),
  });

  // Only the public cluster called agy; local_only used grounded_offline with ZERO cloud call.
  assert.equal(agyCalls, 1);
  assert.equal(res.synthesized_count, 1);
  assert.equal(res.pending_count, 1);
  assert.equal(res.errors.length, 0);

  const privRow = res.fusions.find((f) => f.local_only);
  assert.equal(privRow.synthesizer, 'grounded_offline');
  assert.equal(privRow.title, '(local_only)');
  assert.equal(privRow.half_life_days, 180);
  const pubRow = res.fusions.find((f) => !f.local_only);
  assert.equal(pubRow.status, 'pending_synthesis');
  assert.equal(pubRow.deferred_reason, 'quota_exhausted');
});

test('runFusionDiscovery enforces daily_cap and protects user-edited fusion notes from overwrite', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  await seedNote(db, env.vault, { relPath: '10 노트/d1.md', title: 'Delta One', topic: '웹 자동화·수집', vec: [1, 0, 0, 0, 0, 0, 0, 0] });
  await seedNote(db, env.vault, { relPath: '10 노트/d2.md', title: 'Delta Two', topic: '개발 워크플로', vec: [0.75, 0.66, 0, 0, 0, 0, 0, 0] });
  await seedNote(db, env.vault, { relPath: '10 노트/e1.md', title: 'Echo One', topic: '웹 자동화·수집', vec: [0, 0, 1, 0, 0, 0, 0, 0] });
  await seedNote(db, env.vault, { relPath: '10 노트/e2.md', title: 'Echo Two', topic: '배포·운영', vec: [0, 0, 0.75, 0.66, 0, 0, 0, 0] });
  db.close();

  const first = await runFusionDiscovery({
    config: env.cfg,
    stateRoot: env.state,
    dailyCap: 1,
    apply: true,
    writeNotes: true,
    noAgy: true,
    now: () => new Date('2026-12-20T01:00:00.000Z'),
  });
  assert.equal(first.synthesized_count, 1);
  assert.equal(first.deferred_by_daily_cap, 1);
  assert.equal(first.written_notes_count, 1);

  const writtenAbs = path.join(env.vault, first.fusions.find((f) => f.note_path).note_path);
  assert.ok(existsSync(writtenAbs));
  // Simulate human edit + reset status to draft so re-run attempts rewrite
  await writeFile(writtenAbs, (await readFile(writtenAbs, 'utf8')) + '\n사용자 메모\n', 'utf8');
  const rw = openSynapseDb(env.dbPath);
  rw.prepare(`UPDATE fusion SET status = 'draft' WHERE id = 1`).run();
  rw.close();

  const second = await runFusionDiscovery({
    config: env.cfg,
    stateRoot: env.state,
    dailyCap: 5,
    apply: true,
    writeNotes: true,
    noAgy: true,
    now: () => new Date('2026-12-20T02:00:00.000Z'),
  });
  assert.ok(second.errors.some((e) => e.code === 'destination_exists'));
  assert.ok((await readFile(writtenAbs, 'utf8')).includes('사용자 메모'));
});

test('DEFAULT_FUSION_CONFIG uses cluster_dedup_jaccard 0.50 and max_note_clusters 2', () => {
  assert.equal(DEFAULT_FUSION_CONFIG.cluster_dedup_jaccard, 0.50);
  assert.equal(DEFAULT_FUSION_CONFIG.max_note_clusters, 2);
});

test('discoverFusionClusters enforces max_note_clusters hub cap', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  try {
    // One hub paired with three orthogonal spokes (hub-spoke cos=0.65, spoke-spoke cos=0.4225 < 0.50).
    const hub = await seedNote(db, env.vault, {
      relPath: '10 노트/hub.md',
      title: 'Central Orchestrator',
      topic: '메모리·컨텍스트',
      vec: [1, 0, 0, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/spoke-a.md',
      title: 'Spoke Alpha',
      topic: '웹 자동화·수집',
      vec: [0.65, 0.76, 0, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/spoke-b.md',
      title: 'Spoke Bravo',
      topic: '개발 워크플로',
      vec: [0.65, 0, 0.76, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/spoke-c.md',
      title: 'Spoke Charlie',
      topic: '배포·운영',
      vec: [0.65, 0, 0, 0.76, 0, 0, 0, 0],
    });

    const capped = discoverFusionClusters(db, { config: env.cfg, limit: 10 });
    assert.equal(capped.clusters.length, 2, 'default hub cap of 2 should block 3rd cluster sharing hub');
    const hubCount = capped.clusters.filter((c) => c.members.some((m) => m.id === hub.id)).length;
    assert.equal(hubCount, 2);

    const cfgOne = structuredClone(env.cfg);
    cfgOne.synapse.fusion = { max_note_clusters: 1 };
    assert.equal(discoverFusionClusters(db, { config: cfgOne, limit: 10 }).clusters.length, 1);

    const cfgThree = structuredClone(env.cfg);
    cfgThree.synapse.fusion = { max_note_clusters: 3 };
    assert.equal(discoverFusionClusters(db, { config: cfgThree, limit: 10 }).clusters.length, 3);
  } finally {
    db.close();
  }
});

test('discoverFusionClusters collapses near-duplicate sibling notes into equivalence classes during cluster dedup', async (t) => {
  const env = await createFusionFixture(t);
  const db = openSynapseDb(env.dbPath);
  try {
    // Two 5-note clusters sharing 3 exact notes + 1 near-duplicate sibling pair (v1/v2).
    // Raw Jaccard = 3/7 (0.4286 < 0.50); canonical equivalence-class Jaccard = 4/6 (0.6667 >= 0.50).
    await seedNote(db, env.vault, {
      relPath: '10 노트/m1.md',
      title: 'Shared Skills Core',
      topic: '개발 워크플로',
      vec: [0.80, 0.60, 0, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/m2.md',
      title: 'Shared Discovery Catalog',
      topic: '조사·지식관리',
      vec: [0.80, 0, 0.60, 0, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/m3.md',
      title: 'Shared Deploy Ops',
      topic: '배포·운영',
      vec: [0.80, 0, 0, 0.60, 0, 0, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/sib-v1.md',
      title: 'AI Hero Skills — 에이전트 개발 절차를 재사용 가능한 규율로 만들기',
      topic: '에이전트 실행·관리',
      vec: [0.80, 0, 0, 0, 0.58, 0.15, 0, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/sib-v2.md',
      title: 'AI Hero Skills — 에이전트 개발 절차를 재사용 가능한 규율로 만들기',
      topic: '에이전트 실행·관리',
      vec: [0.80, 0, 0, 0, 0.59, 0.10, 0, 0],
    });
    // Distinct 5th-member candidates, each slightly aligned to its sibling and far from the other (cos < 0.50).
    await seedNote(db, env.vault, {
      relPath: '10 노트/tail-a.md',
      title: 'Harness Evaluator Alpha',
      topic: '평가·벤치마크',
      vec: [0.76, 0, 0, 0, 0.35, 0, 0.55, 0],
    });
    await seedNote(db, env.vault, {
      relPath: '10 노트/tail-b.md',
      title: 'Quality Reviewer Bravo',
      topic: '디자인·UI',
      vec: [0.74, 0, 0, 0, 0, 0.30, 0, 0.60],
    });

    const disc = discoverFusionClusters(db, { config: env.cfg, limit: 10 });
    assert.ok(disc.rejected_near_dup_pairs >= 1, 'should reject AI Hero Skills v1/v2 pair');
    assert.equal(disc.clusters.length, 1, 'sibling equivalence-class dedup should merge 4/5 overlap down to 1 cluster');
    assert.equal(disc.clusters[0].member_count, 5);
  } finally {
    db.close();
  }
});

test('synthesizeFusionWithAgy passes --print immediately followed by the grounded prompt string', async (t) => {
  const env = await createFusionFixture(t);
  const cluster = {
    cluster_signature: 'sha256:test-sig',
    mean_cos: 0.72,
    topics: ['웹 자동화·수집', '개발 워크플로'],
    local_only: false,
    members: [
      { id: 1, path: '10 노트/alpha.md', title: 'Alpha 관측기', kind: 'repo', primary_topic: '웹 자동화·수집', summary: '브라우저 상태를 수집합니다.', local_only: 0 },
      { id: 2, path: '10 노트/beta.md', title: 'Beta 검증기', kind: 'paper', primary_topic: '개발 워크플로', summary: '회귀 테스트를 검증합니다.', local_only: 0 },
    ],
  };
  const evidence = {
    shared_terms: ['관측', '검증'],
    shared_entities: [],
    members: [
      { note_id: 1, section: '동작 방식', role: 'method', excerpt: '브라우저 트레이스를 기록합니다.' },
      { note_id: 2, section: '한계', role: 'limitation', excerpt: '런타임 상태 누락을 확인합니다.' },
    ],
  };

  let captured = null;
  const fakeExec = async (bin, args, opts) => {
    captured = { bin, args, opts };
    return {
      stdout: JSON.stringify({
        structured_output: {
          title: '관측-검증 통합 파이프라인',
          thesis: 'Alpha 관측기와 Beta 검증기를 단일 피드백 루프로 연결합니다.',
          role_matrix: [
            { path: '10 노트/alpha.md', role: '관측기', contribution: '실행 트레이스 수집' },
            { path: '10 노트/beta.md', role: '검증기', contribution: '회귀 여부 점검' },
          ],
          fusion_steps: [
            'Alpha 관측기로 트레이스를 수집합니다.',
            'Beta 검증기로 누락 상태를 탐지합니다.',
            '결과를 단일 체크리스트로 요약합니다.',
          ],
          tradeoffs: '초기 연결 비용이 있지만 결함 탐지가 빨라집니다.',
          mve: '샘플 1건으로 전/후 탐지율을 비교합니다.',
          citations: [{ path: '10 노트/alpha.md', section: '동작 방식' }],
        },
      }),
    };
  };

  const res = await synthesizeFusionWithAgy(cluster, evidence, {
    config: env.cfg,
    stateRoot: env.state,
    execFileImpl: fakeExec,
  });

  assert.equal(res.outcome, 'synthesized');
  assert.ok(captured);
  assert.equal(captured.bin, 'agy');
  const printIdx = captured.args.indexOf('--print');
  assert.ok(printIdx >= 0, '--print flag must be present');
  assert.equal(printIdx, captured.args.length - 2, '--print and prompt must be the trailing arguments');
  assert.notEqual(captured.args[printIdx + 1], '--model');
  assert.equal(captured.args[printIdx + 1], captured.opts.prompt);
  assert.equal(captured.opts.input, captured.opts.prompt);
  assert.match(captured.args[printIdx + 1], /10 노트\/alpha\.md/);
  assert.match(captured.args[printIdx + 1], /10 노트\/beta\.md/);
});

test('updateFrontmatter and renderFusionNoteMarkdown do not emit YAML backslash line-wraps on long Korean wikilinks', () => {
  const longFusionPath = '30 아이디어/융합/fusion-42-에이전트-기반-웹-자동화-관측기와-코드-그래프-검증기를-결합한-장기-실행-파이프라인-설계-및-교차-주제-융합-아키텍처-브리지-노트-예시.md';
  const longWikilink = `[[${longFusionPath.replace(/\.md$/u, '')}]]`;
  assert.ok(longWikilink.length > 80, 'test wikilink must exceed 80 columns');

  const sourceMd = [
    '---',
    'title: "긴 한국어 위키링크 테스트 노트"',
    'primary_topic: "개발 워크플로"',
    '---',
    '# 본문',
    '',
    '테스트 본문입니다.',
    '',
  ].join('\n');

  const patched = updateFrontmatter(sourceMd, { synapse_fusions: [longWikilink] });
  assert.equal(patched.includes('\\\n'), false, 'updateFrontmatter must not emit YAML backslash line-wraps');
  assert.ok(patched.includes(longWikilink), 'long Korean wikilink must stay intact on a single line');
  assert.deepEqual(validateNote(patched).data.synapse_fusions, [longWikilink]);

  const longMemberPath = '10 노트/아주-긴-한국어-제목의-공개-참고-노트-에이전트-워크플로와-자동-검증-파이프라인-구축-사례-정리-및-교차-주제-메타데이터-연결-구조-분석-문서-예시.md';
  assert.ok(longMemberPath.length > 80, 'test member path must exceed 80 columns');

  const fusionMd = renderFusionNoteMarkdown({
    fusionId: 42,
    cluster: {
      cluster_signature: 'sha256:long-ko-test',
      signal: 'cross_topic_bridge_nway',
      member_count: 2,
      topics: ['웹 자동화·수집', '개발 워크플로'],
      score: 0.81,
      half_life_days: 60,
      local_only: false,
      mean_cos: 0.71,
      min_cos: 0.65,
      members: [
        { path: longMemberPath, body_hash: 'abcdef1234567890abcd', primary_topic: '웹 자동화·수집', kind: 'repo', title: '긴 제목 A', summary: '요약 A' },
        { path: '10 노트/두번째-공개-참고-노트.md', body_hash: '1234567890abcdef1234', primary_topic: '개발 워크플로', kind: 'paper', title: '긴 제목 B', summary: '요약 B' },
      ],
    },
    synthesis: {
      synthesizer: `agy:${DEFAULT_AGY_MODEL}`,
      reasoning_effort: DEFAULT_AGY_EFFORT,
      content: {
        title: '긴 경로 YAML 직렬화 검증',
        thesis: '긴 한국어 경로와 위키링크가 80컬럼에서 줄바꿈되지 않아야 합니다.',
        role_matrix: [
          { path: longMemberPath, role: '관측 계층', contribution: '실행 트레이스 수집' },
          { path: '10 노트/두번째-공개-참고-노트.md', role: '검증 계층', contribution: '회귀 탐지' },
        ],
        fusion_steps: [
          '첫 번째 단계를 수행합니다.',
          '두 번째 단계를 수행합니다.',
          '세 번째 단계를 수행합니다.',
        ],
        tradeoffs: '긴 경로는 가독성이 낮아지지만 파싱 무결성이 보장됩니다.',
        mve: '긴 한국어 위키링크가 포함된 노트를 왕복 파싱합니다.',
        citations: [{ path: longMemberPath, section: '동작 방식' }],
      },
    },
    todayKst: '2026-12-20',
    nextReviewDue: '2027-02-18',
  });

  assert.equal(fusionMd.includes('\\\n'), false, 'renderFusionNoteMarkdown must not emit YAML backslash line-wraps');
  assert.ok(fusionMd.includes(`path: ${longMemberPath}`) || fusionMd.includes(`path: "${longMemberPath}"`), 'long Korean source path must stay intact on a single line');
  assert.equal(validateNote(fusionMd).data.sources[0].path, longMemberPath);
});
