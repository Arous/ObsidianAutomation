import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeClassification } from '../src/classifier.js';
import { loadTaxonomy } from '../src/taxonomy.js';

const taxonomy = await loadTaxonomy();
const value = { primary_topic: '개발 워크플로', secondary_topics: ['에이전트 실행·관리'], summary: '개발 작업과 에이전트 조율', resource_form: '도구', taxonomy_version: 'subject-v2' };

test('classifier returns only the subject contract, never a model-selected title or path', () => {
  const result = normalizeClassification({ ...value, title: '대체 제목', folder_segments: ['임의'], filename: '다른 이름.md' }, { taxonomy });
  assert.deepEqual(result, value);
});

test('classifier accepts three or more secondary topics without truncation', () => {
  const secondary_topics = ['에이전트 실행·관리', '게임 개발', '디자인·UI'];
  assert.deepEqual(normalizeClassification({ ...value, secondary_topics, resource_form: null }, { taxonomy }).secondary_topics, secondary_topics);
});

test('classifier rejects duplicate, unknown, and revision-mismatched decisions', () => {
  for (const patch of [
    { secondary_topics: ['게임 개발', '게임 개발'] },
    { secondary_topics: ['개발 워크플로'] },
    { primary_topic: '임의 주제' }, { resource_form: '임의 형식' },
    { taxonomy_version: 'subject-v1' },
  ]) assert.throws(() => normalizeClassification({ ...value, ...patch }, { taxonomy }), { code: 'malformed_ai_response' });
});

