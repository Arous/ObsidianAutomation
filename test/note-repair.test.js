import test from 'node:test';
import assert from 'node:assert/strict';

import { parseNote } from '../src/note.js';
import { planFrontmatterRepair } from '../src/note-repair.js';

const options = { field: 'source_title' };
const note = (title, extra = '') => `---\nsource_title: ${title}\nlocal_only: true\nclassification_input_policy: never\n${extra}---\n# Body\nKeep ![[asset.png]] exactly.\n`;

test('quotes the selected title without rewriting any other bytes', () => {
  for (const bom of ['', '\uFEFF']) {
    for (const newline of ['\n', '\r\n']) {
      const before = (bom + note('Guide: "quoted" \\ example  ')).replaceAll('\n', newline);
      const after = planFrontmatterRepair(before, options);
      assert.equal(after, before.replace('Guide: "quoted" \\ example', JSON.stringify('Guide: "quoted" \\ example')));
      const parsed = parseNote(after);
      assert.equal(parsed.data.source_title, 'Guide: "quoted" \\ example');
      assert.equal(parsed.data.local_only, true);
      assert.equal(parsed.data.classification_input_policy, 'never');
      assert.equal(parsed.bom, bom);
      assert.equal(parsed.body, `# Body${newline}Keep ![[asset.png]] exactly.${newline}`);
    }
  }
});

test('refuses valid, ambiguous, unrelated, and structurally invalid repairs', () => {
  const cases = [
    note('Already valid'),
    note('"Already: quoted"'),
    note('Guide: subtitle # comment'),
    note('Guide: subtitle', 'source_title: duplicate\n'),
    note('Guide: subtitle\n  continued title'),
    note('Guide: subtitle', 'broken: [\n'),
    note('&anchor Guide: subtitle'),
    note('*alias: subtitle'),
    note('{nested: value}'),
    note('Guide: subtitle').replace('\n---\n# Body', '\n# Body'),
    'No frontmatter',
    '',
  ];
  for (const text of cases) assert.throws(() => planFrontmatterRepair(text, options), { code: 'repair_not_applicable' });
  assert.throws(() => planFrontmatterRepair(note('Guide: subtitle'), { field: 'local_only' }), { code: 'invalid_repair_field' });
});

test('rejects YAML conversion failures without exposing frontmatter values', () => {
  for (const title of ['Guide: subtitle', '"Guide: subtitle"']) {
    assert.throws(
      () => planFrontmatterRepair(note(title, 'private_field: *PRIVATE_ALIAS_MARKER\n'), options),
      { code: 'repair_not_applicable', message: 'repair_not_applicable' },
    );
  }
});

test('enforces the repaired size limit and nonempty body', () => {
  const before = note('Guide: subtitle');
  assert.throws(() => planFrontmatterRepair(before, { ...options, maxBytes: Buffer.byteLength(before) }), { code: 'note_too_large' });
  assert.throws(() => planFrontmatterRepair(before, { ...options, maxBytes: 1 }), { code: 'note_too_large' });
  assert.throws(() => planFrontmatterRepair('---\nsource_title: Guide: subtitle\n---\n', options), { code: 'empty_body' });
});
