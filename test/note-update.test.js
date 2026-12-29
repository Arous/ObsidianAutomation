import { createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, lstat, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.js';
import { configPath, defaultConfig, saveConfig } from '../src/config.js';
import { contentHash, parseNote } from '../src/note.js';
import {
  PARTICIPANT_PROTOCOL,
  checkWorkerActivation as checkWorkerActivationRaw,
  clearWorkerParticipant as clearWorkerParticipantRaw,
  participantPath,
  participantSocketPath as participantSocketPathRaw,
  readNoteFile,
  readWorkerParticipant,
  runNoteClassify,
  runNotePublish,
  runNoteRequeue,
  runNoteReviewRetry,
  runNoteUpdate,
  stopParticipantServer,
  writeWorkerParticipant as writeWorkerParticipantRaw,
} from '../src/note-update.js';
import { applyTransaction, listTransactions } from '../src/vault.js';
import { scanPaths } from '../src/worker.js';

const socketRoot = path.join(tmpdir(), 'participant-sockets');
const checkWorkerActivation = (options) => checkWorkerActivationRaw({ run: async () => ({ stdout: 'services = {\n}\n' }), ...options, socketRoot });
const clearWorkerParticipant = (options) => clearWorkerParticipantRaw({ ...options, socketRoot });
const participantSocketPath = (root, options) => participantSocketPathRaw(root, { ...options, socketRoot });
const writeWorkerParticipant = (options) => writeWorkerParticipantRaw({ ...options, socketRoot });

const SOURCE = 'https://example.com/technology';
const CREATED = '2026-08-01T00:00:00+09:00';
const localOnlyNote = (body = '로컬 본문\n', extra = '') => `---\nlocal_only: true\n${extra}---\n${body}`;

test('activation checks the label for the selected state root', async (t) => {
  const space = await workspace(t);
  const seen = [];
  const service = async ({ serviceLabel }) => {
    seen.push(serviceLabel);
    return { loaded: serviceLabel === 'com.obsidianautomation.worker', pid: 4242 };
  };
  await assert.rejects(checkWorkerActivation({
    vaultRoot: space.vault, config: space.config, stateRoot: space.stateRoot, home: space.root, service,
    participant: async () => null,
  }), { code: 'unprotected_writer' });
  assert.ok(seen.includes('com.obsidianautomation.worker'));
  assert.ok(seen.some((label) => /^com\.obsidianautomation\.worker\.dev-[0-9a-f]{8}$/u.test(label)));
  await assert.rejects(checkWorkerActivation({
    vaultRoot: space.vault, config: space.config, stateRoot: space.stateRoot, home: space.root,
    service: async () => ({ loaded: true, pid: 4242 }),
    participant: async () => ({ protocol: 2, pid: 4242, vault: '/wrong-vault' }),
  }), { code: 'unprotected_writer' });
});

test('override activation verifies a default worker and ignores a proven different default vault', async (t) => {
  const space = await workspace(t);
  const pid = 4242;
  const service = async ({ serviceLabel }) => ({ loaded: serviceLabel === 'com.obsidianautomation.worker', pid });
  const participant = (root, options) => readWorkerParticipant(root, { ...options, lockRoot: space.lockRoot });
  await writeWorkerParticipant({ vaultRoot: space.vault, pid, lockRoot: space.lockRoot });
  space.onCleanup(() => clearWorkerParticipant({ vaultRoot: space.vault, pid, lockRoot: space.lockRoot }));
  const options = { vaultRoot: space.vault, config: space.config, stateRoot: space.stateRoot, home: space.root, service, participant };
  assert.equal((await checkWorkerActivation(options)).proof, 'live');
  const other = path.join(space.root, 'other');
  await mkdir(other);
  const defaultRoot = path.join(space.root, 'Library', 'Application Support', 'ObsidianAutomation');
  await mkdir(defaultRoot, { recursive: true });
  await writeFile(path.join(defaultRoot, 'config.json'), JSON.stringify({ vault_path: other }));
  await assert.rejects(checkWorkerActivation(options), { code: 'unprotected_writer' });
  await writeWorkerParticipant({ vaultRoot: other, pid, lockRoot: space.lockRoot });
  space.onCleanup(() => clearWorkerParticipant({ vaultRoot: other, pid, lockRoot: space.lockRoot }));
  assert.equal((await checkWorkerActivation(options)).active, false);
});

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-note-'));
  const cleanups = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  const lockRoot = path.join(root, 'locks');
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, '90 검토'), { recursive: true });
  const config = { ...defaultConfig({ home: root }), vault_path: vault };
  return {
    root,
    vault,
    stateRoot,
    lockRoot,
    config,
    onCleanup: (cleanup) => cleanups.push(cleanup),
    activation: async () => ({ active: false }),
    apply: (options) => applyTransaction({ ...options, lockRoot }),
    file: (relativePath) => path.join(vault, ...relativePath.split('/')),
    async write(relativePath, text) {
      const target = path.join(vault, ...relativePath.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    },
  };
}

function noteText({
  body = '기존 본문\n',
  extra = '',
  diagrams = '[]',
  frontmatter = `source: ${SOURCE}\ncreated: ${CREATED}\ngenerated_by: arous-obsidian\ntitle: 기존 제목\nclassification_status: classified\ncontent_hash: 0123\ndiagrams: ${diagrams}\n`,
} = {}) {
  return `---\n${frontmatter}${extra}---\n${body}`;
}

function reviewText({ extra = '', attempts = 3, error = 'provider_unreachable', body = '검토 본문\n' } = {}) {
  const frontmatter = `source: ${SOURCE}\ncreated: ${CREATED}\ngenerated_by: arous-obsidian\ntitle: 검토 제목\nclassification_status: review\nclassification_attempts: ${attempts}\nclassification_reason: AI 분류를 완료하지 못함\nclassification_error: ${error}\ncontent_hash: PLACEHOLDER\n${extra}`;
  const base = `---\n${frontmatter}---\n${body}`;
  return base.replace('PLACEHOLDER', contentHash(base));
}

const errorCode = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.code;
  }
  return null;
};

test('classify accepts local LORE concepts and keeps path protections', async (t) => {
  const space = await workspace(t);
  const relativePath = 'LORE/concepts/기술.md';
  const body = '## 개념\n본문 ![[diagram.svg]]\n';
  const original = `---\nlocal_only: true\ngenerated_by: arous-obsidian\nconcept_kind: principle\ndiagrams:\n  - diagram.svg\n---\n${body}`;
  await space.write(relativePath, original);
  const options = {
    config: space.config, stateRoot: space.stateRoot, apply: space.apply,
    primaryTopic: '개발 워크플로', secondaryTopics: ['에이전트 실행·관리'], resourceForm: null,
  };
  const result = await runNoteClassify({ ...options, relativePath });
  assert.equal(result.status, 'classified');
  const note = parseNote(await readFile(space.file(relativePath), 'utf8'));
  assert.equal(note.body, body);
  assert.deepEqual(note.data, {
    local_only: true,
    generated_by: 'arous-obsidian',
    concept_kind: 'principle',
    diagrams: ['diagram.svg'],
    primary_topic: '개발 워크플로',
    secondary_topics: ['에이전트 실행·관리'],
    resource_form: null,
    taxonomy_version: 'subject-v2',
  });

  await assert.rejects(runNoteClassify({ ...options, relativePath: 'scratch/기술.md' }), { code: 'path_outside_managed_roots' });
  for (const invalid of ['LORE/../scratch/기술.md', '/LORE/기술.md', 'LORE/기술.txt']) {
    await assert.rejects(runNoteClassify({ ...options, relativePath: invalid }), { code: 'invalid_path' });
  }
  await symlink(space.file('LORE/concepts'), space.file('LORE/link'));
  await assert.rejects(runNoteClassify({ ...options, relativePath: 'LORE/link/기술.md' }), { code: 'symlink_not_supported' });
});

test('classify adds the headline a local-only note states and keeps an existing one', async (t) => {
  const space = await workspace(t);
  const body = '# 설계 메모\n\n> [!abstract] 한눈에 보기\n> **핵심:** 노트가 직접 적어 둔 한 문장을 그대로 옮겨 온다.\n';
  const options = { config: space.config, stateRoot: space.stateRoot, apply: space.apply, primaryTopic: '개발 워크플로' };
  const classify = async (relativePath, extra) => {
    await space.write(relativePath, `---\nlocal_only: true\n${extra}---\n${body}`);
    await runNoteClassify({ ...options, relativePath });
    const note = parseNote(await readFile(space.file(relativePath), 'utf8'));
    assert.equal(note.body, body);
    return note.data;
  };
  const added = await classify('00 수집함/메모.md', '');
  assert.equal(added.title, '설계 메모');
  assert.equal(added.summary, '노트가 직접 적어 둔 한 문장을 그대로 옮겨 온다.');
  const kept = await classify('00 수집함/작성자.md', 'title: 작성자 제목\nsummary: 작성자 요약\n');
  assert.deepEqual([kept.title, kept.summary], ['작성자 제목', '작성자 요약']);
});

