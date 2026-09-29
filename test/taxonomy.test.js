import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  compileTaxonomy,
  loadTaxonomy,
  normalizeTaxonomyFields,
  recordTaxonomyCandidates,
} from '../src/taxonomy.js';

const taxonomy = compileTaxonomy({
  version: 1,
  primary_domains: ['소프트웨어 공학', '인공지능', '프런트엔드 개발'],
  tags: {
    total_limit: 6,
    category_limit: 2,
    entries: [
      { name: '인공지능-에이전트', category: 'architecture', status: 'active', priority: 100, aliases: ['AI 에이전트'] },
      { name: 'mcp', category: 'interface', status: 'active', priority: 100, aliases: ['MCP'] },
      { name: '보안', category: 'quality', status: 'active', priority: 30, aliases: [] },
      { name: '접근성', category: 'quality', status: 'active', priority: 20, aliases: [] },
      { name: '관측성', category: 'quality', status: 'active', priority: 10, aliases: [] },
      { name: '모델-라우팅', category: 'architecture', status: 'provisional', priority: 1, aliases: ['LLM 라우팅'] },
    ],
  },
  topics: {
    suggested_min: 3,
    suggested_max: 5,
    hard_limit: 8,
    entries: [
      { name: 'ai-코딩-에이전트', domain: '소프트웨어 공학', status: 'active', priority: 100, aliases: ['AI 코딩 에이전트', '코딩 에이전트'] },
      { name: '웹-스크래핑', domain: '소프트웨어 공학', status: 'provisional', priority: 1, aliases: ['웹 스크래핑'] },
    ],
  },
  entities: {
    limit: 5,
    entries: [{ name: 'Claude Code', aliases: ['claude-code'] }],
  },
  properties: {
    license: [{ value: 'agpl-3.0', aliases: ['AGPL-3.0'] }],
    maturity: [{ value: 'deprecated', aliases: ['폐기'] }],
    platforms: [{ value: 'typescript', aliases: ['TypeScript'] }],
    deployment: [{ value: 'self-hosted', aliases: ['셀프호스팅'] }],
  },
  drop: [{ value: '개발-도구', aliases: ['개발 도구'] }],
});

test('taxonomy routes aliases into their canonical roles without duplicating metadata', () => {
  const result = normalizeTaxonomyFields({
    tags: ['AI 에이전트', 'MCP', 'Claude Code', 'AGPL-3.0', '셀프호스팅'],
    topics: ['코딩 에이전트', '개발 도구'],
    entities: ['claude-code'],
  }, { taxonomy, mode: 'generated', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields, {
    tags: ['인공지능-에이전트', 'mcp'],
    topics: ['ai-코딩-에이전트'],
    entities: ['Claude Code'],
    license: 'agpl-3.0',
    platforms: [],
    deployment: ['self-hosted'],
  });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.changes.some((change) => change.action === 'drop' && change.value === '개발 도구'), true);
});

