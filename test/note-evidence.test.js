import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { runCli } from '../src/cli.js';
import { readNoteEvidence } from '../src/note-evidence.js';
import { applyTransaction } from '../src/vault.js';

const note = 'inbox/note.md';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const SOURCE = 'https://about.pogl.com/ko/arrive';
const helper = fileURLToPath(new URL('../native/evidence-reader', import.meta.url));
const helperHash = async () => sha(await readFile(helper));

test.before(() => {
  const source = fileURLToPath(new URL('../native/evidence-reader.c', import.meta.url));
  const result = spawnSync('cc', ['-std=c11', '-D_POSIX_C_SOURCE=200809L', '-O2', '-Wall', '-Wextra', '-Werror', '-o', helper, source], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

async function fixture(t, initial = 'saved', publishOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'note-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  const locks = path.join(root, 'locks');
  await mkdir(path.join(vault, 'inbox'), { recursive: true });
  const apply = (text, expected, options = {}) => applyTransaction({ vaultRoot: vault, stateRoot: state, lockRoot: locks, writes: new Map([[note, text]]), expected: new Map([[note, expected]]), ...options });
  const publish = await apply(initial, null, publishOptions);
  const journal = path.join(state, 'transactions', `${publish}.json`);
  const args = ['note', 'evidence', '--publish-transaction', publish, '--path', note, '--expected-vault-root', vault, '--expected-state-root', state, '--expected-helper-sha256', await helperHash(), '--json'];
  async function invoke(extra = [], overrides = {}) {
    const output = [];
    const errors = [];
    const code = await runCli([...args, ...extra], { write: (value) => output.push(value), writeError: (value) => errors.push(value), deps: { load: async () => ({ vault_path: vault }), stateRoot: () => state, ...overrides } });
    return { code, value: output.length ? JSON.parse(output[0]) : null, errors };
  }
  return { root, vault, state, publish, journal, apply, invoke };
}

test('same revision returns bounded metadata with no post-publish IDs', async (t) => {
  const f = await fixture(t);
  const { code, value } = await f.invoke(['--expected-current-sha256', sha('saved')]);
  assert.equal(code, 0);
  assert.deepEqual(Object.keys(value).sort(), ['backupSha256', 'currentRevision', 'observedAt', 'reason', 'relation', 'savedRevision', 'transactionIds', 'version'].sort());
  assert.deepEqual({ ...value, observedAt: null }, { version: 1, relation: 'same_revision', savedRevision: sha('saved'), currentRevision: sha('saved'), transactionIds: [], backupSha256: null, observedAt: null, reason: null });
  assert.equal(new Date(value.observedAt).toISOString(), value.observedAt);
});

test('expected source binds frontmatter source to the hashed same-revision snapshot without exposing body', async (t) => {
  const body = 'PRIVATE_BODY_SENTINEL_SUCCESS';
  const text = `---\nsource: ${SOURCE}\ncreated: 2026-01-01\n---\n# Synthetic heading\n\n${body}\n`;
  const f = await fixture(t, text);
  const { code, value, errors } = await f.invoke(['--expected-source', SOURCE]);
  assert.equal(code, 0);
  assert.deepEqual(Object.keys(value).sort(), ['backupSha256', 'currentRevision', 'observedAt', 'reason', 'relation', 'savedRevision', 'transactionIds', 'version'].sort());
  assert.equal(value.relation, 'same_revision');
  assert.equal(value.savedRevision, sha(text));
  assert.equal(value.currentRevision, sha(text));
  assert.equal(JSON.stringify({ value, errors }).includes(body), false);
  assert.equal(JSON.stringify(value).includes(SOURCE), false);
  const legacy = await f.invoke();
  assert.equal(legacy.code, 0);
  assert.equal(legacy.value.relation, 'same_revision');
});

test('omitting expected source preserves legacy evidence semantics for arbitrary note bytes', async (t) => {
  const f = await fixture(t, 'LEGACY_NON_FRONTMATTER_BYTES');
  const { code, value } = await f.invoke();
  assert.equal(code, 0);
  assert.equal(value.relation, 'same_revision');
  assert.equal(value.savedRevision, sha('LEGACY_NON_FRONTMATTER_BYTES'));
});

test('expected source rejects mismatched, missing and corrupt frontmatter without echoing content', async (t) => {
  const sentinel = 'PRIVATE_BODY_SENTINEL_FAILURE';
  const cases = [
    ['mismatch', `---\nsource: ${SOURCE}\ntitle: mismatch\n---\n${sentinel}\n`, 'https://example.com/other'],
    ['missing field', `---\ntitle: no source\n---\n${sentinel}\n`, SOURCE],
    ['no frontmatter', `${sentinel}\n`, SOURCE],
    ['non-string field', `---\nsource:\n  - ${SOURCE}\n---\n${sentinel}\n`, SOURCE],
    ['invalid yaml', `---\nsource: [unterminated\n---\n${sentinel}\n`, SOURCE],
  ];
  for (const [label, text, expected] of cases) {
    const f = await fixture(t, text);
    const { code, value, errors } = await f.invoke(['--expected-source', expected]);
    assert.equal(code, 1, label);
    assert.equal(value.relation, 'unlinked', label);
    assert.equal(value.reason, 'source_mismatch', label);
    assert.equal(value.savedRevision, null, label);
    assert.equal(value.currentRevision, null, label);
    assert.equal(JSON.stringify({ value, errors }).includes(sentinel), false, label);
    assert.equal(JSON.stringify(value).includes(SOURCE), false, label);
  }
});

test('expected source rejects invalid UTF-8 note bytes', async (t) => {
  const f = await fixture(t, `---\nsource: ${SOURCE}\n---\nbody\n`);
  const corrupt = Buffer.concat([Buffer.from(`---\nsource: ${SOURCE}\n---\n`), Buffer.from([0xff, 0xfe]), Buffer.from('BODY_SENTINEL\n')]);
  await writeFile(path.join(f.vault, note), corrupt);
  const { code, value } = await f.invoke(['--expected-source', SOURCE]);
  assert.equal(code, 1);
  assert.equal(value.relation, 'unlinked');
  assert.equal(value.reason, 'source_mismatch');
  assert.equal(JSON.stringify(value).includes('BODY_SENTINEL'), false);
});

test('expected source rejects invalid CLI and direct input', async (t) => {
  const f = await fixture(t, `---\nsource: ${SOURCE}\n---\nbody\n`);
  assert.equal((await f.invoke(['--expected-source'])).code, 2);
  assert.equal((await f.invoke(['--expected-source', '--json'])).code, 2);
  assert.equal((await f.invoke(['--expected-source', SOURCE, '--expected-source', SOURCE])).code, 2);
  for (const expectedSource of ['', 'not-a-url', 'http://user:pass@example.com/', 'https://example.com/#fragment', 'has space', 'x'.repeat(2049), 7]) {
    const result = await readNoteEvidence({
      vaultRoot: f.vault, stateRoot: f.state, expectedVaultRoot: f.vault, expectedStateRoot: f.state,
      expectedHelperSha256: await helperHash(), publishTransaction: f.publish, relativePath: note, expectedSource,
    });
    assert.equal(result.relation, 'unlinked');
    assert.equal(result.reason, 'invalid_input');
  }
});

test('expected source fails when a post-publish edit changes the frontmatter source', async (t) => {
  const other = 'https://example.com/other';
  const first = `---\nsource: ${SOURCE}\n---\nfirst body\n`;
  const updated = `---\nsource: ${other}\n---\nupdated body\n`;
  const f = await fixture(t, first);
  await f.apply(updated, first);
  const staleSource = await f.invoke(['--expected-source', SOURCE]);
  assert.equal(staleSource.code, 1);
  assert.equal(staleSource.value.relation, 'unlinked');
  assert.equal(staleSource.value.reason, 'source_mismatch');
  const currentSource = await f.invoke(['--expected-source', other]);
  assert.equal(currentSource.code, 0);
  assert.equal(currentSource.value.relation, 'observed_transition');
});

test('expected source fails closed on path escape and symlinks', async (t) => {
  const f = await fixture(t, `---\nsource: ${SOURCE}\n---\nbody\n`);
  const escaped = await readNoteEvidence({
    vaultRoot: f.vault, stateRoot: f.state, expectedVaultRoot: f.vault, expectedStateRoot: f.state,
    expectedHelperSha256: await helperHash(), publishTransaction: f.publish, relativePath: '../outside.md', expectedSource: SOURCE,
  });
  assert.equal(escaped.relation, 'unlinked');
  assert.equal(escaped.reason, 'unsafe_path');
  for (const kind of ['note', 'directory']) {
    const g = await fixture(t, `---\nsource: ${SOURCE}\n---\nbody\n`);
    const outside = path.join(g.root, 'outside.md');
    await writeFile(outside, `---\nsource: ${SOURCE}\n---\noutside\n`);
    if (kind === 'note') {
      await rm(path.join(g.vault, note));
      await symlink(outside, path.join(g.vault, note));
    } else {
      const moved = path.join(g.root, 'moved-inbox');
      await rename(path.join(g.vault, 'inbox'), moved);
      await symlink(moved, path.join(g.vault, 'inbox'));
    }
    const result = await g.invoke(['--expected-source', SOURCE]);
    assert.equal(result.code, 1, kind);
    assert.equal(result.value.relation, 'unlinked', kind);
    assert.equal(result.value.reason, 'unsafe_path', kind);
  }
});

test('expected source fails closed on a FIFO note without blocking', async (t) => {
  const f = await fixture(t, `---\nsource: ${SOURCE}\n---\nbody\n`);
  await rm(path.join(f.vault, note));
  const made = spawnSync('mkfifo', [path.join(f.vault, note)], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.error?.message ?? made.stderr);
  const { code, value } = await f.invoke(['--expected-source', SOURCE]);
  assert.equal(code, 1);
  assert.equal(value.relation, 'unlinked');
  assert.equal(value.reason, 'evidence_unavailable');
});

test('expected local-only returns version 2 evidence bound to publish metadata and same-snapshot bytes', async (t) => {
  const localNote = '---\nlocal_only: true\ntitle: synthetic local\n---\nLOCAL_PRIVATE_BODY\n';
  const f = await fixture(t, localNote, { metadata: { publish_mode: 'local_only' } });
  const { code, value, errors } = await f.invoke(['--expected-local-only', '--expected-current-sha256', sha(localNote)]);
  assert.equal(code, 0);
  assert.deepEqual(Object.keys(value).sort(), ['backupSha256', 'beforeExists', 'classificationInput', 'currentRevision', 'localOnly', 'observedAt', 'reason', 'relation', 'savedRevision', 'transactionIds', 'version'].sort());
  assert.deepEqual({ ...value, observedAt: null }, {
    version: 2,
    relation: 'same_revision',
    savedRevision: sha(localNote),
    currentRevision: sha(localNote),
    transactionIds: [],
    backupSha256: null,
    observedAt: null,
    reason: null,
    beforeExists: false,
    localOnly: true,
    classificationInput: 'local_only',
  });
  assert.equal(JSON.stringify({ value, errors }).includes('LOCAL_PRIVATE_BODY'), false);

  const legacy = await f.invoke(['--expected-current-sha256', sha(localNote)]);
  assert.equal(legacy.code, 0);
  assert.equal(legacy.value.version, 1);
  assert.equal(Object.hasOwn(legacy.value, 'localOnly'), false);
  assert.equal(Object.keys(legacy.value).length, 8);

  const stale = await f.invoke(['--expected-local-only', '--expected-current-sha256', sha('other')]);
  assert.equal(stale.code, 1);
  assert.equal(stale.value.reason, 'stale_snapshot');
});

test('expected local-only fails closed on source publish, non-local bytes, and update journals', async (t) => {
  const localBytes = '---\nlocal_only: true\n---\nLOCAL_MISMATCH_BODY\n';
  const noMetadata = await fixture(t, localBytes);
  const noMetadataResult = await noMetadata.invoke(['--expected-local-only', '--expected-current-sha256', sha(localBytes)]);
  assert.equal(noMetadataResult.code, 1);
  assert.equal(noMetadataResult.value.version, 2);
  assert.equal(noMetadataResult.value.relation, 'unlinked');
  assert.equal(noMetadataResult.value.reason, 'local_only_mismatch');
  assert.equal(Object.hasOwn(noMetadataResult.value, 'beforeExists'), true);
  assert.equal(Object.hasOwn(noMetadataResult.value, 'localOnly'), true);
  assert.equal(Object.hasOwn(noMetadataResult.value, 'classificationInput'), true);
  assert.equal(JSON.stringify(noMetadataResult).includes('LOCAL_MISMATCH_BODY'), false);

  for (const [label, text] of [
    ['not local only', '---\nlocal_only: false\n---\nLOCAL_MISMATCH_BODY\n'],
    ['missing flag', '---\ntitle: no flag\n---\nLOCAL_MISMATCH_BODY\n'],
    ['source present', `---\nlocal_only: true\nsource: ${SOURCE}\n---\nLOCAL_MISMATCH_BODY\n`],
    ['malformed frontmatter', '---\nlocal_only: true\nbroken: [unclosed\n---\nLOCAL_MISMATCH_BODY\n'],
  ]) {
    const f = await fixture(t, text, { metadata: { publish_mode: 'local_only' } });
    const result = await f.invoke(['--expected-local-only', '--expected-current-sha256', sha(text)]);
    assert.equal(result.code, 1, label);
    assert.equal(result.value.version, 2, label);
    assert.equal(result.value.relation, 'unlinked', label);
    assert.equal(result.value.reason, 'local_only_mismatch', label);
    assert.equal(result.value.localOnly, false, label);
    assert.equal(result.value.classificationInput, null, label);
    assert.equal(JSON.stringify(result).includes('LOCAL_MISMATCH_BODY'), false, label);
  }

  const updated = '---\nlocal_only: true\n---\nLOCAL_UPDATED_BODY\n';
  const updatedFixture = await fixture(t, localBytes, { metadata: { publish_mode: 'local_only' } });
  const updateId = await updatedFixture.apply(updated, localBytes);
  const updateEvidence = await readNoteEvidence({
    vaultRoot: updatedFixture.vault,
    stateRoot: updatedFixture.state,
    expectedVaultRoot: updatedFixture.vault,
    expectedStateRoot: updatedFixture.state,
    expectedHelperSha256: await helperHash(),
    publishTransaction: updateId,
    relativePath: note,
    expectedCurrentSha256: sha(updated),
    expectedLocalOnly: true,
  });
  assert.equal(updateEvidence.version, 2);
  assert.equal(updateEvidence.relation, 'unlinked');
  assert.equal(updateEvidence.reason, 'local_only_mismatch');
  assert.equal(updateEvidence.beforeExists, true);
  assert.equal(updateEvidence.savedRevision, null);
  assert.equal(JSON.stringify(updateEvidence).includes('LOCAL_UPDATED_BODY'), false);
});

test('expected local-only cannot be combined with expected source', async (t) => {
  const localNote = '---\nlocal_only: true\n---\nLOCAL_BODY\n';
  const f = await fixture(t, localNote, { metadata: { publish_mode: 'local_only' } });
  const cliResult = await f.invoke(['--expected-local-only', '--expected-source', SOURCE]);
  assert.equal(cliResult.code, 2);
  const direct = await readNoteEvidence({
    vaultRoot: f.vault,
    stateRoot: f.state,
    expectedVaultRoot: f.vault,
    expectedStateRoot: f.state,
    expectedHelperSha256: await helperHash(),
    publishTransaction: f.publish,
    relativePath: note,
    expectedLocalOnly: true,
    expectedSource: SOURCE,
  });
  assert.equal(direct.relation, 'unlinked');
  assert.equal(direct.reason, 'invalid_input');
});

test('legacy one- and two-edge transitions expose byte lineage but not complete history', async (t) => {
  const f = await fixture(t);
  const first = await f.apply('next', 'saved');
  let result = await f.invoke();
  assert.equal(result.code, 0);
  assert.equal(result.value.relation, 'observed_transition');
  assert.equal(result.value.reason, 'incomplete_history');
  assert.equal(result.value.backupSha256, sha('saved'));
  assert.deepEqual(result.value.transactionIds, [first]);
  const second = await f.apply('last', 'next');
  result = await f.invoke();
  assert.equal(result.value.relation, 'observed_transition');
  assert.deepEqual(result.value.transactionIds, [first, second]);
  assert.equal(result.value.currentRevision, sha('last'));
});

test('missing, corrupted and pruned chain evidence fails closed', async (t) => {
  const f = await fixture(t);
  const first = await f.apply('next', 'saved');
  const backup = path.join(f.state, 'backups', first, note);
  await rm(backup);
  assert.equal((await f.invoke()).value.reason, 'missing_backup');
  await symlink(path.join(f.vault, note), backup);
  assert.equal((await f.invoke()).value.reason, 'unsafe_path');
  await rm(backup);
  await writeFile(backup, 'not saved');
  assert.equal((await f.invoke()).value.reason, 'broken_chain');
  await rm(path.join(f.state, 'transactions', `${first}.json`));
  assert.equal((await f.invoke()).value.reason, 'missing_chain');
});

test('surviving branches and moves do not produce transition evidence', async (t) => {
  const f = await fixture(t);
  const first = await f.apply('next', 'saved');
  const journalPath = path.join(f.state, 'transactions', `${first}.json`);
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  const branchPath = path.join(f.state, 'transactions', 'branch.json');
  await writeFile(branchPath, JSON.stringify({ ...journal, id: 'branch', entries: [{ ...journal.entries[0], after_hash: sha('branch') }] }));
  assert.equal((await f.invoke()).value.reason, 'broken_chain');
  await rm(branchPath);
  await writeFile(branchPath, JSON.stringify({ ...journal, id: 'branch', entries: [], move: { from: note, to: 'inbox/other.md' } }));
  assert.equal((await f.invoke()).value.reason, 'unsupported_move');
});

test('removing a historical competing branch cannot make the observed history complete', async (t) => {
  const f = await fixture(t);
  const id = await f.apply('next', 'saved');
  const journal = JSON.parse(await readFile(path.join(f.state, 'transactions', `${id}.json`), 'utf8'));
  const branch = path.join(f.state, 'transactions', 'pruned.json');
  await writeFile(branch, JSON.stringify({ ...journal, id: 'pruned', entries: [{ ...journal.entries[0], after_hash: sha('different') }] }));
  assert.equal((await f.invoke()).value.relation, 'unlinked');
  await rm(branch);
  const result = (await f.invoke()).value;
  assert.equal(result.relation, 'observed_transition');
  assert.equal(result.reason, 'incomplete_history');
});

test('malformed unrelated journals fail closed', async (t) => {
  const f = await fixture(t);
  await f.apply('1', 'saved');
  await writeFile(path.join(f.state, 'transactions', 'unrelated.json'), '{');
  assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
});

test('chains up to 64 links are observed and longer ones fail closed', async (t) => {
  const f = await fixture(t);
  const ids = [await f.apply('1', 'saved')];
  for (let n = 2; n <= 64; n += 1) ids.push(await f.apply(String(n), String(n - 1)));
  const { value } = await f.invoke();
  assert.equal(value.relation, 'observed_transition');
  assert.deepEqual(value.transactionIds, ids);
  await f.apply('65', '64');
  assert.equal((await f.invoke()).value.reason, 'broken_chain');
});

test('a state store with thousands of journals is read within the deadline', async (t) => {
  const f = await fixture(t);
  const id = await f.apply('next', 'saved');
  const journal = JSON.parse(await readFile(f.journal, 'utf8'));
  const directory = path.join(f.state, 'transactions');
  for (let start = 0; start < 5000; start += 250) {
    await Promise.all(Array.from({ length: 250 }, (_, offset) => {
      const unrelated = `unrelated-${start + offset}`;
      return writeFile(path.join(directory, `${unrelated}.json`), JSON.stringify({ ...journal, id: unrelated, entries: [{ ...journal.entries[0], path: `inbox/${unrelated}.md` }] }));
    }));
  }
  const { value } = await f.invoke();
  assert.equal(value.relation, 'observed_transition');
  assert.deepEqual(value.transactionIds, [id]);
});

test('unrelated journals that are not bounded regular files fail closed', async (t) => {
  const f = await fixture(t);
  await f.apply('next', 'saved');
  const unrelated = path.join(f.state, 'transactions', 'unrelated.json');
  await symlink(f.journal, unrelated);
  assert.equal((await f.invoke()).value.reason, 'unsafe_path');
  await rm(unrelated);
  await mkdir(unrelated);
  assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
  await rm(unrelated, { recursive: true });
  assert.equal(spawnSync('mkfifo', [unrelated]).status, 0);
  assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
  await rm(unrelated);
  await writeFile(unrelated, '');
  await truncate(unrelated, 1024 * 1024 + 1);
  assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
  await rm(unrelated);
  assert.equal((await f.invoke()).value.relation, 'observed_transition');
});

test('stale expected revision and mismatched canonical roots fail closed', async (t) => {
  const f = await fixture(t);
  const stale = await f.invoke(['--expected-current-sha256', sha('other')]);
  assert.equal(stale.value.reason, 'stale_snapshot');
  assert.equal(stale.code, 1);
  const wrongRoot = await f.invoke([], { stateRoot: () => f.root });
  assert.equal(wrongRoot.value.reason, 'evidence_unavailable');
});

test('root alias retarget and canonical directory replacement during evidence read fail closed', async (t) => {
  for (const kind of ['vault-alias', 'state-alias', 'vault-replaced', 'state-replaced']) {
    const f = await fixture(t);
    const isVault = kind.startsWith('vault');
    const target = isVault ? f.vault : f.state;
    const alias = path.join(f.root, 'alias');
    const alternate = path.join(f.root, 'alternate');
    await mkdir(alternate);
    await symlink(target, alias);
    const result = await readNoteEvidence({
      vaultRoot: isVault ? alias : f.vault,
      stateRoot: isVault ? f.state : alias,
      expectedVaultRoot: f.vault,
      expectedStateRoot: f.state,
      expectedHelperSha256: await helperHash(),
      publishTransaction: f.publish,
      relativePath: note,
    }, {
      afterFirstJournal: async () => {
        if (kind.endsWith('alias')) {
          await rm(alias);
          await symlink(alternate, alias);
        } else {
          await rename(target, `${target}-old`);
          await mkdir(target);
        }
      },
    });
    assert.equal(result.relation, 'unlinked', kind);
    assert.equal(result.reason, 'stale_snapshot', kind);
  }
});

test('array-valued hashes cannot be emitted or accepted in chain entries', async (t) => {
  const f = await fixture(t);
  const original = JSON.parse(await readFile(f.journal, 'utf8'));
  await writeFile(f.journal, JSON.stringify({ ...original, entries: [{ ...original.entries[0], after_hash: [sha('saved')] }] }));
  let result = (await f.invoke()).value;
  assert.equal(result.reason, 'broken_chain');
  assert.equal(result.savedRevision, null);
  await writeFile(f.journal, JSON.stringify(original));
  const id = await f.apply('next', 'saved');
  const edgePath = path.join(f.state, 'transactions', `${id}.json`);
  const edge = JSON.parse(await readFile(edgePath, 'utf8'));
  for (const field of ['before_hash', 'after_hash']) {
    await writeFile(edgePath, JSON.stringify({ ...edge, entries: [{ ...edge.entries[0], [field]: [edge.entries[0][field]] }] }));
    result = (await f.invoke()).value;
    assert.equal(result.reason, 'broken_chain', field);
    assert.equal(result.relation, 'unlinked');
  }
});

test('malformed config produces a closed diagnostic without private excerpts', async (t) => {
  const f = await fixture(t);
  const privateText = 'SECRET_CONFIG_SENTINEL';
  await writeFile(path.join(f.state, 'config.json'), `{\"vault_path\": \"${privateText}\" invalid}`);
  const output = [];
  const errors = [];
  const code = await runCli(['--config-root', f.state, 'note', 'evidence', '--publish-transaction', f.publish, '--path', note, '--expected-vault-root', f.vault, '--expected-state-root', f.state, '--expected-helper-sha256', await helperHash(), '--json'], {
    home: f.root,
    write: (value) => output.push(value),
    writeError: (value) => errors.push(value),
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(output[0]).reason, 'evidence_unavailable');
  assert.equal(JSON.stringify({ output, errors }).includes(privateText), false);
  assert.deepEqual(errors, []);
});

test('invalid journals and unsupported moves do not disclose content', async (t) => {
  const f = await fixture(t);
  const original = JSON.parse(await readFile(f.journal, 'utf8'));
  for (const mutated of [
    { ...original, status: 'pending' },
    { ...original, entries: [...original.entries, ...original.entries] },
    { ...original, entries: [{ ...original.entries[0], path: 'unrelated.md' }] },
  ]) {
    await writeFile(f.journal, JSON.stringify(mutated));
    const { value } = await f.invoke();
    assert.equal(value.reason, 'broken_chain');
    assert.equal(JSON.stringify(value).includes('unrelated.md'), false);
  }
  await writeFile(f.journal, JSON.stringify({ ...original, move: { from: note, to: 'elsewhere.md' } }));
  assert.equal((await f.invoke()).value.reason, 'unsupported_move');
  await writeFile(f.journal, '{invalid');
  assert.equal((await f.invoke()).value.reason, 'broken_chain');
});

test('rejects symlinked note and journal and oversized journal', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.vault, note));
  await symlink(f.journal, path.join(f.vault, note));
  assert.equal((await f.invoke()).value.reason, 'unsafe_path');
  await rm(path.join(f.vault, note));
  await writeFile(path.join(f.vault, note), 'saved');
  await rm(f.journal);
  await symlink(path.join(f.vault, note), f.journal);
  assert.equal((await f.invoke()).value.reason, 'unsafe_path');
  await rm(f.journal);
  await writeFile(f.journal, '');
  await truncate(f.journal, 1024 * 1024 + 1);
  assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
});

test('CLI rejects missing root bindings, invalid flags, and duplicate flags', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.invoke(['--json'])).code, 2);
  assert.equal((await f.invoke(['--unexpected'])).code, 2);
  assert.equal(await runCli(['note', 'evidence', '--publish-transaction', f.publish, '--path', note, '--json'], { write: () => {}, writeError: () => {} }), 2);
});

