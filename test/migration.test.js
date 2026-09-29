import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

import { parseNote } from '../src/note.js';
import { compileExtraDrops, loadTaxonomy } from '../src/taxonomy.js';
import {
  addExternalPreviews,
  applyConsolidation,
  applyVaultMigration,
  planConsolidation,
  planLegacyNote,
  planVaultMigration,
  repairInvalidFrontmatter,
  writeMigrationReport,
} from '../src/migration.js';
import { restoreTransaction } from '../src/vault.js';

function markdown(data, body = '# 본문\n') {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body}`;
}

test('metadata repair quotes a colon-bearing source_title and preserves every body byte', () => {
  const body = '# 제목\n\n본문  \n[[링크]]\n';
  const original = `---\nsource: https://example.com\nsource_title: Harness: Multi-Day Agents\ngenerated_by: arous-obsidian\ndiagrams: []\n---\n${body}`;

  const repaired = repairInvalidFrontmatter(original);

  assert.equal(repaired.status, 'repaired');
  assert.equal(parseNote(repaired.text).data.source_title, 'Harness: Multi-Day Agents');
  assert.equal(parseNote(repaired.text).body, body);
  assert.equal(repaired.text.replace('source_title: "Harness: Multi-Day Agents"', 'source_title: Harness: Multi-Day Agents'), original);
});

test('metadata repair refuses malformed YAML outside the proven source_title pattern', () => {
  const original = '---\ntags: [broken\n---\n# 본문\n';
  const result = repairInvalidFrontmatter(original);
  assert.deepEqual(result, { status: 'unrepairable', text: original, error: 'invalid_yaml' });
});

test('legacy normalization uses the folder domain and preserves body-owned metadata', async () => {
  const taxonomy = await loadTaxonomy();
  const body = '# 원문\n\n한 칸도 바꾸면 안 됩니다.  \n';
  const original = markdown({
    title: '예시',
    primary_domain: '기술',
    domains: ['기술', '소프트웨어 공학', '개발 도구', '인공지능'],
    tags: ['AI 에이전트', 'MCP', 'Claude Code', '오픈소스', '미해결 태그'],
    topics: ['코딩 에이전트', '개발 도구', '미해결 주제'],
    updated: '2026-08-20',
    classified_at: '2026-08-20T10:00:00.000Z',
    content_hash: 'body-hash',
    custom: 'keep',
  }, body);

  const plan = planLegacyNote({
    relativePath: '10 노트/소프트웨어 공학/개발 도구/예시.md',
    text: original,
    notesRoot: '10 노트',
    taxonomy,
  });

  assert.equal(plan.status, 'change');
  assert.deepEqual(plan.after.primary_domain, '소프트웨어 공학');
  assert.deepEqual(plan.after.domains, ['소프트웨어 공학', '인공지능']);
  assert.deepEqual(plan.after.tags, ['ai-agent', 'mcp', '미해결 태그']);
  assert.deepEqual(plan.after.topics, ['ai-coding-agent', '미해결 주제']);
  assert.deepEqual(plan.after.entities, ['Claude Code']);
  assert.equal(plan.after.license, 'open-source');
  assert.equal(plan.after.updated, '2026-08-20');
  assert.equal(plan.after.classified_at, '2026-08-20T10:00:00.000Z');
  assert.equal(plan.after.content_hash, 'body-hash');
  assert.equal(plan.after.custom, 'keep');
  assert.equal(parseNote(plan.text).body, body);
  assert.deepEqual(plan.unresolved.map(({ value }) => value), ['미해결 태그', '미해결 주제']);
});