test('update writes the whole replacement when the source matches exactly one note', async (t) => {
  const space = await workspace(t);
  const original = noteText();
  const replacement = noteText({ body: '갱신 본문\n', extra: 'accessed: 2026-11-10\n' });
  await space.write('10 노트/기술.md', original);

  const result = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: replacement,
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(result.status, 'updated');
  assert.equal(result.path, '10 노트/기술.md');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), replacement);
  const journal = (await listTransactions(space.stateRoot))[0];
  assert.equal(journal.status, 'committed');
  assert.equal(journal.entries[0].after_hash, journal.entries[0].write_hash);
});

test('publish and update queue a source candidate without treating the local text as public', async (t) => {
  const space = await workspace(t);
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const relativePath = '00 수집함/public.md';
  const original = `---\nsource: ${source}\ncreated: ${CREATED}\n---\nprivate original\n`;
  const replacement = original.replace('private original', 'private update');
  const shared = { config: space.config, stateRoot: space.stateRoot, relativePath, source, apply: space.apply, activation: space.activation };
  const published = await runNotePublish({ ...shared, replacementText: original });
  assert.equal(published.classification_input, 'queued');
  assert.deepEqual(await scanPaths(space.config, { stateRoot: space.stateRoot }), [relativePath]);
  const updated = await runNoteUpdate({ ...shared, expectedText: original, replacementText: replacement });
  assert.equal(updated.classification_input, 'queued');
  assert.deepEqual(await scanPaths(space.config, { stateRoot: space.stateRoot }), [relativePath]);
  assert.equal(await readFile(space.file(relativePath), 'utf8'), replacement);
});

test('update refuses a stale expected file and leaves the note untouched', async (t) => {
  const space = await workspace(t);
  const expected = noteText();
  await space.write('10 노트/기술.md', noteText({ body: '사용자가 고친 본문\n' }));

  const code = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: expected,
    replacementText: noteText({ body: '갱신 본문\n' }),
    apply: space.apply,
    activation: space.activation,
  }));

  assert.equal(code, 'stale_transaction');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), noteText({ body: '사용자가 고친 본문\n' }));
  assert.deepEqual(await listTransactions(space.stateRoot), []);
});

test('update rechecks source uniqueness inside the locked transaction', async (t) => {
  const space = await workspace(t);
  const original = noteText();
  await space.write('10 노트/기술.md', original);

  const code = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: '갱신 본문\n' }),
    activation: space.activation,
    apply: async (options) => {
      await space.write('00 수집함/같은 출처.md', noteText());
      return space.apply(options);
    },
  }));

  assert.equal(code, 'source_ambiguous');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), original);
  assert.deepEqual(await listTransactions(space.stateRoot), []);
});

test('publish detects tracked source aliases while retaining content-changing filters', async (t) => {
  const space = await workspace(t);
  const weekly = `${SOURCE}?since=weekly`;
  await space.write('10 노트/기술.md', noteText().replace(SOURCE, `${weekly}&utm_source=feed#intro`));
  const replacement = (source) => `---\nsource: ${source}\ncreated: ${CREATED}\n---\n새 노트\n`;
  const publish = (source, relativePath) => runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath,
    source,
    replacementText: replacement(source),
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(await errorCode(publish(weekly, '00 수집함/weekly.md')), 'duplicate_source');
  const daily = `${SOURCE}?since=daily`;
  await publish(daily, '00 수집함/daily.md');
  assert.equal(await readFile(space.file('00 수집함/daily.md'), 'utf8'), replacement(daily));
});

test('tracking removal compares encoded query values consistently', async (t) => {
  const space = await workspace(t);
  const source = `${SOURCE}?q=a%20b`;
  await space.write('10 노트/기술.md', noteText().replace(SOURCE, `${source}&utm_source=feed`));
  const replacement = `---\nsource: ${source}\ncreated: ${CREATED}\n---\n새 노트\n`;
  const result = await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/duplicate.md',
    source,
    replacementText: replacement,
    apply: space.apply,
    activation: space.activation,
  }));
  assert.equal(result, 'duplicate_source');
});

test('update refuses ambiguous and moved source identities', async (t) => {
  const space = await workspace(t);
  const original = noteText();
  await space.write('10 노트/기술.md', original);
  await space.write('90 검토/복제.md', noteText());

  const ambiguous = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: '갱신\n' }),
    apply: space.apply,
    activation: space.activation,
  }));
  assert.equal(ambiguous, 'source_ambiguous');

  await rm(space.file('90 검토/복제.md'));
  await rm(space.file('10 노트/기술.md'));
  await space.write('90 검토/이동.md', original);
  const moved = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: '갱신\n' }),
    apply: space.apply,
    activation: space.activation,
  }));
  assert.equal(moved, 'source_moved');
});

test('update preserves automation-owned and unrelated fields and rejects their edits', async (t) => {
  const space = await workspace(t);
  const original = noteText({ extra: 'my_field: 7\n' });
  await space.write('10 노트/기술.md', original);

  const changedTitle = noteText({ extra: 'my_field: 7\n', frontmatter: `source: ${SOURCE}\ncreated: ${CREATED}\ngenerated_by: arous-obsidian\ntitle: 새 제목\nclassification_status: classified\ncontent_hash: 0123\ndiagrams: []\n` });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: changedTitle,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_changed');

  const droppedUserField = noteText();
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: droppedUserField,
    apply: space.apply,
    activation: space.activation,
  })), 'field_removed');

  const addedAutomation = noteText({ extra: 'my_field: 7\ntags: [예시]\n' });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: addedAutomation,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_added');

  const changedCreated = noteText({ extra: 'my_field: 7\n', frontmatter: `source: ${SOURCE}\ncreated: 2026-08-02T00:00:00+09:00\ngenerated_by: arous-obsidian\ntitle: 기존 제목\nclassification_status: classified\ncontent_hash: 0123\ndiagrams: []\n` });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: changedCreated,
    apply: space.apply,
    activation: space.activation,
  })), 'created_changed');
});

test('update keeps existing diagrams and embeds while accepting a superset', async (t) => {
  const space = await workspace(t);
  const original = noteText({ diagrams: '[20 첨부/다이어그램/a.png]', body: '본문\n\n![[20 첨부/다이어그램/a.png]]\n' });
  await space.write('10 노트/기술.md', original);

  const superset = noteText({
    diagrams: '[20 첨부/다이어그램/a.png, 20 첨부/다이어그램/b.png]',
    body: '본문\n\n![[20 첨부/다이어그램/a.png]]\n\n![[20 첨부/다이어그램/b.png]]\n',
  });
  const result = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: superset,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'updated');

  const dropped = noteText({ diagrams: '[]', body: '본문\n\n![[20 첨부/다이어그램/b.png]]\n' });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: superset,
    replacementText: dropped,
    apply: space.apply,
    activation: space.activation,
  })), 'attachment_removed');
});

test('update refuses an unmanaged or escaping path', async (t) => {
  const space = await workspace(t);
  const original = noteText();
  const outside = path.join(space.root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, '기술.md'), original);
  await mkdir(path.join(space.vault, '90 검토'), { recursive: true });
  await symlink(outside, path.join(space.vault, '90 검토', '밖'));

  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: 'scratch/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: original,
    apply: space.apply,
    activation: space.activation,
  })), 'path_outside_managed_roots');

  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '90 검토/밖/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: original,
    apply: space.apply,
    activation: space.activation,
  })), 'invalid_path');
});

test('publish creates an absent inbox note and refuses duplicates', async (t) => {
  const space = await workspace(t);
  const text = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\ngenerated_by: arous-obsidian\ndiagrams: []\n---\n새 노트\n`;

  const result = await runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새-노트.md',
    source: SOURCE,
    replacementText: text,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'published');
  assert.equal(await readFile(space.file('00 수집함/새-노트.md'), 'utf8'), text);

  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새-노트.md',
    source: SOURCE,
    replacementText: text,
    apply: space.apply,
    activation: space.activation,
  })), 'destination_exists');

  const code = await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/두번째.md',
    source: SOURCE,
    replacementText: text,
    activation: space.activation,
    apply: async (options) => space.apply(options),
  }));
  assert.equal(code, 'duplicate_source');
  await assert.rejects(readFile(space.file('00 수집함/두번째.md'), 'utf8'), { code: 'ENOENT' });
});

test('publish refuses prefilled automation fields and a missing source', async (t) => {
  const space = await workspace(t);
  const base = { config: space.config, stateRoot: space.stateRoot, apply: space.apply, activation: space.activation };
  const prefilled = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\ntags: [예시]\n---\n본문\n`;
  assert.equal(await errorCode(runNotePublish({
    ...base, relativePath: '00 수집함/a.md', source: SOURCE, replacementText: prefilled,
  })), 'automation_field_added');

  const noSource = `---\ncreated: ${CREATED}\n---\n본문\n`;
  assert.equal(await errorCode(runNotePublish({
    ...base, relativePath: '00 수집함/b.md', source: SOURCE, replacementText: noSource,
  })), 'source_missing');
});

