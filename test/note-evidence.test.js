import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.js';
import { applyTransaction } from '../src/vault.js';

const note = 'inbox/note.md';
const sha = (value) => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'note-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  const locks = path.join(root, 'locks');
  await mkdir(path.join(vault, 'inbox'), { recursive: true });
  const apply = (text, expected) => applyTransaction({ vaultRoot: vault, stateRoot: state, lockRoot: locks, writes: new Map([[note, text]]), expected: new Map([[note, expected]]) });
  const publish = await apply('saved', null);
  const journal = path.join(state, 'transactions', `${publish}.json`);
  const args = ['note', 'evidence', '--publish-transaction', publish, '--path', note, '--expected-vault-root', vault, '--expected-state-root', state, '--json'];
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

test('legacy one- and two-edge chains stay incomplete even when backups exist', async (t) => {
  const f = await fixture(t);
  await f.apply('next', 'saved');
  let result = await f.invoke();
  assert.equal(result.code, 1);
  assert.equal(result.value.reason, 'incomplete_history');
  assert.deepEqual(result.value.transactionIds, []);
  await f.apply('last', 'next');
  result = await f.invoke();
  assert.equal(result.value.relation, 'unlinked');
  assert.equal(result.value.reason, 'incomplete_history');
});

test('stale expected revision and mismatched canonical roots fail closed', async (t) => {
  const f = await fixture(t);
  const stale = await f.invoke(['--expected-current-sha256', sha('other')]);
  assert.equal(stale.value.reason, 'stale_snapshot');
  assert.equal(stale.code, 1);
  const wrongRoot = await f.invoke([], { stateRoot: () => f.root });
  assert.equal(wrongRoot.value.reason, 'evidence_unavailable');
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