test('generated unknown and provisional values become candidates instead of note metadata', () => {
  const result = normalizeTaxonomyFields({
    tags: ['LLM 라우팅', '처음 보는 태그'],
    topics: ['웹 스크래핑'],
  }, { taxonomy, mode: 'generated', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields.tags, []);
  assert.deepEqual(result.fields.topics, []);
  assert.deepEqual(result.candidates, [
    { field: 'tags', value: 'LLM 라우팅', proposed: '모델-라우팅', reason: 'provisional' },
    { field: 'tags', value: '처음 보는 태그', proposed: null, reason: 'unknown' },
    { field: 'topics', value: '웹 스크래핑', proposed: '웹-스크래핑', reason: 'provisional' },
  ]);
});

test('legacy unknown values stay in place and are reported as unresolved', () => {
  const result = normalizeTaxonomyFields({
    tags: ['처음 보는 태그'],
    topics: ['한 번뿐인 주제'],
  }, { taxonomy, mode: 'legacy', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields.tags, ['처음 보는 태그']);
  assert.deepEqual(result.fields.topics, ['한 번뿐인 주제']);
  assert.deepEqual(result.unresolved, [
    { field: 'tags', value: '처음 보는 태그', reason: 'unknown' },
    { field: 'topics', value: '한 번뿐인 주제', reason: 'unknown' },
  ]);
});

test('legacy unresolved values are exempt from canonical tag limits', () => {
  const result = normalizeTaxonomyFields({
    tags: ['미해결-a', '미해결-b', '미해결-c', '보안', '접근성', '관측성'],
    topics: [],
  }, { taxonomy, mode: 'legacy', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields.tags, ['보안', '접근성', '미해결-a', '미해결-b', '미해결-c']);
  assert.equal(result.unresolved.length, 3);
});

test('category limits keep the strongest body evidence before registry priority', () => {
  const result = normalizeTaxonomyFields({
    tags: ['보안', '접근성', '관측성'],
    topics: [],
  }, {
    taxonomy,
    mode: 'generated',
    primaryDomain: '소프트웨어 공학',
    evidence: '관측성 관측성 보안',
  });

  assert.deepEqual(result.fields.tags, ['보안', '관측성']);
  assert.equal(result.changes.some((change) => (
    change.action === 'limit' && change.value === '접근성'
  )), true);
});

test('an active topic outside the primary domain is reported instead of emitted', () => {
  const result = normalizeTaxonomyFields({
    tags: [],
    topics: ['AI 코딩 에이전트'],
  }, { taxonomy, mode: 'generated', primaryDomain: '인공지능' });

  assert.deepEqual(result.fields.topics, []);
  assert.deepEqual(result.candidates, [{
    field: 'topics', value: 'AI 코딩 에이전트', proposed: 'ai-코딩-에이전트', reason: 'wrong_domain',
  }]);
});

test('the checked-in registry drives representative production aliases', async () => {
  const production = await loadTaxonomy();
  assert.deepEqual([...production.primaryDomains], ['소프트웨어 공학', '인공지능', '프런트엔드 개발']);
  assert.equal(production.tags.entries.filter(({ status }) => status === 'active').length, 87);
  assert.equal(production.tags.entries.filter(({ status }) => status === 'provisional').length, 2);
  assert.equal(production.topics.entries.filter(({ status }) => status === 'active').length, 31);
  const result = normalizeTaxonomyFields({
    tags: ['AI 에이전트', 'MCP', 'Claude Code', 'AGPL-3.0', '셀프호스팅'],
    topics: ['코딩 에이전트'],
  }, { taxonomy: production, mode: 'generated', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields.tags, ['ai-agent', 'mcp']);
  assert.deepEqual(result.fields.topics, ['ai-coding-agent']);
  assert.deepEqual(result.fields.entities, ['Claude Code']);
  assert.equal(result.fields.license, 'agpl-3.0');
  assert.deepEqual(result.fields.deployment, ['self-hosted']);
});

test('candidate evidence becomes reviewable only after two distinct notes', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'taxonomy-candidates-'));
  const candidates = [{ field: 'tags', value: '새 태그', proposed: null, reason: 'unknown' }];
  const first = new Date('2026-09-11T00:00:00.000Z');
  const second = new Date('2026-09-12T00:00:00.000Z');

  await recordTaxonomyCandidates(stateRoot, '10 노트/a.md', candidates, { now: () => first });
  await recordTaxonomyCandidates(stateRoot, '10 노트/a.md', candidates, { now: () => second });
  await recordTaxonomyCandidates(stateRoot, '10 노트/b.md', candidates, { now: () => second });

  const report = JSON.parse(await readFile(path.join(stateRoot, 'taxonomy-candidates.json'), 'utf8'));
  assert.deepEqual(report.candidates, [{
    field: 'tags',
    value: '새-태그',
    proposed: null,
    reason: 'unknown',
    notes: ['10 노트/a.md', '10 노트/b.md'],
    first_seen_at: first.toISOString(),
    last_seen_at: second.toISOString(),
    ready_for_review: true,
  }]);
});

test('legacy normalization keeps conflicting license values instead of crashing', async () => {
  const registry = await loadTaxonomy();
  const result = normalizeTaxonomyFields({
    tags: ['오픈소스', 'AGPL-3.0'],
    license: 'mit',
  }, { taxonomy: registry, mode: 'legacy', primaryDomain: '소프트웨어 공학' });

  assert.deepEqual(result.fields.tags, ['AGPL-3.0']);
  assert.equal(result.fields.license, 'open-source');
  assert.deepEqual(result.unresolved, [
    { field: 'tags', value: 'AGPL-3.0', reason: 'property_conflict' },
    { field: 'license', value: 'mit', reason: 'property_conflict' },
  ]);
});
