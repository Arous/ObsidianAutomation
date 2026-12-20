import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as cli from '../src/cli.js';
import { defaultConfig } from '../src/config.js';
import {
  SYNAPSE_GUIDE_SCHEMA,
  addPaperAxis,
  buildSynapseGuide,
  mutePaperAxis,
  openSynapseDb,
  setPaperAxisStatus,
} from '../src/synapse/index.js';

test('buildSynapseGuide defaults gracefully when stateRoot files are missing and reflects live axes/config', async (t) => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'synapse-guide-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const fixedNow = new Date('2026-12-17T03:30:00.000Z');

  // Missing paper-axes.json and config.json -> clean defaults.
  const defGuide = buildSynapseGuide({ stateRoot, now: fixedNow });
  assert.equal(defGuide.schema, SYNAPSE_GUIDE_SCHEMA);
  assert.equal(defGuide.generated_at, '2026-12-17T03:30:00.000Z');
  assert.equal(defGuide.bot_name, 'Paper & Fusion Lab Bot');
  assert.equal(defGuide.axes.active.length, 5);
  assert.deepEqual(defGuide.axes.paused, []);
  assert.deepEqual(defGuide.axes.excluded, []);
  assert.equal(defGuide.axes.manage_commands.list, 'obsidian-automation synapse papers axis list --json');
  assert.equal(defGuide.storage.fusion_folder, '30 아이디어/융합');
  assert.equal(defGuide.storage.source_backlink_field, 'synapse_fusions');
  assert.equal(defGuide.storage.lab_state_dir, '~/.orca/bots/paper-fusion-lab-bot/state/research');
  assert.deepEqual(defGuide.limits_and_schedule, {
    daily_batch_kst: '08:30',
    daily_digest_kst: '09:05',
    weekly_report_kst: '월 09:15',
    link_daily_cap: 50,
    papers_daily_limit: 5,
    fusion_daily_cap: 3,
  });
  assert.equal(defGuide.fusion_engine.timeout_sec, 180);
  assert.equal(defGuide.anti_decay.repo_half_life_days, 60);
  assert.equal(defGuide.anti_decay.paper_half_life_days, 180);
  assert.equal(defGuide.anti_decay.evergreen_exempt, true);
  assert.equal(defGuide.anti_decay.stale_threshold, 0.4);
  assert.equal(defGuide.anti_decay.archive_proposal_days, 90);
  assert.equal(defGuide.anti_decay.auto_delete, false);
  assert.equal(defGuide.anti_decay.arxiv_revision_penalty, -0.2);
  assert.equal(defGuide.anti_decay.human_zone_sentinel, '<!-- synapse:provenance:start/end -->');
  assert.match(defGuide.markdown, /Paper & Fusion Lab Bot/u);

  // Mutate paper-axes.json and config.json on disk, then re-read without passing config explicitly.
  addPaperAxis({
    stateRoot,
    id: 'kv_compression',
    label: 'KV 캐시 양자화',
    queryTerms: ['kv cache quantization'],
    keywords: ['kv cache', 'quantization'],
    daily_quota: 3,
    apply: true,
  });
  setPaperAxisStatus({ stateRoot, id: 'self_eval', status: 'paused', apply: true });
  setPaperAxisStatus({ stateRoot, id: 'overconfidence_calibration', status: 'excluded', apply: true });
  mutePaperAxis({ stateRoot, id: 'memory_context', excludeKeywords: ['medical'], apply: true });

  await writeFile(
    path.join(stateRoot, 'config.json'),
    JSON.stringify({
      synapse: {
        links: { daily_write_cap: 35 },
        papers: { daily_candidates: 7 },
      },
    }),
    'utf8',
  );

  const liveGuide = buildSynapseGuide({ stateRoot, now: fixedNow });
  assert.equal(liveGuide.axes.active.length, 4);
  assert.deepEqual(liveGuide.axes.paused.map((a) => a.id), ['self_eval']);
  assert.deepEqual(liveGuide.axes.excluded.map((a) => a.id), ['overconfidence_calibration']);
  assert.deepEqual(
    liveGuide.axes.active.find((a) => a.id === 'memory_context').exclude_keywords,
    ['medical'],
  );
  assert.equal(liveGuide.limits_and_schedule.link_daily_cap, 35);
  assert.equal(liveGuide.limits_and_schedule.papers_daily_limit, 7);
});