test('a deprecated migration target is normalized and locked without invented AI fields', async () => {
  const taxonomy = await loadTaxonomy();
  const relativePath = '10 노트/소프트웨어 공학/개발 도구/tm-issue — 현재 동작 분석.md';
  const original = markdown({
    title: 'tm-issue — 현재 동작 분석',
    aliases: ['tm-issue'],
    tags: ['개발 도구', 'AI 코딩 에이전트'],
    artifact: 'keep.html',
  });

  const plan = planLegacyNote({
    relativePath,
    text: original,
    notesRoot: '10 노트',
    taxonomy,
    deprecatedPaths: new Set([relativePath]),
  });

  assert.equal(plan.after.maturity, 'deprecated');
  assert.equal(plan.after.classification_locked, true);
  assert.equal(plan.after.primary_domain, '소프트웨어 공학');
  assert.deepEqual(plan.after.domains, ['소프트웨어 공학']);
  assert.deepEqual(plan.after.topics, ['ai-coding-agent']);
  assert.equal(plan.after.summary, undefined);
  assert.equal(plan.after.artifact, 'keep.html');
});

test('locked notes are reported without mutation', async () => {
  const taxonomy = await loadTaxonomy();
  const original = markdown({ classification_locked: true, tags: ['AI 에이전트'] });
  const plan = planLegacyNote({
    relativePath: '10 노트/소프트웨어 공학/locked.md',
    text: original,
    notesRoot: '10 노트',
    taxonomy,
  });
  assert.deepEqual(plan, { status: 'locked', path: '10 노트/소프트웨어 공학/locked.md' });
});

test('taxonomy and metadata plans change only their owned fields', async () => {
  const taxonomy = await loadTaxonomy();
  const original = markdown({
    primary_domain: '기술',
    domains: ['기술', '소프트웨어 공학', '개발 도구'],
    tags: ['AI 에이전트'],
    topics: [],
  });
  const input = {
    relativePath: '10 노트/소프트웨어 공학/개발 도구/a.md',
    text: original,
    notesRoot: '10 노트',
    taxonomy,
  };

  const taxonomyPlan = planLegacyNote({ ...input, kind: 'taxonomy' });
  assert.equal(taxonomyPlan.after.primary_domain, '기술');
  assert.deepEqual(taxonomyPlan.after.domains, ['기술', '소프트웨어 공학', '개발 도구']);
  assert.deepEqual(taxonomyPlan.after.tags, ['ai-agent']);

  const metadataPlan = planLegacyNote({ ...input, kind: 'metadata' });
  assert.equal(metadataPlan.after.primary_domain, '소프트웨어 공학');
  assert.deepEqual(metadataPlan.after.domains, ['소프트웨어 공학']);
  assert.deepEqual(metadataPlan.after.tags, ['AI 에이전트']);
});

test('vault dry-run inventories changes and writes body-free Markdown and JSON reports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-migration-'));
  const reportsRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-reports-'));
  for (const directory of [
    '10 노트/소프트웨어 공학/개발 도구',
    '90 검토/로컬 전용',
    '95 베이스',
  ]) await mkdir(path.join(root, directory), { recursive: true });
  const managedPath = '10 노트/소프트웨어 공학/개발 도구/a.md';
  const managed = markdown({
    primary_domain: '기술', domains: ['기술', '개발 도구'], tags: ['AI 에이전트'], topics: ['고유 주제'],
  }, '# 절대 보고서에 넣지 않을 비밀 본문\n');
  await writeFile(path.join(root, managedPath), managed);
  const reviewPath = '90 검토/로컬 전용/broken.md';
  const invalid = '---\nsource_title: Harness: Multi-Day Agents\ngenerated_by: arous-obsidian\ndiagrams: []\n---\n# 민감한 로컬 본문\n';
  await writeFile(path.join(root, reviewPath), invalid);
  await writeFile(path.join(root, '95 베이스/기술.base'), 'views: []\n');
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = {
    deprecated_notes: [],
    external_local_only_notes: [reviewPath],
    obsolete_bases: ['기술.base'],
  };
  const config = {
    vault_path: root,
    paths: { notes: '10 노트', review: '90 검토', bases: '95 베이스' },
  };

  const taxonomyReport = await planVaultMigration({ config, taxonomy, kind: 'taxonomy', now: () => new Date('2026-09-11T00:00:00.000Z') });
  assert.equal(taxonomyReport.summary.scanned, 1);
  assert.equal(taxonomyReport.summary.changed, 1);
  assert.equal(taxonomyReport.summary.unresolved, 1);
  assert.equal(await readFile(path.join(root, managedPath), 'utf8'), managed);

  const metadataReport = await planVaultMigration({ config, taxonomy, kind: 'metadata', now: () => new Date('2026-09-11T00:00:00.000Z') });
  assert.equal(metadataReport.notes.find(({ path: value }) => value === reviewPath).status, 'repair');
  assert.deepEqual(metadataReport.base_deletions, ['95 베이스/기술.base']);
  assert.equal(await readFile(path.join(root, reviewPath), 'utf8'), invalid);

  const output = await writeMigrationReport(taxonomyReport, { reportsRoot });
  await access(output.markdown);
  await access(output.json);
  const rendered = `${await readFile(output.markdown, 'utf8')}\n${await readFile(output.json, 'utf8')}`;
  assert.equal(rendered.includes('절대 보고서에 넣지 않을 비밀 본문'), false);
  assert.equal(rendered.includes('민감한 로컬 본문'), false);
  assert.match(rendered, /고유 주제/u);
});

