import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PAPER_AXES,
  addPaperAxis,
  listPaperAxes,
  loadPaperAxes,
  mutePaperAxis,
  openSynapseDb,
  paperAxesFilePath,
  setPaperAxisStatus,
} from '../src/synapse/index.js';

test('DEFAULT_PAPER_AXES seeds all 5 axes with frozen policies, quotas, and empty excludeKeywords', () => {
  assert.equal(Object.isFrozen(DEFAULT_PAPER_AXES), true);
  assert.deepEqual(
    DEFAULT_PAPER_AXES.map((a) => ({
      id: a.id,
      status: a.status,
      policy: a.handoff_policy,
      threshold: a.handoff_threshold,
      quota: a.daily_quota,
      excluded: a.excludeKeywords,
    })),
    [
      { id: 'memory_context', status: 'active', policy: 'always', threshold: 8, quota: 2, excluded: [] },
      { id: 'harness', status: 'active', policy: 'threshold', threshold: 8, quota: 2, excluded: [] },
      { id: 'tool_boundary', status: 'active', policy: 'threshold', threshold: 8, quota: 2, excluded: [] },
      { id: 'self_eval', status: 'active', policy: 'threshold', threshold: 8, quota: 1, excluded: [] },
      { id: 'overconfidence_calibration', status: 'active', policy: 'threshold', threshold: 8, quota: 1, excluded: [] },
    ],
  );
});