test('writer-accepted unrelated spaced and deep paths do not block observed lineage', async (t) => {
  const f = await fixture(t);
  const deep = `inbox/${Array(35).fill('d').join('/')}/deep.md`;
  const spaced = 'inbox/ other.md';
  await mkdir(path.dirname(path.join(f.vault, deep)), { recursive: true });
  await applyTransaction({
    vaultRoot: f.vault,
    stateRoot: f.state,
    lockRoot: path.join(f.root, 'locks'),
    writes: new Map([[spaced, 'unrelated'], [deep, 'deep unrelated']]),
    expected: new Map([[spaced, null], [deep, null]]),
  });
  const id = await f.apply('next', 'saved');
  const result = await f.invoke();
  assert.equal(result.code, 0);
  assert.equal(result.value.relation, 'observed_transition');
  assert.deepEqual(result.value.transactionIds, [id]);
  assert.equal(result.value.currentRevision, sha('next'));
});

test('requested writer-accepted spaced and deep paths retain exact identity', async (t) => {
  const f = await fixture(t);
  const paths = ['inbox/ spaced.md', `inbox/${Array(35).fill('d').join('/')}/deep.md`];
  for (const relativePath of paths) {
    await mkdir(path.dirname(path.join(f.vault, relativePath)), { recursive: true });
    const publish = await applyTransaction({
      vaultRoot: f.vault,
      stateRoot: f.state,
      lockRoot: path.join(f.root, 'locks'),
      writes: new Map([[relativePath, 'saved']]),
      expected: new Map([[relativePath, null]]),
    });
    const result = await readNoteEvidence({
      vaultRoot: f.vault, stateRoot: f.state, expectedVaultRoot: f.vault, expectedStateRoot: f.state,
      expectedHelperSha256: await helperHash(), publishTransaction: publish, relativePath,
    });
    assert.equal(result.relation, 'same_revision', relativePath);
    assert.equal(result.currentRevision, sha('saved'));
  }
});

