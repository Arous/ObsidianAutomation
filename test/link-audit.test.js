import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureLinkSnapshot, compareLinkSnapshots, createLinkInspector, linkSnapshotHash } from '../src/link-audit.js';
import { applyTransaction, listTransactions } from '../src/vault.js';

const from = '10 노트/이전/a.md';
const to = '10 노트/이후/a.md';
const source = '10 노트/다른/참조.md';
const ref = (target, link = '이전/a', original = '[[이전/a|보기]]') => ({ kind: 'links', index: 0, key: null, link, original, target });
const row = (sourcePath, refs = []) => ({ source: sourcePath, refs, resolved: Object.fromEntries(refs.filter((x) => x.target).map((x) => [x.target, 1])) });
const before = [row(from), row(source, [ref(from)])];
const after = [row(to), row(source, [ref(to, '이후/a', '[[이후/a|보기]]')])];
const fence = { install: async () => {}, arm: async () => {}, ready: async () => true, close: async () => {} };
async function attemptJournal(root, id) {
  const dir = path.join(root, 'state', 'link-audit', id);
  const attempts = await readdir(dir);
  const terminal = attempts.find((name) => name.endsWith('.conflict') || name.endsWith('.verified'));
  return JSON.parse(await readFile(path.join(dir, terminal ?? attempts[0]), 'utf8'));
}

test('resolved link identity detects same-name misdirection even when it remains resolved', () => {
  assert.equal(compareLinkSnapshots(before, after, from, to), true);
  const misdirected = [row(to), row(source, [ref('10 노트/다른/a.md')])];
  assert.equal(compareLinkSnapshots(before, misdirected, from, to), false);
  const alteredAlias = [row(to), row(source, [ref(to, '이후/a', '[[이후/a|바뀜]]')])];
  assert.equal(compareLinkSnapshots(before, alteredAlias, from, to), false);
});

test('cache parser rejects unresolved cache and ambiguous frontmatter occurrences', async () => {
  await assert.rejects(captureLinkSnapshot({ vaultName: 'fixture', run: async () => ({ stdout: '[]' }) }), { code: 'link_cache_unavailable' });
  const ambiguous = [row(source, [{ ...ref(from), kind: 'frontmatterLinks', key: 'related' }, { ...ref(from), kind: 'frontmatterLinks', index: 1, key: 'related' }])];
  await assert.rejects(captureLinkSnapshot({ vaultName: 'fixture', run: async () => ({ stdout: JSON.stringify(ambiguous) }) }), { code: 'link_cache_ambiguous' });
});

test('capture accepts the actual Obsidian eval output envelope', async () => {
  const snapshot = await captureLinkSnapshot({ vaultName: 'fixture', run: async () => ({ stdout: `=> ${JSON.stringify(before)}\n` }) });
  assert.equal(snapshot.length, 2);
});

test('protected backlink blocks the move before any link journal is written', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of [from, source]) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), '# 공개 fixture\n'); }
  const config = { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] };
  const inspect = createLinkInspector({ config, stateRoot: path.join(root, 'state'), capture: async () => before, canvas: async () => [] });
  const result = await inspect({ phase: 'preflight', from, to, entry: { id: 'one', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [] } });
  assert.equal(result.blocked, true);
  await assert.rejects(readFile(path.join(root, 'state/link-audit/one/journal.json')), { code: 'ENOENT' });
});

test('authorized backlink backup survives a verified move and detects unrelated text changes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  let snapshot = before;
  const inspect = createLinkInspector({ config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] }, stateRoot: path.join(root, 'state'), capture: async () => snapshot, canvas: async () => [], fence });
  const entry = { id: 'one', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  await writeFile(path.join(root, source), '# 참조\n[[이후/a|보기]]\n외부 변경\n');
  snapshot = after;
  const result = await inspect({ phase: 'postmove', from, to, entry });
  assert.equal(result.unapproved_changes, 1);
  const journal = await attemptJournal(root, 'one');
  assert.equal(journal.status, 'conflict');
  assert.equal(Buffer.from(journal.backups[0].text, 'base64').toString(), original);
});

test('an unresolved cache fence blocks post-move verification and retains the preflight journal', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-fence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  const snapshot = [row(from)];
  let closed = false;
  const stalledFence = { install: async () => {}, arm: async () => {}, ready: async () => false, close: async () => { closed = true; } };
  const inspector = createLinkInspector({ config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] }, stateRoot: path.join(root, 'state'), capture: async () => snapshot, canvas: async () => [], fence: stalledFence, wait: async () => {} });
  const entry = { id: 'fence', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  await inspector({ phase: 'preflight', from, to, entry });
  await assert.rejects(inspector({ phase: 'postmove', from, to, entry }), { code: 'link_cache_not_resolved' });
  assert.equal(closed, true);
  assert.equal((await attemptJournal(root, 'fence')).status, 'preflight');
});

