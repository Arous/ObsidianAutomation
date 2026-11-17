import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applySubjectManifest, readApprovedManifest } from '../src/subject-manifest.js';
import { processNote } from '../src/processor.js';

const entry = (id, source, destination) => ({ id, path: source, destination, decision: 'apply', taxonomy_revision: 'subject-v2', authorization: { policy: 'public_source_only' } });
const manifest = (entries) => ({ approved: true, taxonomy_revision: 'subject-v2', entries });

test('private manifest must match its pinned SHA and permissions', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'manifest.json');
  const contents = JSON.stringify(manifest([entry('a', 'old', 'new')]));
  await writeFile(file, contents, { mode: 0o600 });
  const hash = createHash('sha256').update(contents).digest('hex');
  const approved = await readApprovedManifest(file, hash);
  approved.entries[0].destination = 'different';
  await assert.rejects(applySubjectManifest({ config: {}, stateRoot: root, manifest: approved, manifestDigest: hash }), { code: 'manifest_stale' });
  await writeFile(file, `${contents} `);
  await assert.rejects(readApprovedManifest(file, hash), { code: 'manifest_stale' });
  await chmod(file, 0o644);
  await assert.rejects(readApprovedManifest(file, hash), { code: 'manifest_permissions' });
});

test('case-equivalent destinations fail before any files are changed', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-collision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sentinel = path.join(root, 'sentinel');
  await writeFile(sentinel, 'unchanged');
  const m = manifest([entry('a', 'one', 'notes/Straße.md'), entry('b', 'two', 'notes/STRASSE.md')]);
  await assert.rejects(applySubjectManifest({ manifest: m, config: {}, stateRoot: root }), { code: 'manifest_collision' });
  assert.equal(await readFile(sentinel, 'utf8'), 'unchanged');
});

test('manifest processing stops at first blocked entry', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const visited = [];
  const m = manifest([entry('a', 'one', 'target/a.md'), entry('b', 'two', 'target/b.md')]);
  const result = await applySubjectManifest({ manifest: m, config: {}, stateRoot: root, process: async ({ manifestEntry }) => { visited.push(manifestEntry.id); return { status: 'blocked', error: 'stale_transaction' }; } });
  assert.deepEqual(visited, ['a']);
  assert.equal(result.remaining, 2);
  assert.equal(result.status, 'blocked');
});

test('verified prior backlink rewrites advance the expected source hash and link snapshot', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = 'a'.repeat(64), after = 'b'.repeat(64), oldHash = 'c'.repeat(64), newHash = 'd'.repeat(64), movedHash = 'e'.repeat(64);
  const first = { ...entry('one', 'notes/a.md', 'notes/new/a.md'), link_snapshot_sha256: initial, source_sha256: movedHash, authorization: { policy: 'approved_guarded_note', sha256: movedHash } };
  const second = { ...entry('two', 'notes/b.md', 'notes/new/b.md'), link_snapshot_sha256: initial, source_sha256: oldHash, authorization: { policy: 'public_source_only', sha256: oldHash } };
  const result = await applySubjectManifest({
    manifest: manifest([first, second]), config: {}, stateRoot: root,
    process: async ({ manifestEntry }) => {
      if (manifestEntry.id === 'one') return { status: 'classified', audit_transition: { next_snapshot_sha256: after, changes: [{ path: 'notes/b.md', before_sha256: oldHash, after_sha256: newHash }], moved: { from: first.path, to: first.destination, before_sha256: movedHash, after_sha256: 'f'.repeat(64) } } };
      return manifestEntry.source_sha256 === newHash && manifestEntry.authorization.sha256 === newHash && manifestEntry.link_snapshot_sha256 === after ? { status: 'classified' } : { status: 'blocked', error: 'stale_transaction' };
    },
  });
  assert.equal(result.status, 'applied');
  assert.equal(second.source_sha256, oldHash);
});

test('a partial manifest cannot be blindly replayed after a committed item', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'subject-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault'), stateRoot = path.join(root, 'state');
  for (const folder of ['00 수집함', '10 노트/개발 워크플로', '90 검토']) await mkdir(path.join(vault, folder), { recursive: true });
  const firstText = '---\nsource: https://example.com/a\n---\nfirst body\n';
  const secondText = '---\nsource: https://example.com/b\n---\nsecond body\n';
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  await writeFile(path.join(vault, '00 수집함/a.md'), firstText);
  await writeFile(path.join(vault, '00 수집함/b.md'), secondText);
  const snapshot = 'a'.repeat(64);
  const classification = { primary_topic: '개발 워크플로', secondary_topics: [], summary: '공개', resource_form: '글', taxonomy_version: 'subject-v2' };
  const make = (id, name, text, source) => ({
    ...entry(id, `00 수집함/${name}.md`, `10 노트/개발 워크플로/${name}.md`),
    source_sha256: hash(text), link_snapshot_sha256: snapshot, classification,
    authorization: { policy: 'approved_guarded_note', sha256: hash(text), scope: 'managed', locked: false, local_only: false, source },
  });
  const first = make('first', 'a', firstText, 'https://example.com/a');
  const second = make('second', 'b', `${secondText}stale`, 'https://example.com/b');
  const m = manifest([first, second]);
  const config = { vault_path: vault, vault_name: 'fixture', paths: { inbox: '00 수집함', notes: '10 노트', review: '90 검토' }, local_only_folders: [], max_note_bytes: 102400 };
  const inspectLinks = async ({ phase }) => phase === 'preflight'
    ? { complete: true, blocked: false, snapshot_sha256: snapshot, unauthorized_writes: 0 }
    : { complete: true, identity_mismatches: 0, unapproved_changes: 0, unauthorized_writes: 0, next_snapshot_sha256: snapshot, changes: [] };
  const process = (options) => processNote({ ...options, inspectLinks, moveFile: (from, to) => rename(path.join(vault, from), path.join(vault, to)) });
  const result = await applySubjectManifest({ manifest: m, config, stateRoot, process });
  assert.equal(result.status, 'blocked');
  assert.equal(result.results[0].status, 'classified');
  assert.equal(result.results[1].error, 'stale_source');
  assert.match(await readFile(path.join(vault, first.destination), 'utf8'), /first body/u);
  assert.equal(await readFile(path.join(vault, second.path), 'utf8'), secondText);
  await assert.rejects(applySubjectManifest({ manifest: m, config, stateRoot, process }), { code: 'manifest_requires_reconciliation' });
});
