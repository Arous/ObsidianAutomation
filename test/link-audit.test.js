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

test('postmove waits past consecutive stale snapshots until async backlink rewrite resolves', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-async-settle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  const rewritten = '# 참조\n[[이후/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  const broken = [row(to), row(source, [ref(null)])];
  let polls = 0;
  let postmove = false;
  const capture = async () => {
    if (!postmove) return before;
    polls += 1;
    return polls <= 4 ? broken : after;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'async-settle', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  await writeFile(path.join(root, source), rewritten);
  postmove = true;
  const result = await inspect({ phase: 'postmove', from, to, entry });
  assert.equal(polls, 6);
  assert.equal(result.identity_mismatches, 0);
  assert.equal(result.unapproved_changes, 0);
  assert.equal((await attemptJournal(root, 'async-settle')).status, 'verified');
});

test('frontmatterLinks rewrite accepts Obsidian YAML re-serialization with identical body and data', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-fm-reserialize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fmFrom = '00 수집함/a.md';
  const fmTo = '10 노트/이후/a.md';
  const fmSource = '10 노트/다른/메타참조.md';
  const body = '# 메모\n본문은 그대로 유지된다.\n';
  const original = `---\naccessed: "2026-12-02"\nclassification_error: null\nverdict: "관망"\nverdict_note: "실험 — 비교 메모"\nsynapse_links: ["[[00 수집함/a]]"]\n---\n${body}`;
  const rewritten = `---\naccessed: 2026-12-02\nclassification_error:\nverdict: 관망\nverdict_note: 실험 — 비교 메모\nsynapse_links: ["[[a]]"]\n---\n${body}`;
  for (const name of [fmFrom, fmSource]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, fmFrom), '# 원본\n');
  await writeFile(path.join(root, fmSource), original);
  const beforeHash = createHash('sha256').update(original).digest('hex');
  const afterHash = createHash('sha256').update(rewritten).digest('hex');
  const fmBefore = [row(fmFrom), row(fmSource, [{ kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: '00 수집함/a', original: '[[00 수집함/a]]', target: fmFrom }])];
  const fmAfter = [row(fmTo), row(fmSource, [{ kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: 'a', original: '[[a]]', target: fmTo }])];
  let snapshot = fmBefore;
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture: async () => snapshot,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'fm-reserialize', link_snapshot_sha256: linkSnapshotHash(fmBefore), authorized_backlinks: [{ path: fmSource, scope: 'managed', locked: false, local_only: false, sha256: beforeHash }] };
  assert.equal((await inspect({ phase: 'preflight', from: fmFrom, to: fmTo, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, fmTo)), { recursive: true });
  await rename(path.join(root, fmFrom), path.join(root, fmTo));
  await writeFile(path.join(root, fmSource), rewritten);
  snapshot = fmAfter;
  const result = await inspect({ phase: 'postmove', from: fmFrom, to: fmTo, entry });
  assert.equal(result.identity_mismatches, 0);
  assert.equal(result.unapproved_changes, 0);
  assert.deepEqual(result.changes, [{ path: fmSource, before_sha256: beforeHash, after_sha256: afterHash }]);
  assert.equal((await attemptJournal(root, 'fm-reserialize')).status, 'verified');
});