test('malformed unrelated journal routing fails closed', async (t) => {
  const f = await fixture(t);
  await f.apply('next', 'saved');
  for (const extra of [
    { entries: [null], move: null },
    { entries: [{ path: 4 }], move: null },
    { entries: [], move: { from: 'other.md', to: null } },
    { entries: [{ path: 'inbox/../note.md' }], move: null },
    { entries: [{ path: '../other.md' }], move: null },
    { entries: [{ path: '/outside.md' }], move: null },
    { entries: [{ path: 'inbox//note.md' }], move: null },
    { entries: [], move: { from: '../other.md', to: 'note.md' } },
  ]) {
    await writeFile(path.join(f.state, 'transactions', 'unrelated.json'), JSON.stringify({ ...extra, id: 'unrelated' }));
    assert.equal((await f.invoke()).value.reason, 'evidence_unavailable');
  }
});

test('unsupported or untrusted helper digest cannot produce evidence', async (t) => {
  const f = await fixture(t);
  const result = await readNoteEvidence({
    vaultRoot: f.vault, stateRoot: f.state, expectedVaultRoot: f.vault, expectedStateRoot: f.state,
    expectedHelperSha256: '0'.repeat(64), publishTransaction: f.publish, relativePath: note,
  });
  assert.equal(result.relation, 'unlinked');
  assert.equal(result.reason, 'evidence_unavailable');
});

