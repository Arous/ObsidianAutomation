import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

import { parseNote } from '../src/note.js';
import * as vault from '../src/vault.js';

async function tempVault() {
  const root = await mkdtemp(path.join(tmpdir(), 'obsidian-vault-'));
  await mkdir(path.join(root, '00 수집함'), { recursive: true });
  await mkdir(path.join(root, '10 노트'), { recursive: true });
  await mkdir(path.join(root, '90 검토'), { recursive: true });
  return root;
}

function markdown(data, body = '# 제목\n\n본문') {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body}\n`;
}

test('Obsidian CLI movement starts the app when needed and emits the documented command', async () => {
  const calls = [];
  const run = async (command, args) => calls.push([command, args]);
  await vault.moveWithObsidian({
    vaultName: 'dev',
    from: '00 수집함/원본.md',
    to: '10 노트/개발/새 제목.md',
    appRunning: async () => false,
    run,
  });
  assert.deepEqual(calls, [
    ['open', ['-a', 'Obsidian']],
    ['obsidian', ['vault=dev', 'move', 'path=00 수집함/원본.md', 'to=10 노트/개발/새 제목.md']],
  ]);
});

test('a newly launched Obsidian gets a short readiness retry before movement fails', async () => {
  let cliAttempts = 0;
  let waits = 0;
  await vault.moveWithObsidian({
    vaultName: 'dev', from: '00 수집함/a.md', to: '10 노트/a.md',
    appRunning: async () => false,
    delay: async () => { waits += 1; },
    run: async (command) => {
      if (command !== 'obsidian') return;
      cliAttempts += 1;
      if (cliAttempts < 3) throw new Error('app not ready');
    },
  });
  assert.equal(cliAttempts, 3);
  assert.equal(waits, 2);
});

test('subject Base plans contain OR membership and do not overwrite existing files', async () => {
  const { loadTaxonomy } = await import('../src/taxonomy.js');
  const root = await tempVault();
  await mkdir(path.join(root, '95 베이스'));
  const basePath = path.join(root, '95 베이스', '개발 워크플로.base');
  await writeFile(basePath, 'user: edit\n');
  const files = vault.buildSubjectBases({ taxonomy: await loadTaxonomy(), basesPath: '95 베이스', indexPath: '95 베이스/주제별 찾아보기.md' });
  const base = YAML.parse(files.get('95 베이스/개발 워크플로.base'));
  assert.deepEqual(base.filters.or, ['primary_topic == \"개발 워크플로\"', 'secondary_topics.contains(\"개발 워크플로\")']);
  assert.deepEqual(base.views[0].order, ['file.name', 'note.summary', 'note.resource_form', 'formula.role', 'note.secondary_topics']);
  assert.equal(files.size, 21);
  assert.match(files.get('95 베이스/주제별 찾아보기.md'), /개발 워크플로/u);
  assert.equal(await readFile(basePath, 'utf8'), 'user: edit\n');
});

test('subject Bases are staged outside the vault and never replace existing files', async (t) => {
  const { loadTaxonomy } = await import('../src/taxonomy.js');
  const root = await tempVault();
  const staging = await mkdtemp(path.join(tmpdir(), 'subject-bases-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(staging, { recursive: true, force: true })]));
  const args = { taxonomy: await loadTaxonomy(), vaultRoot: root, stagingRoot: staging, basesPath: '95 베이스', indexPath: '95 베이스/주제별 찾아보기.md' };
  assert.deepEqual(await vault.stageSubjectBases(args), { count: 21 });
  const file = path.join(staging, '95 베이스/개발 워크플로.base');
  const original = await readFile(file, 'utf8');
  await assert.rejects(vault.stageSubjectBases(args), { code: 'destination_exists' });
  assert.equal(await readFile(file, 'utf8'), original);
  await assert.rejects(vault.stageSubjectBases({ ...args, stagingRoot: root }), { code: 'unsafe_staging_root' });
});

test('relations update both sides, leave locked targets untouched, and can be restored', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.automation-state');
  const originals = {
    '10 노트/A.md': markdown({ title: 'A', related_notes: ['[[B]]'] }),
    '10 노트/B.md': markdown({ title: 'B', related_notes: ['[[A]]'] }),
    '10 노트/C.md': markdown({ title: 'C', related_notes: [] }),
    '10 노트/D.md': markdown({ title: 'D', related_notes: [], classification_locked: true }),
  };
  await Promise.all(Object.entries(originals).map(([relative, content]) => writeFile(path.join(root, relative), content)));

  const transactionId = await vault.syncRelations({
    vaultRoot: root,
    stateRoot,
    currentPath: '10 노트/A.md',
    currentLink: '[[A]]',
    desiredLinks: ['[[C]]', '[[D]]'],
    candidatePaths: new Map([
      ['[[B]]', '10 노트/B.md'],
      ['[[C]]', '10 노트/C.md'],
      ['[[D]]', '10 노트/D.md'],
    ]),
  });

  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/A.md'), 'utf8')).data.related_notes, ['[[C]]', '[[D]]']);
  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/B.md'), 'utf8')).data.related_notes, []);
  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/C.md'), 'utf8')).data.related_notes, ['[[A]]']);
  assert.equal(await readFile(path.join(root, '10 노트/D.md'), 'utf8'), originals['10 노트/D.md']);

  await vault.restoreTransaction({ vaultRoot: root, stateRoot, transactionId });
  for (const [relative, content] of Object.entries(originals)) {
    assert.equal(await readFile(path.join(root, relative), 'utf8'), content);
  }
});

test('relation sync skips rewriting notes whose links are already correct', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.automation-state');
  const originals = {
    '10 노트/A.md': markdown({ title: 'A', related_notes: ['[[B]]', '[[C]]'] }),
    '10 노트/B.md': markdown({ title: 'B', related_notes: ['[[A]]'] }),
    '10 노트/C.md': markdown({ title: 'C', related_notes: ['[[A]]'] }),
  };
  await Promise.all(Object.entries(originals).map(([relative, content]) => writeFile(path.join(root, relative), content)));
  const mtimes = new Map();
  for (const relative of Object.keys(originals)) {
    mtimes.set(relative, (await stat(path.join(root, relative))).mtimeMs);
  }

  const transactionId = await vault.syncRelations({
    vaultRoot: root,
    stateRoot,
    currentPath: '10 노트/A.md',
    currentLink: '[[A]]',
    desiredLinks: ['[[B]]', '[[C]]'],
    candidatePaths: new Map([
      ['[[B]]', '10 노트/B.md'],
      ['[[C]]', '10 노트/C.md'],
    ]),
  });

  assert.equal(transactionId, null);
  for (const [relative, content] of Object.entries(originals)) {
    assert.equal(await readFile(path.join(root, relative), 'utf8'), content);
    assert.equal((await stat(path.join(root, relative))).mtimeMs, mtimes.get(relative));
  }
  assert.equal(await vault.listTransactions(stateRoot).then((list) => list.length), 0);
});

test('relation sync rewrites only the sides whose links actually change', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.automation-state');
  const originals = {
    '10 노트/A.md': markdown({ title: 'A', related_notes: ['[[B]]', '[[C]]'] }),
    '10 노트/B.md': markdown({ title: 'B', related_notes: ['[[A]]'] }),
    '10 노트/C.md': markdown({ title: 'C', related_notes: ['[[A]]'] }),
  };
  await Promise.all(Object.entries(originals).map(([relative, content]) => writeFile(path.join(root, relative), content)));
  await writeFile(path.join(root, '10 노트/D.md'), markdown({ title: 'D', related_notes: [] }));
  const bBefore = (await stat(path.join(root, '10 노트/B.md'))).mtimeMs;

  await vault.syncRelations({
    vaultRoot: root,
    stateRoot,
    currentPath: '10 노트/A.md',
    currentLink: '[[A]]',
    desiredLinks: ['[[B]]', '[[D]]'],
    candidatePaths: new Map([
      ['[[B]]', '10 노트/B.md'],
      ['[[C]]', '10 노트/C.md'],
      ['[[D]]', '10 노트/D.md'],
    ]),
  });

  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/A.md'), 'utf8')).data.related_notes, ['[[B]]', '[[D]]']);
  assert.equal(await readFile(path.join(root, '10 노트/B.md'), 'utf8'), originals['10 노트/B.md']);
  assert.equal((await stat(path.join(root, '10 노트/B.md'))).mtimeMs, bBefore);
  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/C.md'), 'utf8')).data.related_notes, []);
  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/D.md'), 'utf8')).data.related_notes, ['[[A]]']);
});

test('a rewritten note keeps its original modification time', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const note = '10 노트/a.md';
  await writeFile(path.join(root, note), 'before');
  const original = new Date('2020-01-02T03:04:05.678Z');
  await utimes(path.join(root, note), original, original);

  const transactionId = await vault.applyTransaction({
    vaultRoot: root, stateRoot, writes: new Map([[note, 'after']]),
  });

  assert.ok(transactionId);
  const times = await stat(path.join(root, note));
  assert.equal(await readFile(path.join(root, note), 'utf8'), 'after');
  assert.ok(Math.abs(times.mtimeMs - original.getTime()) < 0.01);
});

test('relation updates change content but preserve modification time', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.automation-state');
  await writeFile(path.join(root, '10 노트/A.md'), markdown({ title: 'A', related_notes: [] }));
  await writeFile(path.join(root, '10 노트/B.md'), markdown({ title: 'B', related_notes: [] }));
  const original = new Date('2021-05-05T05:05:05.000Z');
  await utimes(path.join(root, '10 노트/B.md'), original, original);

  await vault.syncRelations({
    vaultRoot: root,
    stateRoot,
    currentPath: '10 노트/A.md',
    currentLink: '[[A]]',
    desiredLinks: ['[[B]]'],
    candidatePaths: new Map([['[[B]]', '10 노트/B.md']]),
  });

  assert.deepEqual(parseNote(await readFile(path.join(root, '10 노트/B.md'), 'utf8')).data.related_notes, ['[[A]]']);
  assert.equal((await stat(path.join(root, '10 노트/B.md'))).mtimeMs, original.getTime());
});

test('ordinary restore refuses moved transactions without reversing any file', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.automation-state');
  const source = '00 수집함/a.md';
  const destination = '10 노트/a.md';
  const related = '10 노트/b.md';
  await writeFile(path.join(root, source), 'original-a');
  await writeFile(path.join(root, related), 'original-b');

  const transactionId = await vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'changed-a'], [related, 'changed-b']]),
    move: { from: source, to: destination },
    moveFile: (from, to) => rename(path.join(root, from), path.join(root, to)),
  });
  await assert.rejects(access(path.join(root, source)));
  assert.equal(await readFile(path.join(root, destination), 'utf8'), 'changed-a');

  const listed = await vault.listTransactions(stateRoot);
  assert.equal(listed[0].id, transactionId);
  await assert.rejects(vault.restoreTransaction({
    vaultRoot: root, stateRoot, transactionId,
    moveFile: async () => assert.fail('must not reverse an unverified move'),
  }), { code: 'subject_restore_requires_reconciliation' });
  assert.equal(await readFile(path.join(root, destination), 'utf8'), 'changed-a');
  assert.equal(await readFile(path.join(root, related), 'utf8'), 'changed-b');
});

test('restore refuses to erase edits made after a committed transaction', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const note = '10 노트/a.md';
  await writeFile(path.join(root, note), 'before');
  const transactionId = await vault.applyTransaction({
    vaultRoot: root, stateRoot, writes: new Map([[note, 'automated']]),
  });
  await writeFile(path.join(root, note), 'user edit');
  await assert.rejects(vault.restoreTransaction({
    vaultRoot: root, stateRoot, transactionId,
  }), { code: 'restore_conflict' });
  assert.equal(await readFile(path.join(root, note), 'utf8'), 'user edit');
});

test('restore refuses to overwrite a new source when a moved destination disappeared', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/a.md';
  const destination = '10 노트/a.md';
  await writeFile(path.join(root, source), 'before');
  const transactionId = await vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'automated']]),
    move: { from: source, to: destination },
    moveFile: (from, to) => rename(path.join(root, from), path.join(root, to)),
  });
  await rm(path.join(root, destination));
  await writeFile(path.join(root, source), 'new unrelated note');
  await assert.rejects(vault.restoreTransaction({ vaultRoot: root, stateRoot, transactionId }), {
    code: 'subject_restore_requires_reconciliation',
  });
  assert.equal(await readFile(path.join(root, source), 'utf8'), 'new unrelated note');
});

test('transactions reject stale preimages and existing move destinations before writing', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/a.md';
  const destination = '10 노트/a.md';
  await writeFile(path.join(root, source), 'current');
  await assert.rejects(vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'automated']]),
    expected: new Map([[source, 'stale']]),
  }), { code: 'stale_transaction' });
  assert.equal(await readFile(path.join(root, source), 'utf8'), 'current');

  await writeFile(path.join(root, destination), 'keep');
  await assert.rejects(vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'automated']]),
    move: { from: source, to: destination },
  }), { code: 'destination_exists' });
  assert.equal(await readFile(path.join(root, source), 'utf8'), 'current');
  assert.equal(await readFile(path.join(root, destination), 'utf8'), 'keep');
});

test('a failed unmoved transaction rolls back without invoking a reverse move', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/a.md';
  await writeFile(path.join(root, source), 'before');
  await assert.rejects(vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'automated']]),
    move: { from: source, to: '10 노트/a.md' },
    moveFile: async () => {},
  }), { code: 'move_verification_failed' });
  assert.equal(await readFile(path.join(root, source), 'utf8'), 'before');
  assert.equal((await vault.listTransactions(stateRoot))[0].status, 'restored');
});

test('an unmarked legacy move is held without invoking a reverse mover', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/a.md';
  const destination = '10 노트/a.md';
  await writeFile(path.join(root, source), 'before');
  const transactionId = await vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'after']]),
    move: { from: source, to: destination },
    moveFile: (from, to) => rename(path.join(root, from), path.join(root, to)),
  });
  const journalPath = path.join(stateRoot, 'transactions', `${transactionId}.json`);
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  delete journal.subject_move;
  await writeFile(journalPath, JSON.stringify(journal));
  await assert.rejects(vault.restoreTransaction({
    vaultRoot: root, stateRoot, transactionId, moveFile: async () => assert.fail('must not reverse'),
  }), { code: 'subject_restore_requires_reconciliation' });
  await assert.rejects(access(path.join(root, source)));
  assert.equal(await readFile(path.join(root, destination), 'utf8'), 'after');
  assert.equal((await vault.listTransactions(stateRoot))[0].status, 'committed');
});

test('restore transaction IDs cannot escape the state directory', async () => {
  const root = await tempVault();
  await assert.rejects(vault.restoreTransaction({
    vaultRoot: root,
    stateRoot: path.join(root, '.state'),
    transactionId: '../outside',
  }), { code: 'unsafe_transaction_id' });
});

test('buildSubjectBases does not emit YAML line wraps for long Korean/English subject names', () => {
  const longSubjectName = '에이전트 기반 웹 자동화 관측기와 코드 그래프 검증기를 결합한 Long-Running Multi-Agent Pipeline Architecture 및 교차 주제 융합 설계 예시';
  assert.ok(longSubjectName.length > 80, 'test subject name must exceed 80 columns');
  const files = vault.buildSubjectBases({
    taxonomy: {
      subjectNames: [longSubjectName],
      subjects: [{ name: longSubjectName }],
    },
    basesPath: '95 베이스',
    indexPath: '95 베이스/주제별 찾아보기.md',
  });
  const baseYaml = files.get(`95 베이스/${longSubjectName}.base`);
  assert.ok(baseYaml, 'generated base file should exist');
  assert.equal(baseYaml.includes('\\\n'), false, 'buildSubjectBases must not emit YAML backslash line-wraps');
  assert.ok(baseYaml.includes(longSubjectName), 'long subject name must remain intact on a single line');
  const parsed = YAML.parse(baseYaml);
  assert.deepEqual(parsed.filters.or, [
    `primary_topic == ${JSON.stringify(longSubjectName)}`,
    `secondary_topics.contains(${JSON.stringify(longSubjectName)})`,
  ]);
  assert.equal(parsed.formulas.role, `if(primary_topic == ${JSON.stringify(longSubjectName)}, "대표", "연관")`);
  assert.equal(parsed.views[0].name, longSubjectName);
});

test('moveWithObsidian passes SIGKILL timeout signal on running and cold-start paths', async () => {
  const callsRunning = [];
  await vault.moveWithObsidian({
    vaultName: 'dev',
    from: '00 수집함/a.md',
    to: '10 노트/a.md',
    appRunning: async () => true,
    run: async (cmd, args, opts) => { callsRunning.push({ cmd, args, opts }); return { stdout: '' }; },
  });
  assert.deepEqual(callsRunning, [{
    cmd: 'obsidian',
    args: ['vault=dev', 'move', 'path=00 수집함/a.md', 'to=10 노트/a.md'],
    opts: { timeout: 30_000, killSignal: 'SIGKILL' },
  }]);

  const callsCold = [];
  await vault.moveWithObsidian({
    vaultName: 'dev',
    from: '00 수집함/a.md',
    to: '10 노트/a.md',
    appRunning: async () => false,
    delay: async () => {},
    run: async (cmd, args, opts) => {
      callsCold.push({ cmd, args, opts });
      if (cmd === 'obsidian' && callsCold.length === 2) throw new Error('not ready yet');
      return { stdout: '' };
    },
  });
  assert.equal(callsCold.length, 3);
  assert.deepEqual(callsCold[0].opts, { timeout: 10_000, killSignal: 'SIGKILL' });
  assert.deepEqual(callsCold[1].opts, { timeout: 30_000, killSignal: 'SIGKILL' });
  assert.deepEqual(callsCold[2].opts, { timeout: 30_000, killSignal: 'SIGKILL' });
});

test('deferMoveVerification waits for async rename completion and still fails closed after 120 checks', async () => {
  const root = await tempVault();
  const stateRoot = path.join(root, '.state');
  const source = '00 수집함/async.md';
  const destination = '10 노트/async.md';
  await writeFile(path.join(root, source), 'before');
  let waits = 0;
  const txId = await vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[source, 'after']]),
    move: { from: source, to: destination },
    subjectMove: true,
    deferMoveVerification: true,
    rollbackOnFailure: false,
    moveFile: async () => {},
    moveVerifyDelay: async (ms) => {
      assert.equal(ms, 500);
      waits += 1;
      if (waits === 3) await rename(path.join(root, source), path.join(root, destination));
    },
    postApply: async () => createHash('sha256').update('after').digest('hex'),
  });
  assert.equal(waits, 3);
  assert.equal((await vault.listTransactions(stateRoot)).find((item) => item.id === txId).status, 'committed');

  const stuckSource = '00 수집함/stuck.md';
  const stuckDest = '10 노트/stuck.md';
  await writeFile(path.join(root, stuckSource), 'before');
  let stuckWaits = 0;
  await assert.rejects(vault.applyTransaction({
    vaultRoot: root,
    stateRoot,
    writes: new Map([[stuckSource, 'after']]),
    move: { from: stuckSource, to: stuckDest },
    subjectMove: true,
    deferMoveVerification: true,
    rollbackOnFailure: false,
    moveFile: async () => {},
    moveVerifyDelay: async (ms) => {
      assert.equal(ms, 500);
      stuckWaits += 1;
    },
    postApply: async () => assert.fail('postApply must not run when move never completed'),
  }), { code: 'move_verification_failed' });
  assert.equal(stuckWaits, 119);
  assert.equal(await readFile(path.join(root, stuckSource), 'utf8'), 'after');
});