test('paper-axes dry-run safety, 0600 atomic writes, add/pause/resume/exclude/mute, and strict validation', async (t) => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'synapse-axes-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const axesFile = paperAxesFilePath(stateRoot);
  assert.equal(existsSync(axesFile), false);

  const initial = loadPaperAxes({ stateRoot });
  assert.equal(initial.source, 'defaults');
  assert.equal(initial.axes.length, 5);

  // Dry-run addPaperAxis (default apply: false) does NOT touch disk.
  const dryAdd = addPaperAxis({
    stateRoot,
    id: 'agent_routing',
    label: '멀티모델 라우팅 · 비용 최적화',
    handoff_policy: 'threshold',
    handoff_threshold: 7.5,
    daily_quota: 2,
    queryTerms: ['model routing', 'llm router'],
    keywords: ['model routing', 'llm router', 'cascade routing'],
  });
  assert.equal(dryAdd.mode, 'dry_run');
  assert.equal(dryAdd.applied, false);
  assert.equal(existsSync(axesFile), false);

  // Apply addPaperAxis writes 0600 paper-axes.json atomically.
  const appliedAdd = addPaperAxis({
    stateRoot,
    id: 'agent_routing',
    label: '멀티모델 라우팅 · 비용 최적화',
    handoff_policy: 'threshold',
    handoff_threshold: 7.5,
    daily_quota: 2,
    queryTerms: ['model routing', 'llm router'],
    keywords: ['model routing', 'llm router', 'cascade routing'],
    apply: true,
    now: () => new Date('2026-12-17T03:00:00.000Z'),
  });
  assert.equal(appliedAdd.mode, 'apply');
  assert.equal(appliedAdd.applied, true);
  assert.equal(existsSync(axesFile), true);
  const fileStat = await stat(axesFile);
  assert.equal(fileStat.mode & 0o777, 0o600);

  // Duplicate id rejected.
  assert.throws(
    () => addPaperAxis({
      stateRoot,
      id: 'agent_routing',
      label: 'Dup',
      queryTerms: ['router'],
      keywords: ['router'],
      apply: true,
    }),
    (err) => err?.code === 'axis_already_exists',
  );

  // Status transitions: pause -> resume -> exclude (dry-run vs apply).
  const dryPause = setPaperAxisStatus({ stateRoot, id: 'self_eval', status: 'paused' });
  assert.equal(dryPause.mode, 'dry_run');
  assert.equal(loadPaperAxes({ stateRoot }).by_id.self_eval.status, 'active');

  const paused = setPaperAxisStatus({ stateRoot, id: 'self_eval', status: 'paused', apply: true });
  assert.equal(paused.previous_status, 'active');
  assert.equal(paused.axis.status, 'paused');
  assert.equal(loadPaperAxes({ stateRoot }).by_id.self_eval.status, 'paused');

  const resumed = setPaperAxisStatus({ stateRoot, id: 'self_eval', status: 'active', apply: true });
  assert.equal(resumed.previous_status, 'paused');
  assert.equal(resumed.axis.status, 'active');

  const excluded = setPaperAxisStatus({ stateRoot, id: 'overconfidence_calibration', status: 'excluded', apply: true });
  assert.equal(excluded.axis.status, 'excluded');

  // Mute keywords (dry-run, append + case-insensitive dedup, replace).
  const dryMute = mutePaperAxis({ stateRoot, id: 'memory_context', excludeKeywords: ['medical', 'survey'] });
  assert.equal(dryMute.mode, 'dry_run');
  assert.deepEqual(loadPaperAxes({ stateRoot }).by_id.memory_context.excludeKeywords, []);

  const muted1 = mutePaperAxis({
    stateRoot,
    id: 'memory_context',
    excludeKeywords: ['medical', 'Survey'],
    apply: true,
  });
  assert.deepEqual(muted1.axis.excludeKeywords, ['medical', 'Survey']);

  const muted2 = mutePaperAxis({
    stateRoot,
    id: 'memory_context',
    excludeKeywords: ['SURVEY', 'robotics'],
    apply: true,
  });
  assert.deepEqual(muted2.added_keywords, ['robotics']);
  assert.deepEqual(muted2.axis.excludeKeywords, ['medical', 'Survey', 'robotics']);

  const mutedReplace = mutePaperAxis({
    stateRoot,
    id: 'memory_context',
    excludeKeywords: ['clinical'],
    replace: true,
    apply: true,
  });
  assert.deepEqual(mutedReplace.axis.excludeKeywords, ['clinical']);

  // Unknown axis errors.
  assert.throws(
    () => setPaperAxisStatus({ stateRoot, id: 'missing_axis', status: 'paused' }),
    (err) => err?.code === 'axis_not_found',
  );
  assert.throws(
    () => mutePaperAxis({ stateRoot, id: 'missing_axis', excludeKeywords: ['noise'] }),
    (err) => err?.code === 'axis_not_found',
  );

  // Strict schema validation matrix.
  const validBase = {
    stateRoot,
    id: 'valid_slug_2',
    label: 'Valid',
    status: 'active',
    handoff_policy: 'threshold',
    handoff_threshold: 8.0,
    daily_quota: 2,
    queryTerms: ['term one'],
    keywords: ['kw one'],
    excludeKeywords: [],
  };

  for (const [override, expectedCode] of [
    [{ id: 'all' }, 'invalid_axis_id'],
    [{ id: 'a' }, 'invalid_axis_id'],
    [{ id: '1leading_digit' }, 'invalid_axis_id'],
    [{ id: 'Upper_Case' }, 'invalid_axis_id'],
    [{ id: `a${'b'.repeat(40)}` }, 'invalid_axis_id'],
    [{ label: '   ' }, 'invalid_axis_label'],
    [{ status: 'archived' }, 'invalid_axis_status'],
    [{ handoff_policy: 'never' }, 'invalid_handoff_policy'],
    [{ handoff_threshold: -0.1 }, 'invalid_handoff_threshold'],
    [{ handoff_threshold: 50.1 }, 'invalid_handoff_threshold'],
    [{ daily_quota: 0 }, 'invalid_daily_quota'],
    [{ daily_quota: 21 }, 'invalid_daily_quota'],
    [{ daily_quota: 1.5 }, 'invalid_daily_quota'],
    [{ queryTerms: [] }, 'invalid_query_terms'],
    [{ queryTerms: Array.from({ length: 11 }, (_, i) => `q${i}`) }, 'invalid_query_terms'],
    [{ keywords: [] }, 'invalid_keywords'],
    [{ keywords: Array.from({ length: 31 }, (_, i) => `k${i}`) }, 'invalid_keywords'],
    [{ excludeKeywords: Array.from({ length: 31 }, (_, i) => `x${i}`) }, 'invalid_exclude_keywords'],
  ]) {
    assert.throws(
      () => addPaperAxis({ ...validBase, ...override }),
      (err) => err?.code === expectedCode,
      `Expected ${expectedCode} for ${JSON.stringify(override)}`,
    );
  }

  // Corrupt paper-axes.json rejected cleanly.
  await writeFile(axesFile, '{not-json', 'utf8');
  assert.throws(
    () => loadPaperAxes({ stateRoot }),
    (err) => err?.code === 'invalid_paper_axes_file',
  );
});