test('review retry holds an unapproved legacy note without consuming a retry', async (t) => {
  const space = await workspace(t);
  const original = reviewText({ extra: 'my_field: 7\n' });
  await space.write('90 검토/기술.md', original);

  const result = await runNoteReviewRetry({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '90 검토/기술.md',
    source: SOURCE,
    expectedText: original,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'held');
  assert.equal(result.reason, 'review_retry_not_authorized');
  assert.equal(await readFile(space.file('90 검토/기술.md'), 'utf8'), original);
});

test('review retry refuses every ineligible state', async (t) => {
  const space = await workspace(t);
  const cases = [
    ['attempts', reviewText({ attempts: 2 })],
    ['already retried', reviewText({ extra: 'arous_retry_count: 1\n' })],
    ['wrong error', reviewText({ error: 'provider_http_400' })],
    ['edited body', reviewText().replace('검토 본문', '사용자가 고친 본문')],
    ['locked', reviewText({ extra: 'classification_locked: true\n' })],
  ];
  for (const [label, text] of cases) {
    await space.write('90 검토/기술.md', text);
    const code = await errorCode(runNoteReviewRetry({
      config: space.config,
      stateRoot: space.stateRoot,
      relativePath: '90 검토/기술.md',
      source: SOURCE,
      expectedText: text,
      apply: space.apply,
      activation: space.activation,
    }));
    assert.equal(code, 'retry_not_eligible', label);
  }

  const eligible = reviewText();
  await space.write('10 노트/기술.md', eligible);
  assert.equal(await errorCode(runNoteReviewRetry({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: eligible,
    apply: space.apply,
    activation: space.activation,
  })), 'retry_not_in_review');

  await rm(space.file('10 노트/기술.md'));
  await space.write('90 검토/기술.md', eligible);
  await space.write('90 검토/복제.md', eligible);
  const held = await runNoteReviewRetry({
    config: space.config,
    activation: space.activation,
    relativePath: '90 검토/기술.md',
    source: SOURCE,
    expectedText: eligible,
  });
  assert.equal(held.status, 'held');
});

test('worker activation requires the launchd pid to own a live participation endpoint', async (t) => {
  const space = await workspace(t);
  const vaultRoot = await realpath(space.vault);
  const started = new Date().toISOString();
  const stamp = (overrides = {}) => ({
    protocol: PARTICIPANT_PROTOCOL,
    pid: 4242,
    vault: vaultRoot,
    started_at: started,
    socket: participantSocketPath(vaultRoot, { pid: 4242 }),
    proof_token: 'a'.repeat(64),
    ...overrides,
  });
  const activate = (participant, pid = 4242) => checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: true, pid }),
    participant,
  });

  const notLoaded = await checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: false, pid: null }),
    participant: async () => null,
  });
  assert.equal(notLoaded.active, false);

  assert.equal(await errorCode(activate(async () => null)), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ pid: 1111 }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ protocol: 1 }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ vault: path.join(space.root, 'other') }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ started_at: new Date(Date.now() + 3_600_000).toISOString() }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ proof_token: undefined }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => stamp({ socket: '/tmp/obsidian-automation-elsewhere.sock' }))), 'unprotected_writer');
  assert.equal(await errorCode(activate(async () => null, null)), 'worker_state_unknown');
  // A well formed stamp whose process is gone has no endpoint to answer the challenge.
  assert.equal(await errorCode(activate(async () => stamp())), 'unprotected_writer');

  await writeWorkerParticipant({ vaultRoot, pid: 4242, lockRoot: space.lockRoot });
  space.onCleanup(() => clearWorkerParticipant({ vaultRoot, pid: 4242, lockRoot: space.lockRoot }));
  const live = await checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: true, pid: 4242 }),
    participant: (root, options) => readWorkerParticipant(root, { ...options, lockRoot: space.lockRoot }),
  });
  assert.equal(live.active, true);
  assert.equal(live.proof, 'live');
});

test('the participation stamp is scoped to the canonical vault and owner pid', async (t) => {
  const space = await workspace(t);
  const file = await writeWorkerParticipant({ vaultRoot: space.vault, pid: 99, lockRoot: space.lockRoot });
  assert.match(file, /participants/u);
  assert.match(file, /99\.json$/u);

  const stamp = await readWorkerParticipant(space.vault, { lockRoot: space.lockRoot, pid: 99 });
  assert.equal(stamp.protocol, PARTICIPANT_PROTOCOL);
  assert.equal(stamp.pid, 99);
  assert.equal(typeof stamp.started_at, 'string');
  assert.match(stamp.proof_token, /^[0-9a-f]{64}$/u);
  const socketPath = participantSocketPath(await realpath(space.vault), { pid: 99 });
  assert.equal(stamp.socket, socketPath);
  assert.ok(Buffer.byteLength(socketPath) <= 104, `${socketPath} must fit a Darwin socket path`);
  assert.equal((await lstat(socketPath)).isSocket(), true);

  assert.equal(await clearWorkerParticipant({ vaultRoot: space.vault, pid: 1, lockRoot: space.lockRoot }), false);
  assert.notEqual(await readWorkerParticipant(space.vault, { lockRoot: space.lockRoot, pid: 99 }), null);
  assert.equal((await lstat(socketPath)).isSocket(), true);
  assert.equal(await clearWorkerParticipant({ vaultRoot: space.vault, pid: 99, lockRoot: space.lockRoot }), true);
  assert.equal(await readWorkerParticipant(space.vault, { lockRoot: space.lockRoot, pid: 99 }), null);
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});

test('a stamp that outlives its process cannot authenticate a reused pid', async (t) => {
  const space = await workspace(t);
  const vaultRoot = await realpath(space.vault);
  const pid = 5151;
  const socketPath = participantSocketPath(vaultRoot, { pid });
  const participant = (root, options) => readWorkerParticipant(root, { ...options, lockRoot: space.lockRoot });
  const activate = () => checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: true, pid }),
    participant,
  });
  await writeWorkerParticipant({ vaultRoot, pid, lockRoot: space.lockRoot });
  space.onCleanup(async () => {
    await stopParticipantServer(socketPath);
    await clearWorkerParticipant({ vaultRoot, pid, lockRoot: space.lockRoot });
  });
  assert.equal((await activate()).proof, 'live');

  // The process exits without cleanup. Its stamp and socket file stay behind, but
  // nothing answers a challenge any more, so the stamp stops authenticating.
  await stopParticipantServer(socketPath);
  assert.equal(await errorCode(activate()), 'unprotected_writer');

  // The pid is reused by a process that never joined the protocol and merely owns the
  // socket path. A connection proves liveness of something, not participation.
  const impostor = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => impostor.listen(socketPath, resolve));
  try {
    assert.equal(await errorCode(activate()), 'unprotected_writer');
  } finally {
    await new Promise((resolve) => impostor.close(resolve));
  }

  // A stamp whose token no longer matches the live endpoint fails the challenge.
  await writeWorkerParticipant({ vaultRoot, pid, lockRoot: space.lockRoot });
  const file = participantPath(vaultRoot, { lockRoot: space.lockRoot, pid });
  const written = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, `${JSON.stringify({ ...written, proof_token: 'f'.repeat(64) })}\n`);
  assert.equal(await errorCode(activate()), 'unprotected_writer');
});

test('a foreground worker cannot replace or delete the launchd worker stamp', async (t) => {
  const space = await workspace(t);
  const vaultRoot = await realpath(space.vault);
  await writeWorkerParticipant({ vaultRoot, pid: 4242, lockRoot: space.lockRoot });
  await writeWorkerParticipant({ vaultRoot, pid: 1111, lockRoot: space.lockRoot });
  space.onCleanup(async () => {
    for (const pid of [4242, 1111]) {
      await stopParticipantServer(participantSocketPath(vaultRoot, { pid }));
      await clearWorkerParticipant({ vaultRoot, pid, lockRoot: space.lockRoot });
    }
  });

  assert.equal((await readWorkerParticipant(vaultRoot, { lockRoot: space.lockRoot, pid: 4242 })).pid, 4242);
  assert.equal(await clearWorkerParticipant({ vaultRoot, pid: 1111, lockRoot: space.lockRoot }), true);
  assert.equal((await readWorkerParticipant(vaultRoot, { lockRoot: space.lockRoot, pid: 4242 })).pid, 4242);

  const participant = (root, options) => readWorkerParticipant(root, { ...options, lockRoot: space.lockRoot });
  const launchd = await checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: true, pid: 4242 }),
    participant,
  });
  assert.equal(launchd.active, true);

  await writeWorkerParticipant({ vaultRoot, pid: 1111, lockRoot: space.lockRoot });
  assert.equal(await errorCode(checkWorkerActivation({
    vaultRoot,
    service: async () => ({ loaded: true, pid: 1112 }),
    participant,
  })), 'unprotected_writer');
});

test('note subcommands reject missing and unknown flags without running', async (t) => {
  const space = await workspace(t);
  let calls = 0;
  const invoke = (argv) => runCli(argv, {
    home: space.root,
    write: () => {},
    writeError: () => {},
    deps: {
      load: async () => space.config,
      stateRoot: () => space.stateRoot,
      noteUpdate: async () => { calls += 1; },
      notePublish: async () => { calls += 1; },
      noteReviewRetry: async () => { calls += 1; },
    },
  });

  assert.equal(await invoke(['note', 'update', '--path', '10 노트/기술.md', '--source', SOURCE, '--expected-file', 'a']), 2);
  assert.equal(await invoke(['note', 'publish', '--path', '00 수집함/a.md', '--source', SOURCE]), 2);
  assert.equal(await invoke(['note', 'update', '--path', 'a.md', '--source', SOURCE, '--expected-file', 'a', '--replacement-file', 'b', '--dry-run']), 2);
  assert.equal(await invoke(['note', 'unknown']), 2);
  assert.equal(calls, 0);
});

