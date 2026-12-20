import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../src/config.js';
import { runCli } from '../src/cli.js';
import { parseNote } from '../src/note.js';
import { runNoteRepairFrontmatter } from '../src/note-update.js';

const args = ['note', 'repair-frontmatter', '--path', '90 검토/example note.md', '--quote-field', 'source_title'];

test('CLI preview/apply and conversion failures do not disclose note text', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'note-repair-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { ...defaultConfig({ home: root }), vault_path: path.join(root, 'vault') };
  const file = path.join(config.vault_path, args[3]);
  const original = '---\nsource_title: Private: title\n---\nSecret body.\n';
  const sha = createHash('sha256').update(original).digest('hex');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, original);
  const deps = {
    load: async () => config, stateRoot: () => path.join(root, 'state'),
    noteRepairFrontmatter: (options) => runNoteRepairFrontmatter({ ...options,
      activation: async () => ({ active: false }), lockRoot: path.join(root, 'locks') }),
  };
  for (const apply of [false, true]) {
    const output = [];
    const code = await runCli([...args, '--expected-sha256', sha, ...(apply ? ['--apply'] : [])], {
      home: root, write: (text) => output.push(text), writeError: (text) => assert.fail(text),
      deps,
    });
    assert.equal(code, 0);
    const result = JSON.parse(output.join(''));
    assert.equal(result.status, apply ? 'repaired' : 'dry-run');
    assert.equal(result.classification_input, 'held');
    assert.equal(output.join('').includes('Private: title'), false);
    assert.equal(output.join('').includes('Secret body.'), false);
    const current = await readFile(file, 'utf8');
    if (apply) assert.equal(parseNote(current).data.source_title, 'Private: title');
    else assert.equal(current, original);
  }
  for (const title of ['Private: title', '"Private: title"']) {
    const malformed = `---\nsource_title: ${title}\nprivate_field: *PRIVATE_ALIAS_MARKER\n---\nSecret body.\n`;
    await writeFile(file, malformed);
    const expected = createHash('sha256').update(malformed).digest('hex');
    const errors = [];
    assert.equal(await runCli([...args, '--expected-sha256', expected, '--apply'], {
      home: root, deps, write: (text) => assert.fail(text), writeError: (text) => errors.push(text),
    }), 1);
    assert.deepEqual(errors, ['repair_not_applicable']);
    assert.equal(await readFile(file, 'utf8'), malformed);
  }
});

test('CLI rejects missing, duplicate and unknown repair arguments before loading the vault', async () => {
  const hash = ['--expected-sha256', '0'.repeat(64)];
  for (const argv of [
    args, [...args, ...hash, '--apply', '--apply'], [...args, ...hash, '--source', 'https://example.com'],
    ['note', 'repair-frontmatter', ...hash], [...args, ...hash, '--expected-sha256', '1'.repeat(64)],
  ]) {
    assert.equal(await runCli(argv, { writeError: () => {}, deps: { load: () => assert.fail('unexpected vault load') } }), 2);
  }
});