test('frontmatterLinks re-serialization remains fail-closed for frontmatter and body tampering', async (t) => {
  const fmFrom = '00 수집함/a.md';
  const fmTo = '10 노트/이후/a.md';
  const fmSource = '10 노트/다른/메타참조.md';
  const body = '# 메모\n본문은 그대로 유지된다.\n';
  const original = `---\naccessed: "2026-12-02"\nclassification_error: null\nverdict: "관망"\nverdict_note: "실험 — 비교 메모"\nsynapse_links: ["[[00 수집함/a]]"]\n---\n${body}`;
  const cases = [
    ['unrelated-field', `---\naccessed: 2026-12-02\nclassification_error:\nverdict: 도입\nverdict_note: 실험 — 비교 메모\nsynapse_links: ["[[a]]"]\n---\n${body}`],
    ['extra-key', `---\naccessed: 2026-12-02\nclassification_error:\nverdict: 관망\nverdict_note: 실험 — 비교 메모\nextra: true\nsynapse_links: ["[[a]]"]\n---\n${body}`],
    ['body-edit', `---\naccessed: 2026-12-02\nclassification_error:\nverdict: 관망\nverdict_note: 실험 — 비교 메모\nsynapse_links: ["[[a]]"]\n---\n${body}추가된 줄\n`],
  ];
  for (const [name, rewritten] of cases) {
    const root = await mkdtemp(path.join(tmpdir(), `link-fm-tamper-${name}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const file of [fmFrom, fmSource]) await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, fmFrom), '# 원본\n');
    await writeFile(path.join(root, fmSource), original);
    const beforeHash = createHash('sha256').update(original).digest('hex');
    const fmBefore = [row(fmFrom), row(fmSource, [{ kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: '00 수집함/a', original: '[[00 수집함/a]]', target: fmFrom }])];
    const fmAfter = [row(fmTo), row(fmSource, [{ kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: 'a', original: '[[a]]', target: fmTo }])];
    let snapshot = fmBefore;
    const inspect = createLinkInspector({
      config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
      stateRoot: path.join(root, 'state'),
      capture: async () => snapshot,
      canvas: async () => [],
      fence,
      wait: async () => {},
    });
    const entry = { id: `fm-tamper-${name}`, link_snapshot_sha256: linkSnapshotHash(fmBefore), authorized_backlinks: [{ path: fmSource, scope: 'managed', locked: false, local_only: false, sha256: beforeHash }] };
    assert.equal((await inspect({ phase: 'preflight', from: fmFrom, to: fmTo, entry })).blocked, false);
    await mkdir(path.dirname(path.join(root, fmTo)), { recursive: true });
    await rename(path.join(root, fmFrom), path.join(root, fmTo));
    await writeFile(path.join(root, fmSource), rewritten);
    snapshot = fmAfter;
    const result = await inspect({ phase: 'postmove', from: fmFrom, to: fmTo, entry });
    assert.equal(result.identity_mismatches, 1, name);
    assert.equal(result.unapproved_changes, 1, name);
    assert.equal((await attemptJournal(root, `fm-tamper-${name}`)).status, 'conflict', name);
  }
});

test('permanently unresolved backlink exhausts settle retries and records a conflict journal', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-perm-broken-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  const broken = [row(to), row(source, [ref(null)])];
  let polls = 0;
  let postmove = false;
  const capture = async () => {
    if (!postmove) return before;
    polls += 1;
    return broken;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'perm-broken', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  postmove = true;
  const result = await inspect({ phase: 'postmove', from, to, entry });
  assert.equal(polls, 40);
  assert.equal(result.identity_mismatches, 1);
  assert.equal(result.unapproved_changes, 1);
  assert.equal((await attemptJournal(root, 'perm-broken')).status, 'conflict');
});

test('frontmatterLinks accepts block sequence re-serialization and combined body rewrite with $ tokens', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-fm-block-dollar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fmFrom = '00 수집함/a.md';
  const fmTo = '10 노트/이후/a $& $$ b.md';
  const fmSource = '10 노트/다른/복합참조.md';
  const original = '---\naccessed: "2026-12-02"\nsynapse_links: ["[[00 수집함/a]]", "[[00 수집함/a|별칭]]"]\n---\n# 메모\n[[00 수집함/a|본문]]\n';
  const rewritten = '---\naccessed: 2026-12-02\nsynapse_links:\n  - "[[a $& $$ b]]"\n  - "[[a $& $$ b|별칭]]"\n---\n# 메모\n[[a $& $$ b|본문]]\n';
  for (const name of [fmFrom, fmSource]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, fmFrom), '# 원본\n');
  await writeFile(path.join(root, fmSource), original);
  const beforeHash = createHash('sha256').update(original).digest('hex');
  const afterHash = createHash('sha256').update(rewritten).digest('hex');
  const fmBefore = [
    row(fmFrom),
    row(fmSource, [
      { kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: '00 수집함/a', original: '[[00 수집함/a]]', target: fmFrom },
      { kind: 'frontmatterLinks', index: 1, key: 'synapse_links.1', link: '00 수집함/a', original: '[[00 수집함/a|별칭]]', target: fmFrom },
      { kind: 'links', index: 0, key: null, link: '00 수집함/a', original: '[[00 수집함/a|본문]]', target: fmFrom },
    ]),
  ];
  const fmAfter = [
    row(fmTo),
    row(fmSource, [
      { kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: 'a $& $$ b', original: '[[a $& $$ b]]', target: fmTo },
      { kind: 'frontmatterLinks', index: 1, key: 'synapse_links.1', link: 'a $& $$ b', original: '[[a $& $$ b|별칭]]', target: fmTo },
      { kind: 'links', index: 0, key: null, link: 'a $& $$ b', original: '[[a $& $$ b|본문]]', target: fmTo },
    ]),
  ];
  let snapshot = fmBefore;
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture: async () => snapshot,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'fm-block-dollar', link_snapshot_sha256: linkSnapshotHash(fmBefore), authorized_backlinks: [{ path: fmSource, scope: 'managed', locked: false, local_only: false, sha256: beforeHash }] };
  assert.equal((await inspect({ phase: 'preflight', from: fmFrom, to: fmTo, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, fmTo)), { recursive: true });
  await rename(path.join(root, fmFrom), path.join(root, fmTo));
  await writeFile(path.join(root, fmSource), rewritten);
  snapshot = fmAfter;
  const result = await inspect({ phase: 'postmove', from: fmFrom, to: fmTo, entry });
  assert.equal(result.identity_mismatches, 0);
  assert.equal(result.unapproved_changes, 0);
  assert.deepEqual(result.changes, [{ path: fmSource, before_sha256: beforeHash, after_sha256: afterHash }]);
  assert.equal((await attemptJournal(root, 'fm-block-dollar')).status, 'verified');
});

test('frontmatterLinks re-serialization rejects comments, aliases, BOM mismatch, type coercion, invalid UTF-8, and __proto__', async (t) => {
  const fmFrom = '00 수집함/a.md';
  const fmTo = '10 노트/이후/a.md';
  const fmSource = '10 노트/다른/메타참조.md';
  const body = '# 메모\n본문\n';
  const baseOriginal = `---\naccessed: "2026-12-02"\nflag: true\nempty: null\nsynapse_links: ["[[00 수집함/a]]"]\n---\n${body}`;
  const baseRefBefore = { kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: '00 수집함/a', original: '[[00 수집함/a]]', target: fmFrom };
  const baseRefAfter = { kind: 'frontmatterLinks', index: 0, key: 'synapse_links.0', link: 'a', original: '[[a]]', target: fmTo };
  const cases = [
    ['comment-injected', baseOriginal, `---\naccessed: 2026-12-02\nflag: true\nempty:\nsynapse_links: ["[[a]]"] # injected\n---\n${body}`, baseRefBefore, baseRefAfter],
    ['alias-tamper', `---\na: &x\n  k: "[[00 수집함/a]]"\nb: *x\n---\n${body}`, `---\na:\n  k: "[[a]]"\nb:\n  k: "[[a]]"\n---\n${body}`, { ...baseRefBefore, key: 'a.k' }, { ...baseRefAfter, key: 'a.k' }],
    ['bom-mismatch', baseOriginal, `\uFEFF---\naccessed: 2026-12-02\nflag: true\nempty:\nsynapse_links: ["[[a]]"]\n---\n${body}`, baseRefBefore, baseRefAfter],
    ['null-to-empty-string', baseOriginal, `---\naccessed: 2026-12-02\nflag: true\nempty: ""\nsynapse_links: ["[[a]]"]\n---\n${body}`, baseRefBefore, baseRefAfter],
    ['bool-to-string', baseOriginal, `---\naccessed: 2026-12-02\nflag: "true"\nempty:\nsynapse_links: ["[[a]]"]\n---\n${body}`, baseRefBefore, baseRefAfter],
    ['invalid-utf8', baseOriginal, Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a, 0x2d, 0x2d, 0x2d, 0x0a]), baseRefBefore, baseRefAfter],
    ['proto-key', `---\n__proto__: "[[00 수집함/a]]"\naccessed: "2026-12-02"\n---\n${body}`, `---\n__proto__: "[[a]]"\naccessed: 2026-12-02\n---\n${body}`, { ...baseRefBefore, key: '__proto__' }, { ...baseRefAfter, key: '__proto__' }],
  ];
  for (const [name, original, rewritten, refBefore, refAfter] of cases) {
    const root = await mkdtemp(path.join(tmpdir(), `link-fm-neg-${name}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const file of [fmFrom, fmSource]) await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, fmFrom), '# 원본\n');
    await writeFile(path.join(root, fmSource), original);
    const beforeHash = createHash('sha256').update(original).digest('hex');
    const fmBefore = [row(fmFrom), row(fmSource, [refBefore])];
    const fmAfter = [row(fmTo), row(fmSource, [refAfter])];
    let snapshot = fmBefore;
    const inspect = createLinkInspector({
      config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
      stateRoot: path.join(root, 'state'),
      capture: async () => snapshot,
      canvas: async () => [],
      fence,
      wait: async () => {},
    });
    const entry = { id: `fm-neg-${name}`, link_snapshot_sha256: linkSnapshotHash(fmBefore), authorized_backlinks: [{ path: fmSource, scope: 'managed', locked: false, local_only: false, sha256: beforeHash }] };
    assert.equal((await inspect({ phase: 'preflight', from: fmFrom, to: fmTo, entry })).blocked, false, name);
    await mkdir(path.dirname(path.join(root, fmTo)), { recursive: true });
    await rename(path.join(root, fmFrom), path.join(root, fmTo));
    await writeFile(path.join(root, fmSource), rewritten);
    snapshot = fmAfter;
    const result = await inspect({ phase: 'postmove', from: fmFrom, to: fmTo, entry });
    assert.equal(result.identity_mismatches, 1, name);
    assert.equal(result.unapproved_changes, 1, name);
    assert.equal((await attemptJournal(root, `fm-neg-${name}`)).status, 'conflict', name);
  }
});

test('canvas modified asynchronously during settle triggers canvas_changed', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-canvas-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, 'diagram.canvas'), JSON.stringify({ nodes: [{ id: '1', type: 'text', text: '초기' }], edges: [] }));
  const snapBefore = [row(from)];
  const snapAfter = [row(to)];
  let postmove = false;
  let mutated = false;
  const capture = async () => {
    if (!postmove) return snapBefore;
    if (!mutated) {
      mutated = true;
      await writeFile(path.join(root, 'diagram.canvas'), JSON.stringify({ nodes: [{ id: '1', type: 'text', text: '변경됨' }], edges: [] }));
    }
    return snapAfter;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => ['diagram.canvas'],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'canvas-race', link_snapshot_sha256: linkSnapshotHash(snapBefore), authorized_backlinks: [] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  postmove = true;
  await assert.rejects(inspect({ phase: 'postmove', from, to, entry }), { code: 'canvas_changed' });
});

test('settle flap clears lastStable and throws link_cache_not_resolved if cache never re-stabilizes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-settle-flap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  const broken = [row(to), row(source, [ref(null)])];
  let polls = 0;
  let postmove = false;
  const capture = async () => {
    if (!postmove) return before;
    polls += 1;
    if (polls <= 2) return broken;
    return before;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'settle-flap', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  postmove = true;
  await assert.rejects(inspect({ phase: 'postmove', from, to, entry }), { code: 'link_cache_not_resolved' });
  assert.equal(polls, 40);
});

test('settle uses progressive backoff while unresolved and 250ms confirmation once matched', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-settle-backoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  const rewritten = '# 참조\n[[이후/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  const delays = [];
  let polls = 0;
  let postmove = false;
  const capture = async () => {
    if (!postmove) return before;
    polls += 1;
    if (polls <= 7) return [row(to), row(source, [ref(null)])];
    return after;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence,
    wait: async (ms) => { delays.push(ms); },
  });
  const entry = { id: 'settle-backoff', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  await writeFile(path.join(root, source), rewritten);
  postmove = true;
  const result = await inspect({ phase: 'postmove', from, to, entry });
  assert.equal(result.identity_mismatches, 0);
  assert.deepEqual(delays, [250, 500, 750, 1000, 1250, 1500, 1500, 250]);
  assert.equal(polls, 9);
});

test('settle retries transient link_cache_unavailable and link_cache_incomplete until resolved', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-settle-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = '# 참조\n[[이전/a|보기]]\n';
  const rewritten = '# 참조\n[[이후/a|보기]]\n';
  for (const name of [from, source]) await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  await writeFile(path.join(root, source), original);
  const hash = createHash('sha256').update(original).digest('hex');
  let polls = 0;
  let postmove = false;
  const capture = async () => {
    if (!postmove) return before;
    polls += 1;
    if (polls === 1) throw Object.assign(new Error('link_cache_unavailable'), { code: 'link_cache_unavailable' });
    if (polls === 2) throw Object.assign(new Error('link_cache_incomplete'), { code: 'link_cache_incomplete' });
    if (polls === 3) return [row(to), row(source, [ref(null)])];
    return after;
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const entry = { id: 'settle-retry', link_snapshot_sha256: linkSnapshotHash(before), authorized_backlinks: [{ path: source, scope: 'managed', locked: false, local_only: false, sha256: hash }] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  await mkdir(path.dirname(path.join(root, to)), { recursive: true });
  await rename(path.join(root, from), path.join(root, to));
  await writeFile(path.join(root, source), rewritten);
  postmove = true;
  const result = await inspect({ phase: 'postmove', from, to, entry });
  assert.equal(polls, 5);
  assert.equal(result.identity_mismatches, 0);
  assert.equal(result.unapproved_changes, 0);
  assert.equal((await attemptJournal(root, 'settle-retry')).status, 'verified');
});

test('persistent link_cache_unavailable exhausts retries, closes fence, and retains preflight journal', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-settle-persist-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  const snapshot = [row(from)];
  let polls = 0;
  let postmove = false;
  let closed = false;
  const trackedFence = { install: async () => {}, arm: async () => {}, ready: async () => true, close: async () => { closed = true; } };
  const capture = async () => {
    if (!postmove) return snapshot;
    polls += 1;
    throw Object.assign(new Error('link_cache_unavailable'), { code: 'link_cache_unavailable' });
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence: trackedFence,
    wait: async () => {},
  });
  const entry = { id: 'settle-persist', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  postmove = true;
  await assert.rejects(inspect({ phase: 'postmove', from, to, entry }), { code: 'link_cache_unavailable' });
  assert.equal(polls, 40);
  assert.equal(closed, true);
  assert.equal((await attemptJournal(root, 'settle-persist')).status, 'preflight');
});

test('non-retryable link_cache_ambiguous fails immediately on poll 1 without retrying', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'link-settle-ambig-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await writeFile(path.join(root, from), '# 원본\n');
  const snapshot = [row(from)];
  let polls = 0;
  let postmove = false;
  let closed = false;
  const trackedFence = { install: async () => {}, arm: async () => {}, ready: async () => true, close: async () => { closed = true; } };
  const capture = async () => {
    if (!postmove) return snapshot;
    polls += 1;
    throw Object.assign(new Error('link_cache_ambiguous'), { code: 'link_cache_ambiguous' });
  };
  const inspect = createLinkInspector({
    config: { vault_path: root, vault_name: 'fixture', paths: { notes: '10 노트', review: '90 검토' }, local_only_folders: [] },
    stateRoot: path.join(root, 'state'),
    capture,
    canvas: async () => [],
    fence: trackedFence,
    wait: async () => {},
  });
  const entry = { id: 'settle-ambig', link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [] };
  assert.equal((await inspect({ phase: 'preflight', from, to, entry })).blocked, false);
  postmove = true;
  await assert.rejects(inspect({ phase: 'postmove', from, to, entry }), { code: 'link_cache_ambiguous' });
  assert.equal(polls, 1);
  assert.equal(closed, true);
  assert.equal((await attemptJournal(root, 'settle-ambig')).status, 'preflight');
});
