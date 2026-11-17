import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { searchNotes } from '../src/note-search.js';
import * as cli from '../src/cli.js';

const INBOX = '00 수집함';
const NOTES = '10 노트';
const REVIEW = '90 검토';

async function makeVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'note-search-'));
  for (const directory of [INBOX, NOTES, REVIEW]) await mkdir(path.join(root, directory), { recursive: true });
  const write = async (relativePath, frontmatter, body = '본문') => {
    const absolutePath = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, `---\n${frontmatter.trim()}\n---\n${body}\n`);
  };
  await write(`${NOTES}/tools/agent-router.md`, [
    'title: 에이전트 라우터',
    'primary_topic: 개발 워크플로',
    'secondary_topics: [모델·추론·최적화]',
    'note_type: 도구 분석',
    'verdict: trial',
    'tags: [routing, agents]',
    'classification_confidence: 0.91',
    'updated: 2026-11-10',
    'summary: 요청을 단계로 분류한다.',
  ].join('\n'), '요청을 단계로 보내는 **라우터** 설명.');
  await write(`${NOTES}/tools/spec-kit.md`, [
    'title: Spec Kit',
    'primary_topic: 개발 워크플로',
    'secondary_topics: []',
    'note_type: 도구 분석',
    'verdict: hold',
    'tags: [spec]',
    'updated: 2026-11-12',
    'summary: 스펙 단계만 담당한다.',
  ].join('\n'), '스펙 작성 워크플로.');
  await write(`${INBOX}/draft.md`, [
    'title: 초안',
    'primary_topic: 프런트엔드 개발',
    'tags: [ui]',
    'updated: 2026-11-13',
  ].join('\n'), 'UI 시안 초안.');
  await write(`${REVIEW}/broken.md`, 'title: [미닫힘', '본문');
  return root;
}

test('search filters by frontmatter, topic, tag and projects fields', async () => {
  const vaultRoot = await makeVault();
  try {
    const result = await searchNotes({
      vaultRoot,
      roots: [INBOX, NOTES, REVIEW],
      fields: [{ key: 'verdict', value: 'trial' }],
      projection: ['title', 'verdict'],
      limit: 10,
    });
    assert.equal(result.scanned, 4);
    assert.equal(result.matched, 1);
    assert.deepEqual(result.notes, [{ path: `${NOTES}/tools/agent-router.md`, title: '에이전트 라우터', verdict: 'trial' }]);
    assert.deepEqual(result.errors, [{ path: `${REVIEW}/broken.md`, code: 'invalid_yaml' }]);

    const byTopic = await searchNotes({
      vaultRoot,
      roots: [NOTES],
      topics: ['모델·추론·최적화'],
      limit: 10,
    });
    assert.deepEqual(byTopic.notes.map((note) => note.path), [`${NOTES}/tools/agent-router.md`]);

    const byTag = await searchNotes({ vaultRoot, roots: [INBOX, NOTES], tags: ['spec'], limit: 10 });
    assert.deepEqual(byTag.notes.map((note) => note.path), [`${NOTES}/tools/spec-kit.md`]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('search sorts by updated, honors limit and reports truncation', async () => {
  const vaultRoot = await makeVault();
  try {
    const result = await searchNotes({
      vaultRoot,
      roots: [INBOX, NOTES],
      text: '단계',
      limit: 1,
    });
    assert.ok(result.matched >= 1);
    assert.equal(result.returned, 1);
    assert.equal(result.truncated, true);

    const ordered = await searchNotes({ vaultRoot, roots: [INBOX, NOTES], limit: 10, projection: ['title'] });
    assert.deepEqual(ordered.notes.map((note) => note.path), [
      `${INBOX}/draft.md`,
      `${NOTES}/tools/spec-kit.md`,
      `${NOTES}/tools/agent-router.md`,
    ]);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});

test('search does not follow symlinked notes or directories', async () => {
  const vaultRoot = await makeVault();
  const outside = await mkdtemp(path.join(tmpdir(), 'note-search-outside-'));
  try {
    await writeFile(path.join(outside, 'secret.md'), '---\ntitle: 비밀\n---\n본문\n');
    await symlink(outside, path.join(vaultRoot, NOTES, 'external'));
    await symlink(path.join(outside, 'secret.md'), path.join(vaultRoot, NOTES, 'secret.md'));
    const result = await searchNotes({ vaultRoot, roots: [NOTES], limit: 10 });
    assert.equal(result.notes.some((note) => note.path.endsWith('secret.md')), false);
    assert.equal(result.notes.some((note) => note.path.includes('external')), false);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('note search CLI emits JSON and rejects invalid arguments', async () => {
  const vaultRoot = await makeVault();
  const config = {
    vault_path: vaultRoot,
    paths: { inbox: INBOX, notes: NOTES, review: REVIEW },
  };
  const output = [];
  try {
    const code = await cli.runCli(
      ['note', 'search', '--field', 'verdict=hold', '--json'],
      {
        deps: { load: async () => config },
        write: (line) => output.push(line),
        writeError: () => {},
      },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(output.join('\n'));
    assert.equal(parsed.matched, 1);
    assert.equal(parsed.notes[0].path, `${NOTES}/tools/spec-kit.md`);

    const invalid = await cli.runCli(
      ['note', 'search', '--limit', '0'],
      { deps: { load: async () => config }, write: () => {}, writeError: () => {} },
    );
    assert.equal(invalid, 1);

    const badScope = await cli.runCli(
      ['note', 'search', '--scope', 'everywhere'],
      { deps: { load: async () => config }, write: () => {}, writeError: () => {} },
    );
    assert.equal(badScope, 2);
  } finally {
    await rm(vaultRoot, { recursive: true, force: true });
  }
});
