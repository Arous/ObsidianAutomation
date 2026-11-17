import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import YAML from 'yaml';
import { compileTaxonomy, loadTaxonomy, taxonomyPrompt, validateSubjectFields } from '../src/taxonomy.js';

const raw = YAML.parse(await readFile(new URL('../config/taxonomy.yaml', import.meta.url), 'utf8'));
const fields = { primary_topic: '개발 워크플로', secondary_topics: [], summary: '개발 절차 자동화', resource_form: null, taxonomy_version: 'subject-v2' };

test('registry provides the approved 20 distinct subjects and revised model boundary', async () => {
  const taxonomy = await loadTaxonomy();
  assert.equal(taxonomy.version, 1);
  assert.equal(taxonomy.taxonomy_revision, 'subject-v2');
  assert.equal(taxonomy.subjectNames.size, 20);
  for (const name of ['글쓰기·문서 편집', '업무·서비스 자동화', '수리·조합 최적화', '금융·시장 정보', '문화·전통 지식']) {
    assert.ok(taxonomy.subjectNames.has(name));
  }
  const model = taxonomy.subjects.find(({ name }) => name === '모델·추론·최적화');
  assert.match(model.include, /비생성 결정·시각 인식/u);
  assert.equal(taxonomyPrompt(taxonomy).subjects.length, 20);
});

test('compiler refuses unsupported schema and filesystem-colliding names', () => {
  assert.throws(() => compileTaxonomy({ ...raw, version: 2 }), { code: 'invalid_taxonomy' });
  assert.throws(() => compileTaxonomy({ ...raw, subjects: [...raw.subjects, { ...raw.subjects[0] }] }), { code: 'invalid_taxonomy' });
  assert.throws(() => compileTaxonomy({ ...raw, subjects: [{ ...raw.subjects[0], name: '../escape' }] }), { code: 'invalid_taxonomy' });
});

test('validated fields support unlimited distinct secondary topics and nullable form', async () => {
  const taxonomy = await loadTaxonomy();
  const secondary_topics = ['디자인·UI', '요구사항·명세', '게임 개발', 'DB·백엔드'];
  assert.deepEqual(validateSubjectFields({ ...fields, secondary_topics }, taxonomy), { ...fields, secondary_topics });
  assert.equal(validateSubjectFields({ ...fields, resource_form: '라이브러리' }, taxonomy).resource_form, '라이브러리');
});

test('invalid topics, duplicate topics, revision, summary and resource form fail closed', async () => {
  const taxonomy = await loadTaxonomy();
  for (const patch of [
    { primary_topic: '기타' }, { secondary_topics: ['기타'] },
    { secondary_topics: ['게임 개발', '게임 개발'] }, { secondary_topics: ['개발 워크플로'] },
    { secondary_topics: '게임 개발' }, { summary: '' }, { summary: '두 줄\n요약' },
    { resource_form: '플러그인' }, { taxonomy_version: 'subject-v1' },
  ]) assert.throws(() => validateSubjectFields({ ...fields, ...patch }, taxonomy), { code: 'invalid_taxonomy' });
});