test('external previews use OpenAI for only the exact approved repaired paths without writing the vault', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-external-preview-'));
  for (const directory of ['00 수집함', '10 노트/소프트웨어 공학/개발 도구', '90 검토/로컬 전용', '95 베이스']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  const relativePath = '90 검토/로컬 전용/approved.md';
  const invalid = '---\nsource_title: Harness: Multi-Day Agents\ngenerated_by: arous-obsidian\ndiagrams: []\n---\n# 로컬 본문\n';
  await writeFile(path.join(root, relativePath), invalid);
  await writeFile(path.join(root, '10 노트/소프트웨어 공학/개발 도구/private.md'), markdown({
    title: '절대 노출 금지', summary: '비공개 요약', domains: ['소프트웨어 공학'], local_only: true,
  }, '# 로컬 본문과 같은 어휘\n'));
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = { external_local_only_notes: [relativePath], deprecated_notes: [], obsolete_bases: [] };
  const config = {
    vault_name: 'dev',
    vault_path: root,
    paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토', bases: '95 베이스' },
    max_note_bytes: 102_400,
    max_folder_depth: 2,
    confidence: { existing: 0.60, new_category: 0.80 },
    local_only_folders: [],
    taxonomy: { enabled: true },
    providers: {
      primary: 'local',
      fallback: 'local',
      openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-test', api_key: 'secret' },
      local: { base_url: 'http://127.0.0.1:8888/v1', model: 'local-test' },
    },
  };
  const report = await planVaultMigration({ config, taxonomy, kind: 'metadata' });
  let calls = 0;
  await addExternalPreviews(report, {
    config,
    taxonomy,
    stateRoot: path.join(root, '.state'),
    complete: async (request) => {
      calls += 1;
      assert.equal(request.localOnly, false);
      assert.equal(request.providers.primary, 'openai');
      assert.equal(request.providers.fallback, null);
      assert.equal(request.messages.some(({ content }) => content.includes('절대 노출 금지')), false);
      return {
        provider: 'openai',
        model: 'gpt-test',
        value: {
          title: 'Harness', summary: '요약', note_type: 'reference',
          primary_domain: '소프트웨어 공학', domains: ['소프트웨어 공학'],
          topics: ['AI 코딩 에이전트'], tags: ['AI 에이전트'], entities: [],
          platforms: [], deployment: [], folder_segments: ['소프트웨어 공학', '개발 도구'],
          related_notes: [], confidence: 0.9, reason: '근거',
        },
      };
    },
  });

  assert.equal(calls, 1);
  assert.equal(report.summary.external_previews, 1);
  assert.equal(report.summary.external_preview_successes, 1);
  assert.equal(report.summary.external_preview_failures, 0);
  assert.equal(report.notes.find(({ path: value }) => value === relativePath).external_preview.status, 'dry-run');
  assert.equal(await readFile(path.join(root, relativePath), 'utf8'), invalid);

  report.notes.find(({ requires_external_classification }) => requires_external_classification).path =
    '90 검토/로컬 전용/not-approved.md';
  await assert.rejects(addExternalPreviews(report, {
    config, taxonomy, stateRoot: path.join(root, '.state'), complete: async () => { throw new Error('must not call'); },
  }), { code: 'external_preview_scope' });
});

