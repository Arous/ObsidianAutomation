import test from 'node:test';
import assert from 'node:assert/strict';

import * as classifier from '../src/classifier.js';
import { loadTaxonomy } from '../src/taxonomy.js';

function result(confidence, domain = '개발') {
  return {
    title: 'Node.js 스트림 정리',
    summary: '스트림의 핵심을 정리한 노트',
    note_type: 'reference',
    primary_domain: domain,
    domains: [domain],
    topics: ['Node.js'],
    tags: ['개발'],
    folder_segments: [domain, 'JavaScript'],
    related_notes: ['[[개발/기존 노트]]'],
    confidence,
    reason: '기존 개발 분류와 일치함',
  };
}

test('existing and new categories use 0.60 and 0.80 confidence thresholds', () => {
  assert.equal(classifier.decideClassification(result(0.60), { existingDomains: new Set(['개발']) }).action, 'apply');
  assert.equal(classifier.decideClassification(result(0.59), { existingDomains: new Set(['개발']) }).action, 'review');
  assert.equal(classifier.decideClassification(result(0.79), {
    existingDomains: new Set(['개발']), folderExists: false,
  }).action, 'review');
  assert.equal(classifier.decideClassification(result(0.80, '천문학'), { existingDomains: new Set(['개발']) }).action, 'apply');
  assert.equal(classifier.decideClassification(result(0.79, '천문학'), { existingDomains: new Set(['개발']) }).action, 'review');
});

test('classification output accepts at most five whitelisted related-note links', () => {
  const normalized = classifier.normalizeClassification(result(0.9), {
    candidateLinks: new Set(['[[개발/기존 노트]]']),
  });
  assert.deepEqual(normalized.related_notes, ['[[개발/기존 노트]]']);

  assert.throws(
    () => classifier.normalizeClassification({ ...result(0.9), related_notes: ['[[환각 노트]]'] }, {
      candidateLinks: new Set(['[[개발/기존 노트]]']),
    }),
    { code: 'malformed_ai_response' },
  );
});

test('classification output rejects folders deeper than two levels below the notes root', () => {
  assert.throws(
    () => classifier.normalizeClassification({
      ...result(0.9), folder_segments: ['개발', 'JavaScript', 'Node.js'],
    }, { candidateLinks: new Set(['[[개발/기존 노트]]']) }),
    { code: 'malformed_ai_response' },
  );
});

test('every domain is safe to use as a create-only Base filename', () => {
  assert.throws(
    () => classifier.normalizeClassification({
      ...result(0.9), domains: ['개발', '../탈출'],
    }, { candidateLinks: new Set(['[[개발/기존 노트]]']) }),
    { code: 'malformed_ai_response' },
  );
  const longDomain = '가'.repeat(84);
  assert.throws(
    () => classifier.normalizeClassification({
      ...result(0.9, longDomain), related_notes: [],
    }),
    { code: 'malformed_ai_response' },
  );
  assert.throws(
    () => classifier.normalizeClassification({ ...result(0.9), title: 'C#: 소개' }, {
      candidateLinks: new Set(['[[개발/기존 노트]]']),
    }),
    { code: 'malformed_ai_response' },
  );
});

test('candidate selection exposes only the top twenty notes by vocabulary overlap', () => {
  const notes = Array.from({ length: 25 }, (_, index) => ({
    path: `10 노트/개발/${index}.md`,
    link: `[[개발/${index}]]`,
    text: `${'스트림 '.repeat(index + 1)}기타`,
  }));
  const selected = classifier.selectCandidates('Node 스트림 처리', notes);
  assert.equal(selected.length, 20);
  assert.equal(selected[0].path, '10 노트/개발/24.md');
  assert.equal(selected.at(-1).path, '10 노트/개발/5.md');
});

test('local-only frontmatter or a configured folder bypasses cloud classification', () => {
  assert.equal(classifier.isLocalOnly('00 수집함/a.md', { local_only: true }, []), true);
  assert.equal(classifier.isLocalOnly('00 수집함/비공개/a.md', {}, ['00 수집함/비공개']), true);
  assert.equal(classifier.isLocalOnly('00 수집함/Private/a.md', {}, ['00 수집함/private']), true);
  assert.equal(classifier.isLocalOnly(
    '00 수집함/비공개/a.md'.normalize('NFD'), {}, ['00 수집함/비공개'],
  ), true);
  assert.equal(classifier.isLocalOnly('00 수집함/공개/a.md', {}, ['00 수집함/비공개']), false);
});

test('the third consecutive provider failure changes retry into review', () => {
  assert.deepEqual(classifier.nextFailure(0), { attempts: 1, action: 'retry' });
  assert.deepEqual(classifier.nextFailure(1), { attempts: 2, action: 'retry' });
  assert.deepEqual(classifier.nextFailure(2), { attempts: 3, action: 'review' });
});

test('taxonomy validation canonicalizes metadata and rejects uncontrolled domains', async () => {
  const taxonomy = await loadTaxonomy();
  const controlled = {
    ...result(0.9, '소프트웨어 공학'),
    domains: ['소프트웨어 공학', '인공지능'],
    topics: ['코딩 에이전트', '처음 보는 주제'],
    tags: ['AI 에이전트', 'MCP', 'Claude Code', '셀프호스팅', '처음 보는 태그'],
    entities: [],
    folder_segments: ['소프트웨어 공학', '개발 도구'],
    related_notes: [],
  };
  const normalized = classifier.normalizeClassification(controlled, {
    taxonomy,
    sourceText: 'AI 코딩 에이전트와 MCP를 셀프호스팅한다.',
  });

  assert.deepEqual(normalized.domains, ['소프트웨어 공학', '인공지능']);
  assert.deepEqual(normalized.tags, ['ai-agent', 'mcp']);
  assert.deepEqual(normalized.topics, ['ai-coding-agent']);
  assert.deepEqual(normalized.entities, ['Claude Code']);
  assert.deepEqual(normalized.deployment, ['self-hosted']);
  assert.deepEqual(normalized.taxonomy_candidates, [
    { field: 'tags', value: '처음 보는 태그', proposed: null, reason: 'unknown' },
    { field: 'topics', value: '처음 보는 주제', proposed: null, reason: 'unknown' },
  ]);

  assert.throws(() => classifier.normalizeClassification({
    ...controlled,
    primary_domain: '기술',
    domains: ['기술'],
    folder_segments: ['기술'],
  }, { taxonomy }), { code: 'malformed_ai_response' });
  assert.throws(() => classifier.normalizeClassification({
    ...controlled,
    domains: ['소프트웨어 공학', '인공지능', '프런트엔드 개발'],
  }, { taxonomy }), { code: 'malformed_ai_response' });
});

test('taxonomy removes tag and topic values duplicated by domains or folders', async () => {
  const taxonomy = await loadTaxonomy();
  const normalized = classifier.normalizeClassification({
    ...result(0.9, '프런트엔드 개발'),
    domains: ['프런트엔드 개발'],
    topics: ['CSS 애니메이션'],
    tags: ['프런트엔드 개발'],
    folder_segments: ['프런트엔드 개발', 'CSS 애니메이션'],
    related_notes: [],
  }, { taxonomy });

  assert.deepEqual(normalized.tags, []);
  assert.deepEqual(normalized.topics, []);
  assert.equal(normalized.taxonomy_changes.filter(({ action }) => action === 'duplicate').length, 2);
});
