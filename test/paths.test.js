import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as paths from '../src/paths.js';

test('AI folder paths accept at most four Obsidian-safe non-empty segments', () => {
  assert.equal(paths.validateFolderPath(['개발', 'JavaScript']), '개발/JavaScript');
  for (const unsafe of [
    [], ['..'], ['.hidden'], ['개발', ''], ['제어\u0000문자'], ['C#: 소개'], ['A|B'], ['A\\B'],
    ['1', '2', '3', '4', '5'],
  ]) {
    assert.throws(() => paths.validateFolderPath(unsafe), { code: 'unsafe_path' });
  }
  assert.throws(() => paths.validateFolderPath(['가'.repeat(86)]), { code: 'unsafe_path' });
});

test('safe vault paths reject lexical and symlink escapes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-safe-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'obsidian-outside-'));
  await mkdir(path.join(root, '10 노트'));
  await symlink(outside, path.join(root, '10 노트', '탈출'));

  await assert.rejects(paths.resolveSafeVaultPath(root, '../outside.md'), { code: 'unsafe_path' });
  await assert.rejects(paths.resolveSafeVaultPath(root, '10 노트/탈출/note.md'), { code: 'unsafe_path' });
  await assert.rejects(
    paths.resolveSafeVaultPath(root, `${' '.repeat(255)}a/note.md`),
    { code: 'unsafe_path' },
  );
  assert.equal(
    await paths.resolveSafeVaultPath(root, '10 노트/안전/note.md'),
    path.join(root, '10 노트', '안전', 'note.md'),
  );
});

test('filename collisions add the date and then a numeric suffix', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obsidian-name-'));
  await writeFile(path.join(directory, '제목.md'), '1');
  await writeFile(path.join(directory, '제목 - 2026-08-21.md'), '2');
  await writeFile(path.join(directory, '제목 - 2026-08-21 (2).md'), '3');

  assert.equal(
    path.basename(await paths.chooseMarkdownPath(directory, '제목', { date: '2026-08-21' })),
    '제목 - 2026-08-21 (3).md',
  );
});
