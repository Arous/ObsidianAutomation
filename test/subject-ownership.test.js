import test from 'node:test';
import assert from 'node:assert/strict';
import { planPublish, planUpdate } from '../src/note-update.js';

const source = 'https://example.com/public';
const config = { max_note_bytes: 102400 };
const original = `---\nsource: ${source}\ncreated: 2026-01-01\n---\n# 공개 예시\n`;

test('publish and update refuse added subject classification and input policy fields', () => {
  for (const field of ['primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version', 'classification_input_policy']) {
    const changed = original.replace('created:', `${field}: example\ncreated:`);
    assert.throws(() => planPublish({ replacementText: changed, relativePath: '00 수집함/a.md', source, config }), { code: 'automation_field_added' });
    assert.throws(() => planUpdate({ originalText: original, replacementText: changed, relativePath: '10 노트/a.md', source, config }), { code: 'automation_field_added' });
  }
});