test('update writes a BOM only when the prepared bytes carry one', async (t) => {
  const space = await workspace(t);
  const original = `\uFEFF${noteText()}`;
  await space.write('10 노트/기술.md', original);

  const expected = await readNoteFile(space.file('10 노트/기술.md'));
  assert.equal(expected, original);
  assert.ok(expected.startsWith('\uFEFF'));

  const replacement = `\uFEFF${noteText({ body: '갱신 본문\n' })}`;
  const result = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: expected,
    replacementText: replacement,
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(result.status, 'updated');
  const bytes = await readFile(space.file('10 노트/기술.md'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  assert.equal(bytes.toString('utf8'), replacement);

  // A replacement without the BOM would write bytes nobody prepared, so it stops.
  const withoutBom = noteText({ body: '세 번째 본문\n' });
  const refused = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: replacement,
    replacementText: withoutBom,
    apply: space.apply,
    activation: space.activation,
  }));
  assert.equal(refused, 'bom_mismatch');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), replacement);

  const plain = noteText({ body: '네 번째 본문\n' });
  await space.write('10 노트/기술.md', plain);
  const added = await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: plain,
    replacementText: `\uFEFF${plain}`,
    apply: space.apply,
    activation: space.activation,
  }));
  assert.equal(added, 'bom_mismatch');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), plain);
});

test('BOM frontmatter still counts as a duplicate source', async (t) => {
  const space = await workspace(t);
  await space.write('10 노트/기술.md', `\uFEFF${noteText()}`);

  const code = await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새-노트.md',
    source: SOURCE,
    replacementText: `---\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n새 노트\n`,
    apply: space.apply,
    activation: space.activation,
  }));

  assert.equal(code, 'duplicate_source');
  await assert.rejects(readFile(space.file('00 수집함/새-노트.md'), 'utf8'), { code: 'ENOENT' });
});

test('held review retry preserves a BOM byte-for-byte', async (t) => {
  const space = await workspace(t);
  const original = `\uFEFF${reviewText()}`;
  await space.write('90 검토/기술.md', original);

  const result = await runNoteReviewRetry({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '90 검토/기술.md',
    source: SOURCE,
    expectedText: original,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'held');
  assert.equal(await readFile(space.file('90 검토/기술.md'), 'utf8'), original);
});

test('update refuses to drop reference-style images and their definitions', async (t) => {
  const space = await workspace(t);
  const original = noteText({ body: '본문\n\n![도표][d1]\n\n[d1]: 20 첨부/a.png\n' });
  await space.write('10 노트/기술.md', original);
  const update = (body) => runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body }),
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(await errorCode(update('본문\n')), 'attachment_removed');
  assert.equal(await errorCode(update('본문\n\n![도표][d1]\n\n[d1]: 20 첨부/b.png\n')), 'attachment_removed');
  assert.equal(await errorCode(update('본문\n\n![도표][d1]\n')), 'attachment_unverifiable');
  assert.equal((await update('본문\n\n![도표][d1]\n\n[d1]: 20 첨부/a.png\n추가 문단\n')).status, 'updated');
});

test('reference definitions follow first-definition-wins', async (t) => {
  const space = await workspace(t);
  const original = noteText({ body: '본문\n\n![도표][d]\n\n[d]: 20 첨부/a.png\n' });
  await space.write('10 노트/기술.md', original);
  const update = (body) => runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body }),
    apply: space.apply,
    activation: space.activation,
  });

  // The image resolves to b.png here, so it no longer points at a.png.
  assert.equal(await errorCode(update('본문\n\n![도표][d]\n\n[d]: 20 첨부/b.png\n[d]: 20 첨부/a.png\n')), 'attachment_removed');
  // The first line decides, so a later a.png cannot restore the image either.
  assert.equal((await update('본문\n\n![도표][d]\n\n[d]: 20 첨부/a.png\n[d]: 20 첨부/b.png\n')).status, 'updated');
});

test('update tracks balanced, escaped, and space-bearing image destinations', async (t) => {
  const space = await workspace(t);
  const body = '본문\n\n![도표](20 첨부/a(1).png)\n![도표2](20 첨부/a\\)2.png)\n';
  const original = noteText({ body });
  await space.write('10 노트/기술.md', original);
  const update = (next) => runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: next }),
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(await errorCode(update('본문\n')), 'attachment_removed');
  assert.equal(await errorCode(update('본문\n\n![도표](20 첨부/a(1).png)\n')), 'attachment_removed');
  assert.equal((await update(`${body}추가 문단\n`)).status, 'updated');
});

test('update allows caption edits but not destination edits', async (t) => {
  const space = await workspace(t);
  const original = noteText({ body: '본문\n\n![도표](20 첨부/a.png "첫 설명")\n' });
  await space.write('10 노트/기술.md', original);
  const update = (body) => runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body }),
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(await errorCode(update('본문\n\n![도표](20 첨부/b.png "첫 설명")\n')), 'attachment_removed');
  assert.equal((await update('본문\n\n![도표](20 첨부/a.png "새 설명")\n')).status, 'updated');
});

test('update rejects image syntax it cannot verify and ignores escaped markers', async (t) => {
  const space = await workspace(t);
  const unresolved = noteText({ body: '본문\n\n![도표][missing]\n' });
  await space.write('10 노트/기술.md', unresolved);
  const base = {
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    apply: space.apply,
    activation: space.activation,
  };
  assert.equal(await errorCode(runNoteUpdate({
    ...base,
    expectedText: unresolved,
    replacementText: unresolved,
  })), 'attachment_unverifiable');

  const escaped = noteText({ body: '본문\n\n\\![도표](20 첨부/a.png)\n' });
  await space.write('10 노트/기술.md', escaped);
  const result = await runNoteUpdate({
    ...base,
    expectedText: escaped,
    replacementText: noteText({ body: '본문\n' }),
  });
  assert.equal(result.status, 'updated');
});

test('source scans fail closed when a managed note has unreadable frontmatter', async (t) => {
  const space = await workspace(t);
  await space.write('00 수집함/깨진.md', `---\nmetadata:\n  source: "${SOURCE}"\nbroken: [unclosed\n---\n본문\n`);
  const text = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n새 노트\n`;

  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새-노트.md',
    source: SOURCE,
    replacementText: text,
    apply: space.apply,
    activation: space.activation,
  })), 'source_unverifiable');
  await assert.rejects(readFile(space.file('00 수집함/새-노트.md'), 'utf8'), { code: 'ENOENT' });

  const original = noteText();
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/없음.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: '갱신\n' }),
    apply: space.apply,
    activation: space.activation,
  })), 'source_unverifiable');
});

test('source scans read a malformed flat note instead of failing the vault', async (t) => {
  const space = await workspace(t);
  const other = 'https://example.com/other';
  await space.write('10 노트/기사.md', `---\nsource: ${other}\nsource_title: 기사: 부제\nsource_author: 필자\ncreated: ${CREATED}\n---\n본문\n`);
  const publish = (relativePath, source) => runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath,
    source,
    replacementText: `---\nsource: ${source}\ncreated: ${CREATED}\n---\n새 노트\n`,
    apply: space.apply,
    activation: space.activation,
  });

  // The unrelated colon no longer stalls the scan for every other note.
  assert.equal((await publish('00 수집함/새-노트.md', SOURCE)).status, 'published');
  // The salvaged source still counts, so the duplicate cannot slip through.
  assert.equal(await errorCode(publish('00 수집함/두번째.md', other)), 'duplicate_source');
  await assert.rejects(readFile(space.file('00 수집함/두번째.md'), 'utf8'), { code: 'ENOENT' });
});

test('source scans refuse malformed frontmatter they cannot bound', async (t) => {
  const space = await workspace(t);
  const cases = {
    'nested source': `---\nmetadata:\n  source: ${SOURCE}\nbroken: [unclosed\n---\n본문\n`,
    'duplicate source': `---\nsource: ${SOURCE}\nsource: ${SOURCE}\n---\n본문\n`,
    'quoted source': `---\nsource: "${SOURCE}"\ntitle: 기사: 부제\n---\n본문\n`,
    'unclosed quote': `---\ntitle: "기사\nsource: ${SOURCE}\n---\n본문\n`,
    'unclosed flow': `---\nsource: ${SOURCE}\ntags: [예시\n---\n본문\n`,
    'fragment source': `---\nsource: ${SOURCE}#intro\ntitle: 기사: 부제\n---\n본문\n`,
    'indented source': `---\nsource: ${SOURCE}\n  source: ${SOURCE}\n---\n본문\n`,
  };
  let index = 0;
  for (const [label, text] of Object.entries(cases)) {
    await space.write('10 노트/깨진.md', text);
    index += 1;
    const code = await errorCode(runNotePublish({
      config: space.config,
      stateRoot: space.stateRoot,
      relativePath: `00 수집함/${index}.md`,
      source: SOURCE,
      replacementText: `---\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n새 노트\n`,
      apply: space.apply,
      activation: space.activation,
    }));
    assert.equal(code, 'source_unverifiable', label);
    await assert.rejects(readFile(space.file(`00 수집함/${index}.md`), 'utf8'), { code: 'ENOENT' });
  }
});