test('buildSynapseGuide enforces strict zero-leak invariant against local_only_folders, deny_paths, private notes, home paths, and secrets', async (t) => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), 'synapse-guide-leak-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));

  const dbPath = path.join(stateRoot, 'synapse.db');
  const db = openSynapseDb(dbPath);
  try {
    db.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, summary, local_only, indexed_at)
      VALUES ('LORE/비공개일기.md', 'm1', 'b1', '절대유출금지_개인비공개노트제목', 'other', '민감한 개인 일기 본문', 1, '2026-12-17T00:00:00.000Z')
    `).run();
  } finally {
    db.close();
  }

  // Also test axis metadata containing accidental secret/private fragments.
  addPaperAxis({
    stateRoot,
    id: 'leaky_test',
    label: 'Leaky sk-1234567890abcdefghijklmnop label',
    queryTerms: ['agent harness'],
    keywords: ['agent harness'],
    excludeKeywords: ['safe_noise', 'LORE/비공개폴더', 'PrivateSecretVault/topic', 'ghp_1234567890abcdefghijklmnop'],
    apply: true,
  });

  const cfg = defaultConfig({ home: '/Users/secretowner' });
  cfg.local_only_folders = ['PrivateSecretVault', 'MyHiddenJournal'];
  cfg.synapse.external_judge.deny_paths = ['LORE/', '90 검토/', 'Second Brain/', 'ConfidentialCustom/'];
  cfg.synapse.db_path = '/Users/secretowner/Library/Application Support/ObsidianAutomation/synapse.db';
  cfg.providers.openai.api_key = 'sk-proj-supersecretkey1234567890';

  const guide = buildSynapseGuide({ config: cfg, stateRoot, now: new Date('2026-12-17T03:30:00.000Z') });
  const serialized = JSON.stringify(guide);

  for (const forbidden of [
    'PrivateSecretVault',
    'MyHiddenJournal',
    'ConfidentialCustom',
    'LORE/',
    '90 검토',
    'Second Brain',
    '절대유출금지_개인비공개노트제목',
    '민감한 개인 일기 본문',
    'sk-1234567890abcdefghijklmnop',
    'sk-proj-supersecretkey1234567890',
    'ghp_1234567890abcdefghijklmnop',
    '/Users/secretowner',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `Guide leaked forbidden string: ${forbidden}`,
    );
  }

  const leakyAxis = guide.axes.active.find((a) => a.id === 'leaky_test');
  assert.equal(leakyAxis.label, 'leaky_test');
  assert.deepEqual(leakyAxis.exclude_keywords, ['safe_noise']);
  assert.equal(guide.storage.synapse_db, '~/Library/Application Support/ObsidianAutomation/synapse.db');

  // CLI routing check for `synapse guide` and `synapse guide --json`.
  const mdOut = [];
  assert.equal(
    await cli.runCli(['synapse', 'guide'], {
      deps: { load: async () => cfg, stateRoot: () => stateRoot },
      write: (s) => mdOut.push(s),
      writeError: () => {},
    }),
    0,
  );
  assert.match(mdOut[0], /Paper & Fusion Lab Bot/u);

  const jsonOut = [];
  assert.equal(
    await cli.runCli(['synapse', 'guide', '--json'], {
      deps: { load: async () => cfg, stateRoot: () => stateRoot },
      write: (s) => jsonOut.push(s),
      writeError: () => {},
    }),
    0,
  );
  assert.equal(JSON.parse(jsonOut[0]).schema, 'synapse-guide/v1');

  assert.equal(
    await cli.runCli(['synapse', 'guide', '--bogus'], {
      deps: { load: async () => cfg, stateRoot: () => stateRoot },
      write: () => {},
      writeError: () => {},
    }),
    2,
  );
});
