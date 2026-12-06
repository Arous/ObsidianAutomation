import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { processNote, prepareSubjectDirectories } from '../src/processor.js';
import { parseNote } from '../src/note.js';
import { queuePublicInput } from '../src/public-input.js';
import { restoreTransaction } from '../src/vault.js';
import { createLinkInspector, linkSnapshotHash } from '../src/link-audit.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const classification = { primary_topic: '개발 워크플로', secondary_topics: ['에이전트 실행·관리'], summary: '공개 요약', resource_form: '도구', taxonomy_version: 'subject-v2' };
const body = '# 원본\n\n첨부 ![[20 첨부/a.png]]\n';
const original = `---\ntitle: 원래 제목\nsource: https://example.com\ncreated: 2026-01-01\nsummary: 개인 요약\ntags: [수동]\n---\n${body}`;

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-processor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['00 수집함', '10 노트/개발 워크플로', '90 검토']) await mkdir(path.join(root, dir), { recursive: true });
  const relativePath = '00 수집함/original.md';
  await writeFile(path.join(root, relativePath), original);
  const config = { vault_path: root, vault_name: 'fixture', paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토' }, local_only_folders: [], max_note_bytes: 102400, providers: {} };
  const record = { policy: 'approved_guarded_note', sha256: sha(original), scope: 'managed', locked: false, local_only: false, source: 'https://example.com' };
  const entry = { decision: 'apply', taxonomy_revision: 'subject-v2', source_sha256: sha(original), destination: '10 노트/개발 워크플로/original.md', link_snapshot_sha256: 'e'.repeat(64), authorization: record, classification };
  const moveFile = (from, to) => rename(path.join(root, from), path.join(root, to));
  return { root, relativePath, config, entry, moveFile, stateRoot: path.join(root, 'state') };
}

test('protected and unapproved paths are blocked before reading or calling the model', async (t) => {
  const s = await setup(t);
  let reads = 0, calls = 0;
  s.config.classification_public_inputs = { [s.relativePath]: { policy: 'public', sha256: sha(original) } };
  const result = await processNote({ ...s, readText: async () => { reads++; return original; }, complete: async () => { calls++; } });
  assert.equal(result.error, 'input_not_authorized');
  assert.equal(reads, 0); assert.equal(calls, 0);
});

test('normalized review scope is held before source reads', async (t) => {
  const s = await setup(t);
  s.config.paths.review = '10 노트/Review';
  const relativePath = '10 노트/review/private.md';
  let reads = 0;
  const result = await processNote({ ...s, relativePath, manifestEntry: s.entry, readText: async () => { reads++; return original; } });
  assert.equal(result.error, 'input_not_authorized');
  assert.equal(reads, 0);
});

test('a changed producer input is held before reading and before contacting the model', async (t) => {
  const s = await setup(t);
  const source = 'https://github.com/obsidianmd/obsidian-api';
  const text = original.replace('https://example.com', source);
  await writeFile(path.join(s.root, s.relativePath), text);
  assert.equal((await queuePublicInput({ ...s, source, text }))?.version, 3);
  await writeFile(path.join(s.root, s.relativePath), `${text}edit`);
  let reads = 0, calls = 0;
  const result = await processNote({ ...s, readText: async () => { reads++; return text; }, complete: async () => { calls++; } });
  assert.equal(result.error, 'content_drift'); assert.equal(reads, 0); assert.equal(calls, 0);
});

test('individual existing subject fields are never overwritten or sent for automatic classification', async (t) => {
  const s = await setup(t);
  const source = 'https://github.com/obsidianmd/obsidian-api';
  for (const field of ['secondary_topics: []', 'resource_form: null']) {
    const text = original.replace('https://example.com', source).replace('title:', `${field}\ntitle:`);
    await writeFile(path.join(s.root, s.relativePath), text);
    assert.equal((await queuePublicInput({ ...s, source, text }))?.version, 3);
    let calls = 0;
    const result = await processNote({ ...s, complete: async () => { calls++; } });
    assert.equal(result.error, 'manual_or_existing_classification');
    assert.equal(calls, 0);
    assert.equal(await readFile(path.join(s.root, s.relativePath), 'utf8'), text);
  }
});


test('approved manifest applies without a model call while preserving original metadata and body', async (t) => {
  const s = await setup(t);
  let modelCalls = 0;
  const inspectLinks = async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0 };
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks, complete: async () => { modelCalls++; throw Error('unexpected model'); } });
  assert.equal(result.status, 'classified'); assert.equal(modelCalls, 0);
  const note = parseNote(await readFile(path.join(s.root, s.entry.destination), 'utf8'));
  assert.equal(note.body, body); assert.equal(note.data.title, '원래 제목');
  assert.equal(note.data.source, 'https://example.com'); assert.equal(note.data.summary, '개인 요약');
  assert.deepEqual(note.data.tags, ['수동']); assert.equal(note.data.primary_topic, '개발 워크플로');
});

test('link impact blocks protected backlink writes without changing the note', async (t) => {
  const s = await setup(t);
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async () => ({ complete: true, blocked: true, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 1 }) });
  assert.equal(result.error, 'link_audit_blocked');
  assert.equal(await readFile(path.join(s.root, s.relativePath), 'utf8'), original);
});