test('source scans read bracketed note names that writes still refuse', async (t) => {
  const space = await workspace(t);
  const original = noteText({ frontmatter: `source: ${SOURCE}\ncreated: ${CREATED}\n` });
  await space.write('10 노트/Research [2026].md', original);
  const publish = (relativePath, source) => runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath,
    source,
    replacementText: `---\nsource: ${source}\ncreated: ${CREATED}\n---\n새 노트\n`,
    apply: space.apply,
    activation: space.activation,
  });

  // The scan reads the existing name instead of failing on it.
  assert.equal((await publish('00 수집함/새-노트.md', 'https://example.com/other')).status, 'published');
  // The same name still counts for duplicate detection.
  assert.equal(await errorCode(publish('00 수집함/두번째.md', SOURCE)), 'duplicate_source');
  // Writes stay strict: a bracketed destination is still refused.
  assert.equal(await errorCode(publish('00 수집함/Research [2027].md', 'https://example.com/third')), 'invalid_path');
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/Research [2026].md',
    source: SOURCE,
    expectedText: original,
    replacementText: original,
    apply: space.apply,
    activation: space.activation,
  })), 'invalid_path');
});

test('note commands refuse paths that traverse a symbolic link', async (t) => {
  const space = await workspace(t);
  await mkdir(path.join(space.vault, 'scratch'), { recursive: true });
  await symlink(path.join(space.vault, 'scratch'), path.join(space.vault, '00 수집함', '별칭'));

  const text = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n새 노트\n`;
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/별칭/새-노트.md',
    source: SOURCE,
    replacementText: text,
    apply: space.apply,
    activation: space.activation,
  })), 'symlink_not_supported');
  await assert.rejects(readFile(path.join(space.vault, 'scratch', '새-노트.md'), 'utf8'), { code: 'ENOENT' });

  const original = noteText();
  await space.write('10 노트/원본.md', original);
  await symlink(space.file('10 노트/원본.md'), space.file('10 노트/링크.md'));
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/링크.md',
    source: SOURCE,
    expectedText: original,
    replacementText: noteText({ body: '갱신\n' }),
    apply: space.apply,
    activation: space.activation,
  })), 'symlink_not_supported');
  assert.equal(await readFile(space.file('10 노트/원본.md'), 'utf8'), original);
});

test('source scans fail closed when a managed root contains a symbolic link', async (t) => {
  const space = await workspace(t);
  await space.write('10 노트/기술.md', noteText());
  await symlink(path.join(space.vault, '10 노트'), path.join(space.vault, '00 수집함', '모음'));

  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새-노트.md',
    source: SOURCE,
    replacementText: `---\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n새 노트\n`,
    apply: space.apply,
    activation: space.activation,
  })), 'symlink_not_supported');
  await assert.rejects(readFile(space.file('00 수집함/새-노트.md'), 'utf8'), { code: 'ENOENT' });
});

test('update may advance author-owned paper state fields but still freezes other user fields', async (t) => {
  const space = await workspace(t);
  const original = noteText({
    extra: 'paper_id: arXiv:2606.14885v1\nread_state: read\nevidence_strength: partial\nreproducible: untested\nclaims_checked: 2\n',
  });
  await space.write('10 노트/기술.md', original);

  const advanced = noteText({
    extra: 'paper_id: arXiv:2606.14885v1\nread_state: analyzed\nevidence_strength: partial\nreproducible: untested\nclaims_checked: 5\n',
    body: '갱신 본문\n',
  });
  const result = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: advanced,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'updated');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), advanced);

  const renamedPaper = noteText({
    extra: 'paper_id: arXiv:2606.14885v2\nread_state: analyzed\nevidence_strength: partial\nreproducible: untested\nclaims_checked: 5\n',
    body: '갱신 본문\n',
  });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: advanced,
    replacementText: renamedPaper,
    apply: space.apply,
    activation: space.activation,
  })), 'field_changed');

  // The relaxed-access switch is author-owned: it may be added and removed on update.
  const paperState = 'paper_id: arXiv:2606.14885v1\nread_state: analyzed\nevidence_strength: partial\nreproducible: untested\nclaims_checked: 5\n';
  const optedIn = noteText({ extra: `${paperState}source_access: relaxed\n`, body: '갱신 본문\n' });
  assert.equal((await runNoteUpdate({
    config: space.config, stateRoot: space.stateRoot, relativePath: '10 노트/기술.md',
    source: SOURCE, expectedText: advanced, replacementText: optedIn,
    apply: space.apply, activation: space.activation,
  })).status, 'updated');
  const optedOut = noteText({ extra: paperState, body: '갱신 본문\n' });
  assert.equal((await runNoteUpdate({
    config: space.config, stateRoot: space.stateRoot, relativePath: '10 노트/기술.md',
    source: SOURCE, expectedText: optedIn, replacementText: optedOut,
    apply: space.apply, activation: space.activation,
  })).status, 'updated');
});

test('update may refresh GitHub star and release metadata but still freezes other user fields', async (t) => {
  const space = await workspace(t);
  const original = noteText({
    extra: 'github_stars: 17948\ngithub_stars_checked: 2026-11-14\ngithub_latest_release: "v1.0.0"\ngithub_release_checked: 2026-11-14\nuser_note: keep\n',
  });
  await space.write('10 노트/기술.md', original);

  const refreshed = noteText({
    extra: 'github_stars: 18012\ngithub_stars_checked: 2026-11-18\ngithub_latest_release: "v1.1.0"\ngithub_release_checked: 2026-11-18\nuser_note: keep\n',
  });
  const result = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: refreshed,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(result.status, 'updated');
  assert.equal(await readFile(space.file('10 노트/기술.md'), 'utf8'), refreshed);

  const tampered = noteText({
    extra: 'github_stars: 18012\ngithub_stars_checked: 2026-11-18\nuser_note: changed\n',
  });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: refreshed,
    replacementText: tampered,
    apply: space.apply,
    activation: space.activation,
  })), 'field_changed');
});

test('requeue enforces provenance gate, owner approval, and local-only exclusions', async (t) => {
  const space = await workspace(t);
  const unclassified = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\ngenerated_by: arous-obsidian\npaper_id: arXiv:2606.14885v1\n---\n미분류 본문\n`;
  await space.write('10 노트/기술.md', unclassified);

  const unverified = await runNoteRequeue({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    lockRoot: space.lockRoot,
  });
  assert.equal(unverified.status, 'held');
  assert.equal(unverified.reason, 'publish_provenance_unverified_requires_owner_approval');

  const queued = await runNoteRequeue({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    ownerApproved: true,
    lockRoot: space.lockRoot,
  });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.source, SOURCE);
  assert.ok(queued.publish_id);

  const heldConfig = { ...space.config, local_only_folders: ['10 노트/기술.md'] };
  const held = await runNoteRequeue({
    config: heldConfig,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    ownerApproved: true,
    lockRoot: space.lockRoot,
  });
  assert.equal(held.status, 'held');
  assert.equal(held.reason, 'excluded_by_local_only_config');
});