test('native reader remains attached to its root descriptor during ancestor replacement', async (t) => {
  const f = await fixture(t);
  const dir = await open(f.vault, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await rename(f.vault, `${f.vault}-original`);
    await mkdir(path.join(f.vault, 'inbox'), { recursive: true });
    await writeFile(path.join(f.vault, note), 'different');
    const child = spawnSync(helper, ['read', note, '1024'], { stdio: ['ignore', 'pipe', 'pipe', dir.fd] });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.toString(), 'saved');
    await rm(f.vault, { recursive: true });
    await rename(`${f.vault}-original`, f.vault);
  } finally {
    await dir.close();
  }
});

test('native reader rejects parent traversal and intermediate symlinks', async (t) => {
  const f = await fixture(t);
  const dir = await open(f.vault, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await symlink(f.root, path.join(f.vault, 'escape'));
    for (const relative of ['../state/secret', 'escape/state/secret']) {
      const child = spawnSync(helper, ['read', relative, '1024'], { stdio: ['ignore', 'pipe', 'pipe', dir.fd] });
      assert.notEqual(child.status, 0, relative);
      assert.equal(child.stdout.length, 0);
    }
  } finally {
    await dir.close();
  }
});

test('native reader rejects a moved intermediate directory replaced with an outside symlink', async (t) => {
  const f = await fixture(t);
  const dir = await open(f.vault, constants.O_RDONLY | constants.O_DIRECTORY);
  const moved = path.join(f.root, 'moved-inbox');
  try {
    await rename(path.join(f.vault, 'inbox'), moved);
    await symlink(moved, path.join(f.vault, 'inbox'));
    const child = spawnSync(helper, ['read', note, '1024'], { stdio: ['ignore', 'pipe', 'pipe', dir.fd] });
    assert.notEqual(child.status, 0);
    assert.equal(child.stdout.length, 0);
    await rm(path.join(f.vault, 'inbox'));
    await rename(moved, path.join(f.vault, 'inbox'));
  } finally {
    await dir.close();
  }
});