test('changed file and conflicting destination are not overwritten', async (t) => {
  const s = await setup(t);
  await writeFile(path.join(s.root, s.entry.destination), '기존');
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async () => { throw Error('must not run'); } });
  assert.equal(result.error, 'destination_exists');
  assert.equal(await readFile(path.join(s.root, s.entry.destination), 'utf8'), '기존');
});

test('an edit during preflight is not overwritten', async (t) => {
  const s = await setup(t);
  const changed = `${original}외부 편집\n`;
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async () => {
    await writeFile(path.join(s.root, s.relativePath), changed);
    return { complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 };
  } });
  assert.equal(result.error, 'stale_transaction');
  assert.equal(await readFile(path.join(s.root, s.relativePath), 'utf8'), changed);
});

test('post-move identity failure preserves a pending journal instead of reversing the move', async (t) => {
  const s = await setup(t);
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 1, unapproved_changes: 0, unauthorized_writes: 0 } });
  assert.equal(result.error, 'link_identity_mismatch');
  assert.ok(result.transaction_id);
  const journal = JSON.parse(await readFile(path.join(s.stateRoot, 'transactions', `${result.transaction_id}.json`), 'utf8'));
  assert.equal(journal.status, 'pending');
  assert.equal(parseNote(await readFile(path.join(s.root, s.entry.destination), 'utf8')).body, body);
});

test('subject move cannot be reversed through ordinary restore', async (t) => {
  const s = await setup(t);
  const inspectLinks = async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0 };
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks });
  assert.equal(result.status, 'classified');
  await assert.rejects(restoreTransaction({ vaultRoot: s.root, stateRoot: s.stateRoot, transactionId: result.transaction_id }), { code: 'subject_restore_requires_reconciliation' });
  assert.equal(parseNote(await readFile(path.join(s.root, s.entry.destination), 'utf8')).body, body);
});
test('metadata-only manifest application preserves a protected backlink without moving either note', async (t) => {
  const s = await setup(t);
  s.stateRoot = await mkdtemp(path.join(tmpdir(), 'subject-external-state-'));
  t.after(() => rm(s.stateRoot, { recursive: true, force: true }));
  const target = s.entry.destination;
  const protectedPath = '10 노트/보호/ref.md';
  const protectedText = '[[개발 워크플로/original]]\n';
  await mkdir(path.join(s.root, '10 노트/보호'), { recursive: true });
  await rename(path.join(s.root, s.relativePath), path.join(s.root, target));
  await writeFile(path.join(s.root, protectedPath), protectedText);
  s.config.local_only_folders = ['10 노트/보호'];
  const ref = { kind: 'links', index: 0, key: null, link: '개발 워크플로/original', original: '[[개발 워크플로/original]]', target };
  const snapshot = [
    { source: target, refs: [], resolved: {} },
    { source: protectedPath, refs: [ref], resolved: { [target]: 1 } },
  ];
  const fence = { install: async () => {}, arm: async () => {}, ready: async () => true, close: async () => {} };
  const inspectLinks = createLinkInspector({ config: s.config, stateRoot: s.stateRoot, capture: async () => snapshot, canvas: async () => [], fence });
  const entry = { ...s.entry, id: 'metadata-only', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  const result = await processNote({ ...s, relativePath: target, manifestEntry: entry, inspectLinks, moveFile: async () => assert.fail('metadata-only update must not move') });
  assert.equal(result.status, 'classified', JSON.stringify(result));
  assert.equal(parseNote(await readFile(path.join(s.root, target), 'utf8')).body, body);
  assert.equal(await readFile(path.join(s.root, protectedPath), 'utf8'), protectedText);
});


test('an absent approved subject directory is created without changing the basename', async (t) => {
  const s = await setup(t);
  await rm(path.join(s.root, '10 노트/개발 워크플로'), { recursive: true });
  const inspectLinks = async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0 };
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks });
  assert.equal(result.status, 'classified');
  assert.equal(path.basename(result.path), 'original.md');
  assert.equal(parseNote(await readFile(path.join(s.root, result.path), 'utf8')).body, body);
});

test('subject directory symlinks are rejected without writing outside the vault', async (t) => {
  const s = await setup(t);
  const outside = await mkdtemp(path.join(tmpdir(), 'subject-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await rm(path.join(s.root, '10 노트/개발 워크플로'), { recursive: true });
  await symlink(outside, path.join(s.root, '10 노트/개발 워크플로'));
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async () => ({ complete: true, blocked: false, snapshot_sha256: s.entry.link_snapshot_sha256, unauthorized_writes: 0 }) });
  assert.equal(result.status, 'blocked');
  await assert.rejects(readFile(path.join(outside, 'original.md')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(s.root, s.relativePath), 'utf8'), original);
});

test('protected subject destination blocks setup and manifest before directory creation or note mutation', async (t) => {
  const s = await setup(t);
  await rm(path.join(s.root, '10 노트/개발 워크플로'), { recursive: true });
  s.config.local_only_folders = ['10 노트/개발 워크플로'.normalize('NFD')];
  await assert.rejects(prepareSubjectDirectories({ config: s.config, stateRoot: s.stateRoot, taxonomy: { subjectNames: ['개발 워크플로'] } }), { code: 'protected_destination' });
  const result = await processNote({ ...s, manifestEntry: s.entry, inspectLinks: async () => assert.fail('protected destination must be rejected before audit') });
  assert.equal(result.error, 'protected_destination');
  await assert.rejects(readFile(path.join(s.root, s.entry.destination)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(s.root, s.relativePath), 'utf8'), original);
});