test('participation proof retries transient timeouts and still fails closed on persistent timeout or non-timeout errors', async (t) => {
  const space = await workspace(t);
  const vaultRoot = await realpath(space.vault);
  const pid = 5252;
  const sockRoot = await mkdtemp(path.join(tmpdir(), 'oa-proof-retry-'));
  const socketPath = participantSocketPathRaw(vaultRoot, { pid, socketRoot: sockRoot });
  const token = 'b'.repeat(64);
  const startedAt = new Date().toISOString();
  let mode = 'delay_first';
  let attempts = 0;

  const server = net.createServer((socket) => {
    attempts += 1;
    if (mode === 'impostor') {
      socket.destroy();
      return;
    }
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      const challenge = buffered.slice(0, newline).trim();
      if (mode === 'always_timeout' || (mode === 'delay_first' && attempts === 1)) return;
      socket.end(`${JSON.stringify({
        pid,
        started_at: startedAt,
        proof: createHmac('sha256', token).update(challenge).digest('hex'),
      })}\n`);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  space.onCleanup(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(sockRoot, { recursive: true, force: true });
  });

  const activate = () => checkWorkerActivationRaw({
    vaultRoot,
    socketRoot: sockRoot,
    probeTimeoutMs: 80,
    retryDelayMs: 10,
    maxTimeoutRetries: 2,
    service: async () => ({ loaded: true, pid }),
    participant: async () => ({
      protocol: PARTICIPANT_PROTOCOL,
      pid,
      vault: vaultRoot,
      started_at: startedAt,
      socket: socketPath,
      proof_token: token,
    }),
  });

  const recovered = await activate();
  assert.equal(recovered.active, true);
  assert.equal(recovered.proof, 'live');
  assert.equal(attempts, 2);

  mode = 'always_timeout';
  attempts = 0;
  assert.equal(await errorCode(activate()), 'unprotected_writer');
  assert.equal(attempts, 3);

  mode = 'impostor';
  attempts = 0;
  assert.equal(await errorCode(activate()), 'unprotected_writer');
  assert.equal(attempts, 1);
});

test('local-only author frontmatter stays blocked by default, false, and non-boolean values', async (t) => {
  const space = await workspace(t);
  const prefilled = `---\nlocal_only: true\ntitle: 게임 설계\ncreated: ${CREATED}\nupdated: 2026-12-16\ntags: [gamedev, design]\n---\n설계 본문\n`;
  const omittedConfig = { ...space.config };
  delete omittedConfig.local_only_author_frontmatter;

  for (const [label, config] of [
    ['default false', space.config],
    ['omitted', omittedConfig],
    ['non-boolean string', { ...space.config, local_only_author_frontmatter: 'true' }],
  ]) {
    assert.equal(await errorCode(runNotePublish({
      config,
      stateRoot: space.stateRoot,
      relativePath: '00 수집함/gamedev.md',
      replacementText: prefilled,
      localOnly: true,
      apply: space.apply,
      activation: space.activation,
    })), 'automation_field_added', label);
  }
  await assert.rejects(readFile(space.file('00 수집함/gamedev.md'), 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await listTransactions(space.stateRoot), []);

  const original = `---\nlocal_only: true\ncreated: ${CREATED}\ntitle: 기존 제목\ncustom_field: keep\n---\n본문\n`;
  await space.write('10 노트/gamedev.md', original);
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/gamedev.md',
    expectedText: original,
    replacementText: original.replace('title: 기존 제목', 'title: 새 제목'),
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_changed');
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/gamedev.md',
    expectedText: original,
    replacementText: original.replace('custom_field: keep', 'custom_field: edited'),
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'field_changed');
});

test('local_only_author_frontmatter opt-in permits local-only publish with author frontmatter', async (t) => {
  const space = await workspace(t);
  await mkdir(path.join(space.vault, 'LORE'), { recursive: true });
  const config = { ...space.config, local_only_author_frontmatter: true };

  for (const relativePath of ['00 수집함/gamedev-design.md', 'LORE/gamedev-lore.md']) {
    const text = [
      '---',
      'local_only: true',
      'title: 전투 루프 설계',
      `created: ${CREATED}`,
      'updated: 2026-12-16',
      'tags:',
      '  - gamedev',
      '  - combat',
      'status: draft',
      'implemented: false',
      'classification_status: manual',
      '---',
      '# 전투 루프',
      '',
    ].join('\n');

    const result = await runNotePublish({
      config,
      stateRoot: space.stateRoot,
      relativePath,
      replacementText: text,
      localOnly: true,
      apply: space.apply,
      activation: space.activation,
    });

    assert.equal(result.status, 'published');
    assert.equal(result.local_only, true);
    assert.equal(result.classification_input, 'local_only');
    assert.ok(result.transaction_id);
    assert.equal(await readFile(space.file(relativePath), 'utf8'), text);
    const journal = (await listTransactions(space.stateRoot)).find((tx) => tx.id === result.transaction_id);
    assert.ok(journal);
    assert.equal(journal.status, 'committed');
    assert.equal(journal.entries[0].after_hash, journal.entries[0].write_hash);
  }
});

test('local_only_author_frontmatter opt-in permits local-only update field edits, additions, deletions, and body appends', async (t) => {
  const space = await workspace(t);
  const config = { ...space.config, local_only_author_frontmatter: true };
  const original = [
    '---',
    'local_only: true',
    `created: ${CREATED}`,
    'title: 초기 설계',
    'updated: 2026-12-15',
    'tags: [gamedev, draft]',
    'status: draft',
    'obsolete_field: remove-me',
    '---',
    '# 설계 개요',
    '초기 내용',
    '',
  ].join('\n');
  await space.write('10 노트/gamedev-design.md', original);

  const replacement = [
    '---',
    'local_only: true',
    `created: ${CREATED}`,
    'title: 확정 설계',
    'updated: 2026-12-16',
    'tags: [gamedev, combat, final]',
    'status: approved',
    'implemented: true',
    'summary: 요약',
    '---',
    '# 설계 개요',
    '초기 내용',
    '',
    '## 구현 메모',
    '추가된 본문',
    '',
  ].join('\n');

  const result = await runNoteUpdate({
    config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/gamedev-design.md',
    expectedText: original,
    replacementText: replacement,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(result.status, 'updated');
  assert.equal(result.local_only, true);
  assert.equal(result.classification_input, 'local_only');
  assert.equal(await readFile(space.file('10 노트/gamedev-design.md'), 'utf8'), replacement);
  const journal = (await listTransactions(space.stateRoot)).find((tx) => tx.id === result.transaction_id);
  assert.ok(journal);
  assert.equal(journal.status, 'committed');
  assert.equal(journal.entries[0].after_hash, journal.entries[0].write_hash);
});

test('local_only_author_frontmatter opt-in preserves all local-only safety invariants', async (t) => {
  const space = await workspace(t);
  const config = { ...space.config, local_only_author_frontmatter: true };

  assert.equal(await errorCode(runNotePublish({
    config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/missing-flag.md',
    replacementText: '---\ntitle: 누락\n---\n본문\n',
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'local_only_required');

  assert.equal(await errorCode(runNotePublish({
    config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/false-flag.md',
    replacementText: '---\nlocal_only: false\ntitle: 거부\n---\n본문\n',
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'local_only_required');

  assert.equal(await errorCode(runNotePublish({
    config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/conflict.md',
    source: SOURCE,
    replacementText: '---\nlocal_only: true\ntitle: 충돌\n---\n본문\n',
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'source_local_only_conflict');

  const original = [
    '---',
    'local_only: true',
    `created: ${CREATED}`,
    'title: 설계',
    'diagrams: [20 첨부/a.png]',
    '---',
    '본문',
    '',
    '![[20 첨부/a.png]]',
    '',
  ].join('\n');
  await space.write('10 노트/invariants.md', original);

  const attemptUpdate = (replacementText) => runNoteUpdate({
    config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/invariants.md',
    expectedText: original,
    replacementText,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  });

  assert.equal(await errorCode(attemptUpdate(original.replace('local_only: true\n', ''))), 'local_only_required');
  assert.equal(await errorCode(attemptUpdate(original.replace('local_only: true', 'local_only: false'))), 'local_only_required');
  assert.equal(await errorCode(attemptUpdate(original.replace(`created: ${CREATED}`, 'created: 2026-12-16'))), 'created_changed');
  assert.equal(await errorCode(attemptUpdate(original.replace(`created: ${CREATED}\n`, ''))), 'created_changed');
  assert.equal(await errorCode(attemptUpdate(original.replace('title: 설계', `title: 설계\nsource: ${SOURCE}`))), 'source_changed');
  assert.equal(await errorCode(attemptUpdate(original.replace('![[20 첨부/a.png]]\n', ''))), 'attachment_removed');
  assert.equal(await errorCode(attemptUpdate(original.replace('diagrams: [20 첨부/a.png]', 'diagrams: []'))), 'attachment_removed');
  assert.equal(await errorCode(attemptUpdate(`\uFEFF${original}`)), 'bom_mismatch');
  assert.equal(await readFile(space.file('10 노트/invariants.md'), 'utf8'), original);
});

test('local-only publish refuses identical bytes at another path under the scoped folder', async (t) => {
  const space = await workspace(t);
  const text = localOnlyNote('SCOPED_PRIVATE_BODY\n');
  await space.write('00 수집함/기존/원본.md', text);
  const attempt = (relativePath, replacementText) => runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath,
    replacementText,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  });

  let caught = null;
  try { await attempt('00 수집함/새.md', text); } catch (error) { caught = error; }
  assert.equal(caught?.code, 'duplicate_content');
  assert.equal(caught?.detail, undefined);
  const serialized = JSON.stringify({ message: caught?.message, detail: caught?.detail });
  assert.equal(serialized.includes('SCOPED_PRIVATE_BODY'), false);
  assert.equal(serialized.includes('기존'), false);
  await assert.rejects(readFile(space.file('00 수집함/새.md'), 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await listTransactions(space.stateRoot), []);

  // Byte-different near-duplicates are outside exact byte duplicate detection.
  const near = await attempt('00 수집함/근접.md', `${text}\n`);
  assert.equal(near.status, 'published');

  // Existing contract: same bytes in a different allowed root are not this scope.
  await mkdir(path.join(space.vault, 'LORE'), { recursive: true });
  const otherRoot = await attempt('LORE/같은-내용.md', text);
  assert.equal(otherRoot.status, 'published');
});

test('local-only duplicate detection runs inside the existing vault lock', async (t) => {
  const space = await workspace(t);
  const text = localOnlyNote('LOCK_HELD_PRIVATE_BODY\n');
  const code = await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/after-lock.md',
    replacementText: text,
    localOnly: true,
    activation: space.activation,
    apply: async (options) => {
      await space.write('00 수집함/inserted.md', text);
      return space.apply(options);
    },
  }));
  assert.equal(code, 'duplicate_content');
  await assert.rejects(readFile(space.file('00 수집함/after-lock.md'), 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await listTransactions(space.stateRoot), []);

  const concurrentSpace = await workspace(t);
  const concurrentText = localOnlyNote('CONCURRENT_PRIVATE_BODY\n');
  const publish = (name) => runNotePublish({
    config: concurrentSpace.config,
    stateRoot: concurrentSpace.stateRoot,
    relativePath: `00 수집함/${name}.md`,
    replacementText: concurrentText,
    localOnly: true,
    apply: concurrentSpace.apply,
    activation: concurrentSpace.activation,
  });
  const settled = await Promise.allSettled([publish('하나'), publish('둘')]);
  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = settled.find((item) => item.status === 'rejected');
  assert.equal(rejected?.reason?.code, 'duplicate_content');
  const files = (await readdir(path.join(concurrentSpace.vault, '00 수집함'))).filter((name) => name.endsWith('.md'));
  assert.equal(files.length, 1);
});

test('local-only update refuses identical bytes at another path under the scoped folder', async (t) => {
  const space = await workspace(t);
  const original = localOnlyNote('원래 본문\n');
  const other = localOnlyNote('같은 내용\n');
  await space.write('10 노트/대상.md', original);
  await space.write('10 노트/다른.md', other);
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/대상.md',
    expectedText: original,
    replacementText: other,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'duplicate_content');
  assert.equal(await readFile(space.file('10 노트/대상.md'), 'utf8'), original);
  assert.deepEqual(await listTransactions(space.stateRoot), []);

  await rm(space.file('10 노트/다른.md'));
  const unchanged = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/대상.md',
    expectedText: original,
    replacementText: original,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(unchanged.status, 'updated');
});

test('local-only duplicate detection fails closed on symlinks and unreadable entries', async (t) => {
  const symlinkSpace = await workspace(t);
  const text = localOnlyNote('UNSAFE_PRIVATE_BODY\n');
  await symlink(path.join(symlinkSpace.vault, 'scratch'), symlinkSpace.file('00 수집함/별칭'));
  const symlinkError = await errorCode(runNotePublish({
    config: symlinkSpace.config,
    stateRoot: symlinkSpace.stateRoot,
    relativePath: '00 수집함/새.md',
    replacementText: text,
    localOnly: true,
    apply: symlinkSpace.apply,
    activation: symlinkSpace.activation,
  }));
  assert.equal(symlinkError, 'symlink_not_supported');

  const unreadableSpace = await workspace(t);
  await unreadableSpace.write('00 수집함/읽을 수 없음.md', text);
  await chmod(unreadableSpace.file('00 수집함/읽을 수 없음.md'), 0o000);
  assert.equal(await errorCode(runNotePublish({
    config: unreadableSpace.config,
    stateRoot: unreadableSpace.stateRoot,
    relativePath: '00 수집함/새.md',
    replacementText: text,
    localOnly: true,
    apply: unreadableSpace.apply,
    activation: unreadableSpace.activation,
  })), 'duplicate_scan_unreadable');
  await assert.rejects(readFile(unreadableSpace.file('00 수집함/새.md'), 'utf8'), { code: 'ENOENT' });
});

test('local-only duplicate detection rejects non-regular entries without reading them', async (t) => {
  const space = await workspace(t);
  const fifo = space.file('00 수집함/pipe.md');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.error?.message ?? made.stderr);
  const started = Date.now();
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/새.md',
    replacementText: localOnlyNote('FIFO_PRIVATE_BODY\n'),
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'duplicate_scan_unsafe');
  assert.ok(Date.now() - started < 5000);
  await assert.rejects(readFile(space.file('00 수집함/새.md'), 'utf8'), { code: 'ENOENT' });
});

test('local-only publish validates expected sha256 before activation and inside the locked validate step', async (t) => {
  const space = await workspace(t);
  const text = localOnlyNote('EXPECTED_SHA_PRIVATE_BODY\n');
  const digest = createHash('sha256').update(text).digest('hex');
  let activations = 0;
  const activation = async () => { activations += 1; return { active: false }; };
  const publish = (overrides = {}) => runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/approved.md',
    replacementText: text,
    localOnly: true,
    apply: space.apply,
    activation,
    ...overrides,
  });

  assert.equal(await errorCode(publish({ expectedSha256: '0'.repeat(64) })), 'expected_sha256_mismatch');
  assert.equal(activations, 0);
  assert.equal(await errorCode(publish({ expectedSha256: 'not-a-hash' })), 'invalid_expected_sha256');
  assert.equal(activations, 0);
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/public.md',
    source: SOURCE,
    replacementText: noteText(),
    expectedSha256: digest,
    apply: space.apply,
    activation,
  })), 'invalid_expected_sha256');
  assert.equal(activations, 0);

  const tampered = await errorCode(publish({
    expectedSha256: digest,
    apply: async (options) => space.apply({ ...options, writes: new Map([['00 수집함/approved.md', `${text}\n`]]) }),
  }));
  assert.equal(tampered, 'expected_sha256_mismatch');
  assert.equal(activations, 1);
  await assert.rejects(readFile(space.file('00 수집함/approved.md'), 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await listTransactions(space.stateRoot), []);

  activations = 0;
  const result = await publish({ expectedSha256: digest });
  assert.equal(result.status, 'published');
  assert.equal(activations, 1);
  const journal = (await listTransactions(space.stateRoot)).find((tx) => tx.id === result.transaction_id);
  assert.equal(journal?.metadata?.publish_mode, 'local_only');
  assert.equal(await readFile(space.file('00 수집함/approved.md'), 'utf8'), text);
});

test('local_only_author_frontmatter opt-in never relaxes source-based publish or update', async (t) => {
  const space = await workspace(t);
  const config = { ...space.config, local_only_author_frontmatter: true };

  const prefilledPublic = `---\nsource: ${SOURCE}\ncreated: ${CREATED}\ntitle: 미리 채움\nupdated: 2026-12-16\ntags: [예시]\n---\n본문\n`;
  assert.equal(await errorCode(runNotePublish({
    config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/public-prefilled.md',
    source: SOURCE,
    replacementText: prefilledPublic,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_added');
  await assert.rejects(readFile(space.file('00 수집함/public-prefilled.md'), 'utf8'), { code: 'ENOENT' });

  const original = noteText({ extra: 'my_field: keep\n' });
  await space.write('10 노트/public.md', original);

  assert.equal(await errorCode(runNoteUpdate({
    config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/public.md',
    source: SOURCE,
    expectedText: original,
    replacementText: original.replace('title: 기존 제목', 'title: 새 제목'),
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_changed');

  assert.equal(await errorCode(runNoteUpdate({
    config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/public.md',
    source: SOURCE,
    expectedText: original,
    replacementText: original.replace('my_field: keep', 'my_field: keep\ntags: [추가]'),
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_added');

  assert.equal(await errorCode(runNoteUpdate({
    config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/public.md',
    source: SOURCE,
    expectedText: original,
    replacementText: original.replace('my_field: keep', 'my_field: changed'),
    apply: space.apply,
    activation: space.activation,
  })), 'field_changed');
});

test('CLI --config-root loads local_only_author_frontmatter from config.json', async (t) => {
  const space = await workspace(t);
  await saveConfig({ ...space.config, local_only_author_frontmatter: true }, { home: space.root, stateRoot: space.stateRoot });
  const defaultStateRoot = path.join(space.root, 'default-state');
  await saveConfig({ ...space.config }, { home: space.root, stateRoot: defaultStateRoot });

  const first = [
    '---',
    'local_only: true',
    'title: CLI 설계 노트',
    `created: ${CREATED}`,
    'updated: 2026-12-15',
    'tags: [gamedev, cli]',
    'status: draft',
    '---',
    '초기 본문',
    '',
  ].join('\n');
  const next = [
    '---',
    'local_only: true',
    'title: CLI 설계 노트 v2',
    `created: ${CREATED}`,
    'updated: 2026-12-16',
    'tags: [gamedev, cli, updated]',
    'status: ready',
    'implemented: true',
    '---',
    '초기 본문',
    '추가 내용',
    '',
  ].join('\n');
  const firstFile = path.join(space.root, 'first.md');
  const nextFile = path.join(space.root, 'next.md');
  await writeFile(firstFile, first);
  await writeFile(nextFile, next);
  const firstSha256 = createHash('sha256').update(first).digest('hex');

  const output = [];
  const errors = [];
  const deps = {
    notePublish: (args) => runNotePublish({ ...args, apply: space.apply, activation: space.activation }),
    noteUpdate: (args) => runNoteUpdate({ ...args, apply: space.apply, activation: space.activation }),
  };
  const invoke = (argv) => runCli(argv, {
    home: space.root,
    deps,
    write: (line) => output.push(line),
    writeError: (line) => errors.push(line),
  });

  assert.equal(await invoke([
    'note', 'publish',
    '--path', '00 수집함/design.md',
    '--local-only',
    '--expected-sha256', 'not-a-hash',
    '--replacement-file', firstFile,
  ]), 2);
  assert.equal(await invoke([
    'note', 'publish',
    '--path', '00 수집함/design.md',
    '--source', SOURCE,
    '--expected-sha256', firstSha256,
    '--replacement-file', firstFile,
  ]), 2);
  assert.equal(await invoke([
    'note', 'update',
    '--path', '00 수집함/design.md',
    '--local-only',
    '--expected-sha256', firstSha256,
    '--expected-file', firstFile,
    '--replacement-file', nextFile,
  ]), 2);

  assert.equal(await invoke([
    '--config-root', defaultStateRoot,
    'note', 'publish',
    '--path', '00 수집함/design.md',
    '--local-only',
    '--replacement-file', firstFile,
  ]), 1);
  assert.ok(errors.includes('automation_field_added'));
  await assert.rejects(readFile(space.file('00 수집함/design.md'), 'utf8'), { code: 'ENOENT' });

  errors.length = 0;
  assert.equal(await invoke([
    '--config-root', space.stateRoot,
    'note', 'publish',
    '--path', '00 수집함/design.md',
    '--local-only',
    '--expected-sha256', firstSha256,
    '--replacement-file', firstFile,
  ]), 0, errors.join(' '));
  const publishedJson = JSON.parse(output.at(-1));
  assert.equal(publishedJson.status, 'published');
  assert.equal(publishedJson.local_only, true);
  assert.equal(publishedJson.classification_input, 'local_only');
  assert.equal(await readFile(space.file('00 수집함/design.md'), 'utf8'), first);

  assert.equal(await invoke([
    '--config-root', space.stateRoot,
    'note', 'update',
    '--path', '00 수집함/design.md',
    '--local-only',
    '--expected-file', firstFile,
    '--replacement-file', nextFile,
  ]), 0, errors.join(' '));
  const updatedJson = JSON.parse(output.at(-1));
  assert.equal(updatedJson.status, 'updated');
  assert.equal(updatedJson.local_only, true);
  assert.equal(updatedJson.classification_input, 'local_only');
  assert.equal(await readFile(space.file('00 수집함/design.md'), 'utf8'), next);
});

test('synapse_links and synapse_checked are protected automation fields', async (t) => {
  const space = await workspace(t);
  for (const extra of ['synapse_links: ["[[10 노트/대상]]"]\n', 'synapse_checked: 2026-12-16\n']) {
    assert.equal(await errorCode(runNotePublish({
      config: space.config,
      stateRoot: space.stateRoot,
      relativePath: '00 수집함/synapse-check.md',
      source: SOURCE,
      replacementText: noteText({ extra }),
      apply: space.apply,
      activation: space.activation,
    })), 'automation_field_added');
  }

  const original = noteText({
    extra: 'synapse_links:\n  - "[[10 노트/대상]]"\nsynapse_checked: 2026-12-16\n',
  });
  await space.write('10 노트/기술.md', original);

  const preserved = noteText({
    extra: 'synapse_links:\n  - "[[10 노트/대상]]"\nsynapse_checked: 2026-12-16\n',
    body: '갱신 본문\n',
  });
  const okResult = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: original,
    replacementText: preserved,
    apply: space.apply,
    activation: space.activation,
  });
  assert.equal(okResult.status, 'updated');

  const changedLinks = noteText({
    extra: 'synapse_links:\n  - "[[10 노트/다른]]"\nsynapse_checked: 2026-12-16\n',
  });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: preserved,
    replacementText: changedLinks,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_changed');

  const removedChecked = noteText({
    extra: 'synapse_links:\n  - "[[10 노트/대상]]"\n',
  });
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '10 노트/기술.md',
    source: SOURCE,
    expectedText: preserved,
    replacementText: removedChecked,
    apply: space.apply,
    activation: space.activation,
  })), 'automation_field_removed');
});

test('local-only publish rejects frontmatter source, forwards lockRoot, catches hardlink duplicates, and pins config state', async (t) => {
  const space = await workspace(t);

  // 1. Reject frontmatter source on local-only publish.
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/with-source.md',
    replacementText: `---\nlocal_only: true\nsource: ${SOURCE}\ncreated: ${CREATED}\n---\n본문\n`,
    localOnly: true,
    apply: space.apply,
    activation: space.activation,
  })), 'source_local_only_conflict');

  // 2. Forward lockRoot in both local-only publish and local-only update.
  const seenLockRoots = [];
  const captureApply = (options) => {
    seenLockRoots.push(options.lockRoot);
    return applyTransaction(options);
  };
  const baseText = localOnlyNote('LOCK_ROOT_FORWARD_BODY\n');
  const pub = await runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/forward.md',
    replacementText: baseText,
    localOnly: true,
    lockRoot: space.lockRoot,
    apply: captureApply,
    activation: space.activation,
  });
  assert.equal(pub.status, 'published');
  const updatedText = localOnlyNote('LOCK_ROOT_FORWARD_UPDATED\n');
  const upd = await runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/forward.md',
    expectedText: baseText,
    replacementText: updatedText,
    localOnly: true,
    lockRoot: space.lockRoot,
    apply: captureApply,
    activation: space.activation,
  });
  assert.equal(upd.status, 'updated');
  assert.deepEqual(seenLockRoots, [space.lockRoot, space.lockRoot]);

  // 3. Hardlink duplicate at a different .md path fails with duplicate_content.
  await space.write('00 수집함/hardlink-orig.md', localOnlyNote('HARDLINK_BODY\n'));
  await link(space.file('00 수집함/hardlink-orig.md'), space.file('00 수집함/hardlink-target.md'));
  assert.equal(await errorCode(runNoteUpdate({
    config: space.config,
    stateRoot: space.stateRoot,
    relativePath: '00 수집함/hardlink-target.md',
    expectedText: localOnlyNote('HARDLINK_BODY\n'),
    replacementText: localOnlyNote('HARDLINK_BODY\n'),
    localOnly: true,
    lockRoot: space.lockRoot,
    apply: captureApply,
    activation: space.activation,
  })), 'duplicate_content');

  // 4. Pin config sha256 and vaultRoot before activation and inside lock.
  await saveConfig(space.config, { home: space.root, stateRoot: space.stateRoot });
  const cfgPath = configPath({ home: space.root, stateRoot: space.stateRoot });
  const cfgSha = createHash('sha256').update(await readFile(cfgPath)).digest('hex');
  const pinnedText = localOnlyNote('CONFIG_PINNED_BODY\n');
  const pinnedOk = await runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    home: space.root,
    relativePath: '00 수집함/pinned-ok.md',
    replacementText: pinnedText,
    expectedConfigSha256: cfgSha,
    expectedVaultRoot: space.vault,
    localOnly: true,
    lockRoot: space.lockRoot,
    apply: captureApply,
    activation: space.activation,
  });
  assert.equal(pinnedOk.status, 'published');

  // Mismatch before activation.
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    home: space.root,
    relativePath: '00 수집함/pinned-bad-pre.md',
    replacementText: localOnlyNote('CONFIG_PINNED_BAD_PRE\n'),
    expectedConfigSha256: '0'.repeat(64),
    expectedVaultRoot: space.vault,
    localOnly: true,
    lockRoot: space.lockRoot,
    apply: captureApply,
    activation: space.activation,
  })), 'config_mismatch');

  // Mismatch when config changes between pre-check and lock.
  assert.equal(await errorCode(runNotePublish({
    config: space.config,
    stateRoot: space.stateRoot,
    home: space.root,
    relativePath: '00 수집함/pinned-bad-lock.md',
    replacementText: localOnlyNote('CONFIG_PINNED_BAD_LOCK\n'),
    expectedConfigSha256: cfgSha,
    expectedVaultRoot: space.vault,
    localOnly: true,
    lockRoot: space.lockRoot,
    activation: space.activation,
    apply: async (options) => {
      await saveConfig({ ...space.config, scan_interval_minutes: 99 }, { home: space.root, stateRoot: space.stateRoot });
      return captureApply(options);
    },
  })), 'config_mismatch');
  await assert.rejects(readFile(space.file('00 수집함/pinned-bad-lock.md'), 'utf8'), { code: 'ENOENT' });

  // 5. CLI rejects invalid --expected-config-sha256 / --expected-vault-root.
  const firstFile = path.join(space.root, 'cli-pin.md');
  await writeFile(firstFile, localOnlyNote('CLI_PIN_BODY\n'));
  const invoke = (args) => runCli(args, {
    home: space.root,
    write: () => {},
    writeError: () => {},
    notePublish: async () => ({ status: 'published' }),
  });
  assert.equal(await invoke([
    'note', 'publish', '--path', '00 수집함/x.md', '--local-only',
    '--expected-config-sha256', 'bad', '--replacement-file', firstFile,
  ]), 2);
  assert.equal(await invoke([
    'note', 'publish', '--path', '00 수집함/x.md', '--local-only',
    '--expected-vault-root', 'relative/dir', '--replacement-file', firstFile,
  ]), 2);
  assert.equal(await invoke([
    'note', 'publish', '--path', '00 수집함/x.md', '--source', SOURCE,
    '--expected-config-sha256', cfgSha, '--replacement-file', firstFile,
  ]), 2);
  assert.equal(await invoke([
    'note', 'publish', '--path', '00 수집함/x.md', '--source', SOURCE,
    '--expected-vault-root', space.vault, '--replacement-file', firstFile,
  ]), 2);
});
