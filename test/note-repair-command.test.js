import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { runNoteRepairFrontmatter } from '../src/note-update.js';
import { applyTransaction, listTransactions, restoreTransaction } from '../src/vault.js';

const digest = (text) => createHash('sha256').update(text).digest('hex');
const before = '---\nsource_title: Private: title\nlocal_only: true\nclassification_input_policy: never\n---\nPrivate body.\n';

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'note-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  const lockRoot = path.join(root, 'locks');
  const relativePath = '90 검토/로컬 전용/sample note.md';
  const file = path.join(vault, relativePath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, before);
  const config = { ...defaultConfig({ home: root }), vault_path: vault };
  const run = (options = {}) => runNoteRepairFrontmatter({
    config, stateRoot, relativePath, expectedSha256: digest(before), quoteField: 'source_title',
    activation: async () => ({ active: false }), lockRoot, ...options,
  });
  return { root, vault, stateRoot, lockRoot, file, relativePath, run };
}

test('dry-run leaves the note and state untouched; apply records restorable evidence', async (t) => {
  const f = await workspace(t);
  const preview = await f.run();
  assert.equal(preview.status, 'dry-run');
  assert.equal(await readFile(f.file, 'utf8'), before);
  await assert.rejects(stat(f.stateRoot), { code: 'ENOENT' });
  const result = await f.run({ dryRun: false });
  const after = await readFile(f.file, 'utf8');
  assert.equal(result.status, 'repaired');
  assert.equal(result.classification_input, 'held');
  assert.equal(result.before_sha256, digest(before));
  assert.equal(result.after_sha256, digest(after));
  assert.equal(parseNote(after).body, 'Private body.\n');
  assert.equal(parseNote(after).data.classification_input_policy, 'never');
  assert.equal(parseNote(after).data.local_only, true);
  assert.equal(await readFile(path.join(f.stateRoot, 'backups', result.transaction_id, f.relativePath), 'utf8'), before);
  const [journal] = await listTransactions(f.stateRoot);
  assert.equal(journal.status, 'committed');
  assert.equal(journal.entries[0].before_hash, digest(before));
  assert.equal(journal.entries[0].after_hash, digest(after));
  await restoreTransaction({ vaultRoot: f.vault, stateRoot: f.stateRoot, transactionId: result.transaction_id, lockRoot: f.lockRoot });
  assert.equal(await readFile(f.file, 'utf8'), before);
});

test('rejects stale hashes, invalid options and paths without writing', async (t) => {
  const f = await workspace(t);
  for (const [options, code] of [
    [{ expectedSha256: 'wrong' }, 'invalid_expected_sha256'],
    [{ expectedSha256: '0'.repeat(64) }, 'stale_transaction'],
    [{ quoteField: 'local_only' }, 'invalid_repair_field'],
    [{ relativePath: '../outside.md' }, 'invalid_path'],
    [{ relativePath: 'unmanaged/note.md' }, 'path_outside_managed_roots'],
    [{ activation: async () => { throw Object.assign(new Error(), { code: 'unprotected_writer' }); } }, 'unprotected_writer'],
  ]) await assert.rejects(f.run({ dryRun: false, ...options }), { code });
  assert.equal(await readFile(f.file, 'utf8'), before);
  assert.deepEqual(await listTransactions(f.stateRoot), []);
});

test('rechecks bytes under the transaction lock after the initial plan', async (t) => {
  const f = await workspace(t);
  const changed = before + 'Concurrent edit.\n';
  await assert.rejects(f.run({
    dryRun: false,
    apply: async (options) => {
      await applyTransaction({ vaultRoot: f.vault, stateRoot: f.stateRoot, lockRoot: f.lockRoot,
        writes: new Map([[f.relativePath, changed]]), expected: new Map([[f.relativePath, before]]) });
      return applyTransaction(options);
    },
  }), { code: 'stale_transaction' });
  assert.equal(await readFile(f.file, 'utf8'), changed);
  assert.equal((await listTransactions(f.stateRoot)).length, 1);
});

test('transaction verification failure restores the original malformed note', async (t) => {
  const f = await workspace(t);
  await assert.rejects(f.run({
    dryRun: false,
    apply: (options) => applyTransaction({ ...options, postApply: () => { throw new Error('verification_failed'); } }),
  }), /verification_failed/u);
  assert.equal(await readFile(f.file, 'utf8'), before);
});

test('refuses symlinks and invalid UTF-8', async (t) => {
  const f = await workspace(t);
  const target = path.join(f.root, 'outside.md');
  await writeFile(target, before);
  await unlink(f.file);
  await symlink(target, f.file);
  await assert.rejects(f.run({ dryRun: false }), { code: 'invalid_path' });
  assert.equal(await readFile(target, 'utf8'), before);
  await unlink(f.file);
  const internal = path.join(f.vault, 'internal.md');
  await writeFile(internal, before);
  await symlink(internal, f.file);
  await assert.rejects(f.run({ dryRun: false }), { code: 'symlink_not_supported' });
  assert.equal(await readFile(internal, 'utf8'), before);
  await unlink(f.file);
  await writeFile(f.file, Buffer.from([0xff]));
  await assert.rejects(f.run({ dryRun: false }), { code: 'invalid_encoding' });
});