test('external preview failures are counted separately from attempts', async () => {
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = { external_local_only_notes: ['90 검토/로컬 전용/approved.md'] };
  const report = {
    kind: 'metadata',
    dry_run: true,
    summary: {},
    notes: [{ path: '90 검토/로컬 전용/approved.md', text: 'repaired', requires_external_classification: true }],
  };

  await addExternalPreviews(report, {
    config: { providers: { openai: { model: 'gpt-test' } } },
    taxonomy,
    stateRoot: '/unused',
    process: async () => ({ status: 'retry', error: 'provider_not_configured' }),
  });

  assert.equal(report.summary.external_previews, 1);
  assert.equal(report.summary.external_preview_successes, 0);
  assert.equal(report.summary.external_preview_failures, 1);
});

test('taxonomy apply normalizes managed notes in one restorable transaction', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-taxonomy-apply-'));
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-taxonomy-state-'));
  for (const directory of ['10 노트/소프트웨어 공학/개발 도구']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  const body = '# 본문\n\n정규화가 본문을 건드리지 않아야 합니다.\n';
  const managedPath = '10 노트/소프트웨어 공학/개발 도구/a.md';
  const managed = markdown({
    title: '예시',
    tags: ['AI 에이전트', 'MCP', 'Claude Code', '미해결 태그'],
    topics: ['Model Context Protocol'],
  }, body);
  await writeFile(path.join(root, managedPath), managed);
  const lockedPath = '10 노트/소프트웨어 공학/개발 도구/locked.md';
  await writeFile(path.join(root, lockedPath), markdown({
    title: '잠금',
    tags: ['AI 에이전트'],
    classification_locked: true,
  }));
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = { deprecated_notes: [], external_local_only_notes: [], obsolete_bases: [] };
  const config = { vault_path: root, paths: { notes: '10 노트' } };

  const result = await applyVaultMigration({ config, taxonomy, stateRoot });

  assert.equal(result.applied, true);
  assert.equal(result.changed, 1);
  assert.equal(result.locked, 1);
  const applied = markdown({
    title: '예시',
    tags: ['ai-agent', 'mcp', '미해결 태그'],
    topics: [],
    entities: ['Claude Code'],
  }, body);
  assert.equal(await readFile(path.join(root, managedPath), 'utf8'), applied);
  assert.equal(await readFile(path.join(root, lockedPath), 'utf8'), markdown({
    title: '잠금',
    tags: ['AI 에이전트'],
    classification_locked: true,
  }));

  await restoreTransaction({ vaultRoot: root, stateRoot, transactionId: result.transaction_id });
  assert.equal(await readFile(path.join(root, managedPath), 'utf8'), managed);
});

test('taxonomy apply without changes writes nothing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-taxonomy-clean-'));
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-taxonomy-clean-state-'));
  await mkdir(path.join(root, '10 노트/소프트웨어 공학/개발 도구'), { recursive: true });
  const managedPath = '10 노트/소프트웨어 공학/개발 도구/a.md';
  const original = markdown({ tags: ['ai-agent'], topics: [] });
  await writeFile(path.join(root, managedPath), original);
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = { deprecated_notes: [], external_local_only_notes: [], obsolete_bases: [] };
  const config = { vault_path: root, paths: { notes: '10 노트' } };

  const result = await applyVaultMigration({ config, taxonomy, stateRoot });

  assert.deepEqual(result, { applied: false, transaction_id: null, scanned: 1, changed: 0, locked: 0, unrepairable: 0 });
  assert.equal(await readFile(path.join(root, managedPath), 'utf8'), original);
});

