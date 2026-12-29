import assert from 'node:assert/strict';
import test from 'node:test';

import { addHeadline, deriveHeadline } from '../src/note-headline.js';
import { parseNote } from '../src/note.js';

const SUMMARY = '이 도구는 노트의 첫 제목과 요약 상자를 그대로 옮겨 목록에서 바로 읽히게 한다.';
const body = (abstract, heading = '# 도구 — 한 줄 설명') => `${heading}\n\n> [!abstract] 한눈에 보기\n${abstract}\n\n## 본문\n내용\n`;

test('headline copies the first heading and the labelled sentence of the abstract', () => {
  assert.deepEqual(
    deriveHeadline(body(`> **핵심:** ${SUMMARY} 두 번째 문장은 넣지 않는다.\n> **주의:** 제한이 있다.`)),
    { title: '도구 — 한 줄 설명', summary: SUMMARY },
  );
  assert.equal(deriveHeadline(body(`> ${SUMMARY} 다음 문장이다.`)).summary, SUMMARY);
});

test('headline accepts the label and box-title styles notes use', () => {
  assert.equal(deriveHeadline(body(`> - **핵심** · ${SUMMARY}\n> - **판정** · 보류한다.`)).summary, SUMMARY);
  assert.equal(deriveHeadline(`# 도구\n\n> [!abstract] ${SUMMARY}[^1]\n> - **핵심** — 다른 문장이 여기 있다.\n`).summary, SUMMARY);
});

test('headline drops Markdown syntax and keeps the visible words', () => {
  const derived = deriveHeadline(body(
    '> **핵심**: [도구](https://example.com/a)는 `노트`의 **첫 제목**과 [[다른 노트|요약 상자]]를 그대로 옮겨 온다.[^1]',
    '# [도구](https://example.com) — `한 줄` **설명**[^1]',
  ));
  assert.deepEqual(derived, {
    title: '도구 — 한 줄 설명',
    summary: '도구는 노트의 첫 제목과 요약 상자를 그대로 옮겨 온다.',
  });
});

test('headline never invents a value the note does not state', () => {
  assert.deepEqual(deriveHeadline('제목도 요약 상자도 없는 본문\n'), {});
  assert.deepEqual(deriveHeadline('```sh\n# 주석\n```\n\n## 소제목\n'), {});
  assert.deepEqual(deriveHeadline(body('> 짧다.')), { title: '도구 — 한 줄 설명' });
  assert.deepEqual(deriveHeadline(body(`> ${'가'.repeat(331)}`)), { title: '도구 — 한 줄 설명' });
  assert.deepEqual(deriveHeadline(body(`> - ${SUMMARY}`)), { title: '도구 — 한 줄 설명' });
});

test('headline reads CRLF and decomposed Hangul the same way', () => {
  const text = body(`> **핵심:** ${SUMMARY}`);
  const expected = { title: '도구 — 한 줄 설명', summary: SUMMARY };
  assert.deepEqual(deriveHeadline(text.replaceAll('\n', '\r\n')), expected);
  assert.deepEqual(deriveHeadline(text.normalize('NFD')), expected);
});

test('addHeadline fills only missing fields and leaves the body and other fields alone', () => {
  const noteBody = body(`> **핵심:** ${SUMMARY}`);
  const text = `---\nsource: https://example.com/a\ncreated: 2026-12-29\ndiagrams: []\n---\n${noteBody}`;
  const next = addHeadline(text, { maxBytes: 102_400 });
  assert.equal(parseNote(next).body, noteBody);
  assert.deepEqual(parseNote(next).data, {
    ...parseNote(text).data, title: '도구 — 한 줄 설명', summary: SUMMARY,
  });
  assert.equal(addHeadline(next, { maxBytes: 102_400 }), next);

  const authored = text.replace('diagrams: []', 'title: 작성자 제목\ndiagrams: []');
  assert.equal(parseNote(addHeadline(authored, { maxBytes: 102_400 })).data.title, '작성자 제목');
});

test('addHeadline returns the exact input when nothing fits', () => {
  const plain = '---\nlocal_only:   true\n---\n본문\n';
  assert.equal(addHeadline(plain, { maxBytes: 102_400 }), plain);
  const text = `---\nlocal_only: true\n---\n${body(`> ${SUMMARY}`)}`;
  assert.equal(addHeadline(text, { maxBytes: Buffer.byteLength(text) }), text);
});