test('canvas reference outside the approved scope blocks the affected move', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'canvas-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldPath = '10 노트/이전/specific-note.md';
  const newPath = '10 노트/이후/specific-note.md';
  await mkdir(path.dirname(path.join(root, oldPath)), { recursive: true });
  await writeFile(path.join(root, oldPath), '# 공개 fixture\n');
  await writeFile(path.join(root, 'diagram.canvas'), JSON.stringify({ nodes: [{ id: '1', type: 'file', file: oldPath }], edges: [] }));
  const snapshot = [row(oldPath)];
  const inspector = createLinkInspector({ config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] }, stateRoot: path.join(root, 'state'), capture: async () => snapshot, canvas: async () => ['diagram.canvas'], fence });
  const entry = { id: 'canvas', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  const result = await inspector({ phase: 'preflight', from: oldPath, to: newPath, entry });
  assert.equal(result.blocked, true);
});

test('unrelated canvas content does not prevent an otherwise safe preflight', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'canvas-unrelated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldPath = '10 노트/이전/specific-note.md';
  const newPath = '10 노트/이후/specific-note.md';
  await mkdir(path.dirname(path.join(root, oldPath)), { recursive: true });
  await writeFile(path.join(root, oldPath), '# 공개 fixture\n');
  await writeFile(path.join(root, 'diagram.canvas'), JSON.stringify({ nodes: [{ id: '1', type: 'text', text: '무관한 그림' }], edges: [] }));
  const snapshot = [row(oldPath)];
  const inspector = createLinkInspector({ config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] }, stateRoot: path.join(root, 'state'), capture: async () => snapshot, canvas: async () => ['diagram.canvas'], fence });
  const entry = { id: 'unrelated', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  assert.equal((await inspector({ phase: 'preflight', from: oldPath, to: newPath, entry })).blocked, false);
});

test('metadata-only update does not require protected backlink write permission', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-no-move-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of [from, source]) { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), '# fixture\n'); }
  const config = { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [path.dirname(source)] };
  const inspect = createLinkInspector({ config, stateRoot: path.join(root, 'state'), capture: async () => before, canvas: async () => [], fence });
  const entry = { id: 'same', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [] };
  assert.equal((await inspect({ phase: 'preflight', from, to: from, entry })).blocked, false);
  assert.equal((await inspect({ phase: 'postmove', from, to: from, entry })).identity_mismatches, 0);
});

test('a preflight-only attempt retains evidence and permits a safe retry', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-attempt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await writeFile(path.join(root, from), '# fixture\n');
  const snapshot = [row(from)], stateRoot = path.join(root, 'state');
  const config = { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] };
  const entry = { id: 'retry', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  const make = () => createLinkInspector({ config, stateRoot, capture: async () => snapshot, canvas: async () => [], fence });
  await make()({ phase: 'preflight', from, to, entry });
  await make()({ phase: 'preflight', from, to, entry });
  assert.equal((await readdir(path.join(stateRoot, 'link-audit', 'retry'))).length, 2);
  await writeFile(path.join(root, from), '# external edit\n');
  await assert.rejects(make()({ phase: 'preflight', from, to, entry }), { code: 'link_attempt_requires_reconciliation' });
});

test('moving source accepts only audited self-link rewrites, not unrelated edits', async (t) => {
  for (const tamper of [false, true]) {
    const root = await mkdtemp(path.join(tmpdir(), 'self-link-audit-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.dirname(path.join(root, from)), { recursive: true });
    await mkdir(path.dirname(path.join(root, to)), { recursive: true });
    const original = '# note\n[[이전/a|보기]]\n';
    const patched = '---\nprimary_topic: 이후\n---\n' + original;
    const rewritten = patched.replace('[[이전/a|보기]]', '[[이후/a|보기]]') + (tamper ? 'unexpected\n' : '');
    await writeFile(path.join(root, from), original);
    const beforeSelf = [row(from, [ref(from)])];
    const afterSelf = [row(to, [ref(to, '이후/a', '[[이후/a|보기]]')])];
    let snapshot = beforeSelf;
    const config = { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] };
    const inspect = createLinkInspector({ config, stateRoot: path.join(root, '.state'), capture: async () => snapshot, canvas: async () => [], fence });
    const entry = { id: `self-${tamper}`, link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
    const transaction = applyTransaction({
      vaultRoot: root, stateRoot: path.join(root, '.state'), writes: new Map([[from, patched]]), expected: new Map([[from, original]]),
      move: { from, to }, subjectMove: true, deferMoveVerification: true, rollbackOnFailure: false,
      validate: async () => inspect({ phase: 'preflight', from, to, entry }),
      moveFile: async () => {
        await inspect({ phase: 'beforemove', from, to, entry });
        await rename(path.join(root, from), path.join(root, to));
        await writeFile(path.join(root, to), rewritten);
        snapshot = afterSelf;
      },
      postApply: async () => {
        const result = await inspect({ phase: 'postmove', from, to, entry, expectedSource: patched });
        if (result.identity_mismatches) throw Object.assign(new Error('link_identity_mismatch'), { code: 'link_identity_mismatch' });
        return result.source_sha256;
      },
    });
    if (tamper) {
      await assert.rejects(transaction, { code: 'link_identity_mismatch' });
      assert.equal((await listTransactions(path.join(root, '.state')))[0].status, 'pending');
    } else {
      const id = await transaction;
      const journal = (await listTransactions(path.join(root, '.state'))).find((item) => item.id === id);
      assert.equal(journal.move.after_hash, createHash('sha256').update(rewritten).digest('hex'));
      assert.equal(await readFile(path.join(root, to), 'utf8'), rewritten);
    }
  }
});