test('consolidation normalizes notes and review, drops approved one-offs, and skips locked or valueless notes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-consolidate-'));
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-consolidate-state-'));
  for (const directory of ['10 노트/소프트웨어 공학/개발 도구', '10 노트/인공지능/AI 영상 생성', '90 검토/로컬 전용']) {
    await mkdir(path.join(root, directory), { recursive: true });
  }
  const body = '# 본문\n';
  const managedPath = '10 노트/소프트웨어 공학/개발 도구/a.md';
  const managed = markdown({ title: '예시', tags: ['AI 에이전트', '임시-태그'], topics: [] }, body);
  await writeFile(path.join(root, managedPath), managed);
  const mismatchPath = '10 노트/인공지능/AI 영상 생성/b.md';
  await writeFile(path.join(root, mismatchPath), markdown({
    title: '불일치', primary_domain: '소프트웨어 공학', topics: ['AI 코딩 에이전트'], tags: [],
  }, body));
  const lockedPath = '10 노트/소프트웨어 공학/개발 도구/locked.md';
  const locked = markdown({ tags: ['AI 에이전트'], classification_locked: true });
  await writeFile(path.join(root, lockedPath), locked);
  const reviewPath = '90 검토/로컬 전용/c.md';
  const reviewNote = markdown({ tags: ['MCP'] });
  await writeFile(path.join(root, reviewPath), reviewNote);
  const emptyPath = '10 노트/소프트웨어 공학/개발 도구/empty.md';
  await writeFile(path.join(root, emptyPath), markdown({ title: '빈 것' }));
  const taxonomy = await loadTaxonomy();
  taxonomy.migration = { deprecated_notes: [], external_local_only_notes: [], obsolete_bases: [] };
  const config = { vault_path: root, paths: { notes: '10 노트', review: '90 검토' } };
  const extraDrops = compileExtraDrops(['임시-태그']);

  const report = await planConsolidation({ config, taxonomy, extraDrops });
  assert.equal(report.summary.scanned, 5);
  assert.equal(report.summary.changed, 2);
  assert.equal(report.summary.locked, 1);
  assert.equal(report.summary.no_values, 1);
  const changed = report.notes.find(({ path: value }) => value === managedPath);
  assert.deepEqual(changed.after.tags, ['ai-agent']);
  assert.deepEqual(
    changed.changes.filter(({ action }) => action === 'drop'),
    [{ action: 'drop', field: 'tags', value: '임시-태그' }],
  );
  const mismatch = report.notes.find(({ path: value }) => value === mismatchPath);
  assert.deepEqual(mismatch.after.topics, ['ai-coding-agent']);

  assert.equal(report.summary.domain_unknown, 1);
  assert.equal(report.notes.find(({ path: value }) => value === reviewPath).status, 'domain_unknown');

  const result = await applyConsolidation({ config, taxonomy, stateRoot, extraDrops });
  assert.equal(result.applied, true);
  assert.equal(result.changed, 2);
  assert.equal(result.domain_unknown, 1);
  assert.match(await readFile(path.join(root, managedPath), 'utf8'), /ai-agent/);
  assert.equal(await readFile(path.join(root, reviewPath), 'utf8'), reviewNote);
  assert.equal(await readFile(path.join(root, lockedPath), 'utf8'), locked);

  await restoreTransaction({ vaultRoot: root, stateRoot, transactionId: result.transaction_id });
  assert.equal(await readFile(path.join(root, managedPath), 'utf8'), managed);
});
