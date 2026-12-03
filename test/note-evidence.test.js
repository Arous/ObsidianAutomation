import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.js';
import { readNoteEvidence, validateJournalRouting } from '../src/note-evidence.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'note-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  await mkdir(vault);
  await mkdir(state);
  return { root, vault, state };
}

test('malformed journal routing cannot be treated as unrelated', () => {
  for (const journal of [
    { entries: [null], move: null },
    { entries: [{}], move: null },
    { entries: [{ path: 123 }], move: null },
    { entries: [{ path: '' }], move: null },
    { entries: [], move: {} },
    { entries: [], move: { from: 'note.md', to: null } },
    { entries: [], move: { from: ['note.md'], to: 'other.md' } },
    { entries: [], move: false },
  ]) assert.throws(() => validateJournalRouting(journal), { code: 'evidence_unavailable' });
  assert.doesNotThrow(() => validateJournalRouting({ entries: [{ path: 'other.md' }], move: null }));
  assert.doesNotThrow(() => validateJournalRouting({ entries: [], move: { from: 'other.md', to: 'next.md' } }));
});

test('without descriptor-relative traversal evidence fails closed before any root or journal reads', async (t) => {
  const { root, vault, state } = await fixture(t);
  let readStarted = false;
  const result = await readNoteEvidence({
    vaultRoot: vault, stateRoot: state, expectedVaultRoot: vault, expectedStateRoot: state,
    publishTransaction: 'publish-id', relativePath: 'inbox/note.md',
  }, { afterFirstJournal: async () => { readStarted = true; } });
  assert.equal(readStarted, false);
  assert.deepEqual({ ...result, observedAt: null }, {
    version: 1, relation: 'unlinked', savedRevision: null, currentRevision: null,
    transactionIds: [], backupSha256: null, observedAt: null, reason: 'evidence_unavailable',
  });
  assert.equal(JSON.stringify(result).includes(root), false);
});

test('CLI returns closed metadata and refuses malformed arguments', async (t) => {
  const { vault, state } = await fixture(t);
  const args = ['note', 'evidence', '--publish-transaction', 'publish-id', '--path', 'inbox/note.md', '--expected-vault-root', vault, '--expected-state-root', state, '--json'];
  const output = [];
  const errors = [];
  const deps = { load: async () => ({ vault_path: vault }), stateRoot: () => state };
  assert.equal(await runCli(args, { deps, write: (value) => output.push(value), writeError: (value) => errors.push(value) }), 1);
  assert.equal(JSON.parse(output[0]).relation, 'unlinked');
  assert.equal(JSON.parse(output[0]).reason, 'evidence_unavailable');
  assert.deepEqual(errors, []);
  assert.equal(await runCli([...args, '--json'], { deps, write: () => {}, writeError: () => {} }), 2);
  assert.equal(await runCli(['note', 'evidence', '--publish-transaction', 'publish-id', '--path', 'inbox/note.md', '--json'], { deps, write: () => {}, writeError: () => {} }), 2);
});

test('malformed config produces a closed diagnostic without private excerpts', async (t) => {
  const { root, vault, state } = await fixture(t);
  const privateText = 'SECRET_CONFIG_SENTINEL';
  await writeFile(path.join(state, 'config.json'), `{"vault_path": "${privateText}" invalid}`);
  const output = [];
  const errors = [];
  const code = await runCli(['--config-root', state, 'note', 'evidence', '--publish-transaction', 'publish-id', '--path', 'inbox/note.md', '--expected-vault-root', vault, '--expected-state-root', state, '--json'], {
    home: root, write: (value) => output.push(value), writeError: (value) => errors.push(value),
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(output[0]).reason, 'evidence_unavailable');
  assert.equal(JSON.stringify({ output, errors }).includes(privateText), false);
  assert.deepEqual(errors, []);
});