test('listPaperAxes joins 14-day and total counts from paper_watch and paper_handoff safely', async (t) => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'synapse-axes-list-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const fixedNow = new Date('2026-12-17T03:00:00.000Z');

  // Without synapse.db
  const noDbList = listPaperAxes({ stateRoot, now: fixedNow });
  assert.equal(noDbList.db_exists, false);
  assert.equal(noDbList.counts.total, 5);
  assert.equal(noDbList.counts.active, 5);
  assert.ok(noDbList.axes.every((a) => a.watched_total === 0 && a.handoff_total === 0));

  // Seed synapse.db with recent (within 14d) and older (>14d) paper_watch & paper_handoff rows.
  const dbPath = path.join(stateRoot, 'synapse.db');
  const db = openSynapseDb(dbPath);
  try {
    const insWatch = db.prepare(`
      INSERT INTO paper_watch(paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at)
      VALUES (?, 'arxiv', ?, ?, 'Abs', 'https://arxiv.org/abs/1', 9.0, ?, ?, ?)
    `);
    insWatch.run('2612.20001', 'memory_context', 'Recent Mem 1', 'triaged', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z');
    insWatch.run('2612.20002', 'memory_context', 'Recent Mem 2', 'candidate', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z');
    insWatch.run('2611.10001', 'memory_context', 'Old Mem', 'analyzed', '2026-11-15T00:00:00.000Z', '2026-11-15T00:00:00.000Z');
    insWatch.run('2612.30001', 'harness', 'Recent Harness', 'candidate', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z');

    const insHandoff = db.prepare(`
      INSERT INTO paper_handoff(paper_id, lab_candidate_id, axis, handoff_reason, exported_at)
      VALUES (?, ?, ?, 'always', ?)
    `);
    insHandoff.run('2612.20001', 'arxiv:2612.20001', 'memory_context', '2026-12-16T01:00:00.000Z');
    insHandoff.run('2611.10001', 'arxiv:2611.10001', 'memory_context', '2026-11-20T01:00:00.000Z');
  } finally {
    db.close();
  }

  const withDb = listPaperAxes({ stateRoot, dbPath, now: fixedNow });
  assert.equal(withDb.db_exists, true);
  const mem = withDb.axes.find((a) => a.id === 'memory_context');
  assert.equal(mem.watched_14d, 2);
  assert.equal(mem.watched_total, 3);
  assert.equal(mem.handoff_14d, 1);
  assert.equal(mem.handoff_total, 2);
  assert.equal(mem.stats.triaged_total, 1);
  assert.equal(mem.stats.analyzed_total, 1);
  assert.equal(mem.stats.candidate_total, 1);

  const har = withDb.axes.find((a) => a.id === 'harness');
  assert.equal(har.watched_14d, 1);
  assert.equal(har.watched_total, 1);
  assert.equal(har.handoff_14d, 0);
  assert.equal(har.handoff_total, 0);
});
