import test from 'node:test';
import assert from 'node:assert/strict';

import * as note from '../src/note.js';

const { contentHash, parseNote, updateFrontmatter } = note;

test('frontmatter updates preserve user properties and the body byte-for-byte', () => {
  const input = `---
source: 직접 작성
custom_field: keep-me
---
# 원래 제목

본문입니다.${'  '}
`;

  const output = updateFrontmatter(input, {
    title: 'AI 제목',
    domains: ['개발'],
  });
  const note = parseNote(output);

  assert.equal(note.data.source, '직접 작성');
  assert.equal(note.data.custom_field, 'keep-me');
  assert.equal(note.data.title, 'AI 제목');
  assert.deepEqual(note.data.domains, ['개발']);
  assert.equal(note.body, '# 원래 제목\n\n본문입니다.  \n');
  assert.equal(contentHash(input), contentHash(output));
});

test('note validation rejects an empty body before classification', () => {
  assert.throws(
    () => note.validateNote('---\ntitle: 메타데이터뿐\n---\n  \n'),
    { code: 'empty_body' },
  );
});

test('note validation rejects content over the configured byte limit', () => {
  assert.throws(
    () => note.validateNote('가'.repeat(5), { maxBytes: 10 }),
    { code: 'note_too_large' },
  );
});

test('malformed frontmatter is reported as invalid YAML', () => {
  assert.throws(
    () => note.validateNote('---\ntags: [열림\n---\n본문'),
    { code: 'invalid_yaml' },
  );
});

test('an unterminated frontmatter block is invalid YAML, not note body', () => {
  assert.throws(
    () => note.validateNote('---\ntitle: 닫히지 않음\n본문'),
    { code: 'invalid_yaml' },
  );
});
