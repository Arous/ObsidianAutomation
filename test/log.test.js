import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as logModule from '../src/log.js';

const NOW = new Date('2026-08-21T12:00:00.000Z');

test('JSONL logs allow operational metadata but never body, prompts, or keys', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-log-'));
  const filePath = await logModule.writeLog(stateRoot, 'classified', {
    path: '10 노트/개발/a.md',
    status: 'classified',
    provider: 'openai',
    model: 'gpt-test',
    body: 'secret note body',
    api_key: 'sk-secret',
    messages: [{ content: 'secret prompt' }],
  }, { now: () => NOW });
  const line = await readFile(filePath, 'utf8');
  const value = JSON.parse(line);
  assert.deepEqual(value, {
    timestamp: NOW.toISOString(),
    event: 'classified',
    path: '10 노트/개발/a.md',
    status: 'classified',
    provider: 'openai',
    model: 'gpt-test',
  });
  assert.equal(line.includes('secret'), false);
});

test('retention deletes old logs and completed backups but preserves pending journals', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-retention-'));
  const logs = path.join(stateRoot, 'logs');
  const transactions = path.join(stateRoot, 'transactions');
  const backups = path.join(stateRoot, 'backups');
  await Promise.all([mkdir(logs), mkdir(transactions), mkdir(backups)]);
  const oldLog = path.join(logs, 'old.jsonl');
  await writeFile(oldLog, '{}\n');
  await utimes(oldLog, new Date('2026-08-01'), new Date('2026-08-01'));
  for (const [id, status] of [['done', 'committed'], ['pending', 'pending']]) {
    await mkdir(path.join(backups, id));
    await writeFile(path.join(backups, id, 'note.md'), 'backup');
    await writeFile(path.join(transactions, `${id}.json`), JSON.stringify({
      id, status, created_at: '2026-08-01T00:00:00.000Z',
    }));
  }

  await logModule.pruneRetention(stateRoot, {
    logRetentionDays: 7,
    backupRetentionDays: 7,
    now: () => NOW,
  });
  await assert.rejects(access(oldLog));
  await assert.rejects(access(path.join(backups, 'done')));
  await assert.rejects(access(path.join(transactions, 'done.json')));
  await access(path.join(backups, 'pending/note.md'));
  await access(path.join(transactions, 'pending.json'));
});

test('retention ignores a journal whose ID could escape the backup directory', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-retention-safe-'));
  await mkdir(path.join(stateRoot, 'transactions'));
  await mkdir(path.join(stateRoot, 'backups'));
  await mkdir(path.join(stateRoot, 'escape'));
  await writeFile(path.join(stateRoot, 'escape/sentinel'), 'keep');
  await writeFile(path.join(stateRoot, 'transactions/evil.json'), JSON.stringify({
    id: '../escape', status: 'committed', created_at: '2026-08-01T00:00:00.000Z',
  }));
  await logModule.pruneRetention(stateRoot, {
    logRetentionDays: 7, backupRetentionDays: 7, now: () => NOW,
  });
  assert.equal(await readFile(path.join(stateRoot, 'escape/sentinel'), 'utf8'), 'keep');
  await access(path.join(stateRoot, 'transactions/evil.json'));
});

test('invalid negative retention cannot delete backups', async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'obsidian-retention-invalid-'));
  await mkdir(path.join(stateRoot, 'transactions'));
  await mkdir(path.join(stateRoot, 'backups/keep'), { recursive: true });
  await writeFile(path.join(stateRoot, 'backups/keep/note.md'), 'keep');
  await writeFile(path.join(stateRoot, 'transactions/keep.json'), JSON.stringify({
    id: 'keep', status: 'committed', created_at: '2026-08-01T00:00:00.000Z',
  }));
  await assert.rejects(logModule.pruneRetention(stateRoot, {
    backupRetentionDays: -1, logRetentionDays: 7, now: () => NOW,
  }), { code: 'invalid_retention' });
  assert.equal(await readFile(path.join(stateRoot, 'backups/keep/note.md'), 'utf8'), 'keep');
});
