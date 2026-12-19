import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import * as cli from '../src/cli.js';
import { defaultConfig, loadConfig, saveConfig } from '../src/config.js';
import {
  PAPER_AXES,
  PAPER_STATUSES,
  addPaperAxis,
  buildArxivQueryUrl,
  exportPapersForLab,
  judgePairWithJev,
  listPapers,
  mutePaperAxis,
  normalizePaperId,
  openSynapseDb,
  parseArxivAtom,
  setPaperAxisStatus,
  triagePaper,
  watchPapers,
} from '../src/synapse/index.js';

async function createTempPapersEnv(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'synapse-papers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });
  await mkdir(path.join(vault, '10 노트'), { recursive: true });
  await mkdir(path.join(vault, '30 아이디어'), { recursive: true });
  const cfg = defaultConfig({ home: root });
  cfg.vault_path = vault;
  cfg.synapse.db_path = path.join(state, 'synapse.db');
  return { root, vault, state, cfg, dbPath: cfg.synapse.db_path };
}

function makeSampleAtomFeed() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2612.00001v2</id>
    <published>2026-12-01T10:00:00Z</published>
    <title>Already Collected Harness Paper</title>
    <summary>Agent harness and coding agent workflow benchmark.</summary>
    <author><name>Old Author</name></author>
    <link href="http://arxiv.org/abs/2612.00001v2" rel="alternate" type="text/html"/>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.03206v1</id>
    <published>2026-12-10T18:00:00Z</published>
    <title>DoG: Detecting Overconfidence in LLM
      Agents &amp; Calibration</title>
    <summary>We study LLM agent overconfidence detection via selective abstention and
      uncertainty calibration &#x2014; improving hallucination detection. Code at https://github.com/arous-lab/dog-calibration.</summary>
    <author><name>Alice Kim</name></author>
    <author><name>Bob Lee</name></author>
    <link href="http://arxiv.org/abs/2612.03206v1" rel="alternate" type="text/html"/>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.10002v1</id>
    <published>2026-12-11T12:00:00Z</published>
    <title>Coding Agent Harness for Multi-Agent Workflows</title>
    <summary>A deterministic tool-use loop and orchestration agent harness. Repo: https://github.com/org/agent-harness.git</summary>
    <author><name>Carol Park</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.10003v1</id>
    <published>2026-12-12T12:00:00Z</published>
    <title>Judge Reliability &amp; Rubric Calibration for Self-Improvement</title>
    <summary>Evaluates agent evaluation benchmarks and llm-as-a-judge rubric calibration.</summary>
    <author><name>Dan Choi</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.10004v1</id>
    <published>2026-12-13T12:00:00Z</published>
    <title>Episodic Retrieval Memory and Context Compression</title>
    <summary>Compaction and working memory hierarchy for long-horizon agent memory.</summary>
    <author><name>Eve Han</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.10005v1</id>
    <published>2026-12-14T12:00:00Z</published>
    <title>MCP Sandbox Isolation and Prompt Injection Firewall</title>
    <summary>Tool security boundary for Model Context Protocol servers with least privilege.</summary>
    <author><name>Frank Lim</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.10006v1</id>
    <published>2026-12-15T12:00:00Z</published>
    <title>Minor Note on Agent Workflow</title>
    <summary>Short note mentioning coding agent once without code.</summary>
    <author><name>Grace Yoon</name></author>
  </entry>
</feed>`;
}

test('parseArxivAtom normalizes IDs, cleans entities/CDATA/whitespace, skips errors, and extracts GitHub repo URLs', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
    <entry>
      <id>http://arxiv.org/api/errors#incorrect_id_format</id>
      <title>Error</title>
      <summary>Invalid query</summary>
    </entry>
    <entry>
      <id>https://arxiv.org/abs/2612.03206v3</id>
      <published>2026-12-10T18:00:00Z</published>
      <title>Agent &amp;lt;b&amp;gt; Calibration &#x2014;
        Study &amp; Evaluation</title>
      <summary>Test x &lt; y &amp; z. <![CDATA[ Literal &amp; check ]]> Repo: https://github.com/acme/DoG-Eval.</summary>
      <author><name>Alice Kim</name></author>
      <author><name>Bob &amp;quot;Tester&amp;quot;</name></author>
      <link rel="alternate" href="http://arxiv.org/abs/2612.03206v3"/>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/cs/0601001v1</id>
      <updated>2006-01-02T00:00:00Z</updated>
      <title>Legacy ID Paper</title>
      <summary>Mentions non-repo https://github.com/topics/agent-memory only.</summary>
      <author><name>Legacy Author</name></author>
    </entry>
  </feed>`;

  const entries = parseArxivAtom(xml);
  assert.equal(entries.length, 2);

  assert.deepEqual(entries[0], {
    paper_id: '2612.03206',
    source: 'arxiv',
    title: 'Agent &lt;b&gt; Calibration — Study & Evaluation',
    authors: ['Alice Kim', 'Bob &quot;Tester&quot;'],
    published_at: '2026-12-10T18:00:00Z',
    abstract: 'Test x < y & z. Literal &amp; check Repo: https://github.com/acme/DoG-Eval.',
    url: 'https://arxiv.org/abs/2612.03206',
    code_url: 'https://github.com/acme/DoG-Eval',
  });

  assert.equal(entries[1].paper_id, 'cs/0601001');
  assert.equal(entries[1].published_at, '2006-01-02T00:00:00Z');
  assert.equal(entries[1].url, 'https://arxiv.org/abs/cs/0601001');
  assert.equal(entries[1].code_url, null);

  assert.equal(normalizePaperId('arXiv:2612.03206v2'), '2612.03206');
  assert.equal(normalizePaperId('https://arxiv.org/pdf/2612.03206v1.pdf'), '2612.03206');
  assert.deepEqual(parseArxivAtom(''), []);
});

test('PAPER_AXES, PAPER_STATUSES, and buildArxivQueryUrl enforce contracts and SSRF boundaries', () => {
  assert.deepEqual(PAPER_STATUSES, ['candidate', 'triaged', 'analyzed', 'dismissed']);
  assert.deepEqual(
    Object.keys(PAPER_AXES),
    ['harness', 'self_eval', 'memory_context', 'tool_boundary', 'overconfidence_calibration'],
  );
  for (const spec of Object.values(PAPER_AXES)) {
    assert.ok(spec.label && Array.isArray(spec.queryTerms) && Array.isArray(spec.keywords) && spec.weights);
    assert.equal(Object.isFrozen(spec), true);
  }

  const singleUrl = buildArxivQueryUrl('overconfidence_calibration', { maxResults: 5 });
  assert.match(singleUrl, /^https:\/\/export\.arxiv\.org\/api\/query\?/u);
  assert.match(singleUrl, /max_results=5/u);
  assert.match(singleUrl, /overconfidence/u);

  const allUrl = buildArxivQueryUrl('all', { maxResults: 12 });
  assert.match(allUrl, /agent\+harness/u);
  assert.match(allUrl, /model\+context\+protocol/u);

  const customFetch = async () => {};
  const localUrl = buildArxivQueryUrl('harness', {
    maxResults: 5,
    baseUrl: 'http://127.0.0.1:8080/api/query',
    fetchImpl: customFetch,
  });
  assert.match(localUrl, /^http:\/\/127\.0\.0\.1:8080\/api\/query\?/u);

  for (const badBase of [
    'http://export.arxiv.org/api/query',
    'https://user:pass@export.arxiv.org/api/query',
    'https://export.arxiv.org:8443/api/query',
    'https://export.arxiv.org/other',
    'http://169.254.169.254/latest/meta-data',
    'http://127.0.0.1:8080/api/query',
    'https://localhost:8080/api/query',
  ]) {
    assert.throws(
      () => buildArxivQueryUrl('harness', { baseUrl: badBase }),
      (err) => err?.code === 'unsafe_endpoint',
      badBase,
    );
  }

  assert.throws(
    () => buildArxivQueryUrl('harness', { baseUrl: 'http://169.254.169.254/latest', fetchImpl: customFetch }),
    (err) => err?.code === 'unsafe_endpoint',
  );
  assert.throws(() => buildArxivQueryUrl('nonexistent_axis'), (err) => err?.code === 'invalid_axis');
  assert.throws(() => buildArxivQueryUrl('harness', { maxResults: 0 }), (err) => err?.code === 'invalid_max_results');
  assert.throws(() => buildArxivQueryUrl('harness', { maxResults: 101 }), (err) => err?.code === 'invalid_max_results');
});

test('watchPapers scores all 5 axes, deduplicates vault paper_id, enforces SSRF & tx-free fetch, and persists on apply', async (t) => {
  const { cfg, state, dbPath } = await createTempPapersEnv(t);

  // Missing DB rejects cleanly.
  await assert.rejects(
    () => watchPapers({ config: cfg, stateRoot: state }),
    (err) => err?.code === 'synapse_db_missing',
  );

  // Seed DB with an already-collected vault note (paper_id: arXiv:2612.00001v1) and vault terms.
  const db = openSynapseDb(dbPath);
  let dogNoteId;
  try {
    dogNoteId = db.prepare(`
      INSERT INTO note(path, meta_hash, body_hash, title, kind, primary_topic, summary, paper_id, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id
    `).get(
      '10 노트/기존논문.md',
      'm1',
      'b1',
      'Uncertainty Calibration Survey',
      'paper',
      '에이전트 실행·관리',
      'Calibration summary.',
      'arXiv:2612.00001v1',
      '2026-12-16T00:00:00.000Z',
    ).id;

    const termId = db.prepare(`INSERT INTO term(canonical, display, df) VALUES ('abstention', 'Abstention', 1) RETURNING id`).get().id;
    db.prepare('INSERT INTO note_term(note_id, term_id) VALUES (?, ?)').run(dogNoteId, termId);
  } finally {
    db.close();
  }

  // SSRF check through watchPapers rejects non-allowlisted endpoints before fetch/DB.
  await assert.rejects(
    () => watchPapers({ config: cfg, stateRoot: state, baseUrl: 'http://127.0.0.1:9999/api/query' }),
    (err) => err?.code === 'unsafe_endpoint',
  );

  const atomXml = makeSampleAtomFeed();
  let lockCheckPassedInsideFetch = false;
  const seenFetchUrls = [];
  const customFetch = async (url, init) => {
    seenFetchUrls.push({ url, redirect: init?.redirect });
    // Prove NO SQLite transaction is held open across await fetchImpl(...).
    const probeDb = new DatabaseSync(dbPath);
    try {
      probeDb.exec('BEGIN IMMEDIATE; ROLLBACK;');
      lockCheckPassedInsideFetch = true;
    } finally {
      probeDb.close();
    }
    return {
      ok: true,
      status: 200,
      text: async () => atomXml,
    };
  };

  // Dry-run across all 5 axes with dailyLimit=5 (6 unseen entries -> top 5 returned, 0 persisted).
  const dryRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    maxResults: 10,
    dailyLimit: 5,
    apply: false,
    fetchImpl: customFetch,
    now: () => new Date('2026-12-16T06:00:00.000Z'),
  });

  assert.equal(lockCheckPassedInsideFetch, true);
  assert.equal(seenFetchUrls.length, 5);
  assert.ok(seenFetchUrls.every((item) => item.redirect === 'error'));
  assert.equal(dryRes.mode, 'dry_run');
  assert.equal(dryRes.axis, 'all');
  assert.equal(dryRes.fetched, 7);
  assert.equal(dryRes.deduplicated, 1); // 2612.00001 skipped
  assert.equal(dryRes.candidates_count, 5);
  assert.equal(dryRes.saved_count, 0);
  assert.equal(dryRes.errors.length, 0);

  // Verify DoG / overconfidence_calibration entry scored with vault term + code bonus, and sorted descending.
  const dogPaper = dryRes.papers.find((p) => p.paper_id === '2612.03206');
  assert.ok(dogPaper);
  assert.equal(dogPaper.axis, 'overconfidence_calibration');
  assert.equal(dogPaper.code_url, 'https://github.com/arous-lab/dog-calibration');
  assert.ok(dogPaper.score_breakdown.axis_keyword_hits > 0);
  assert.ok(dogPaper.score_breakdown.vault_term_overlap > 0);
  assert.equal(dogPaper.score_breakdown.has_code_bonus, 1);
  assert.deepEqual(dogPaper.matched_note_ids, [dogNoteId]);
  for (let i = 1; i < dryRes.papers.length; i += 1) {
    assert.ok(dryRes.papers[i - 1].score >= dryRes.papers[i].score);
  }

  // Verify all 5 axes are represented in the top 5 scored papers!
  const matchedAxes = new Set(dryRes.papers.map((p) => p.axis));
  assert.deepEqual(
    [...matchedAxes].sort(),
    ['harness', 'memory_context', 'overconfidence_calibration', 'self_eval', 'tool_boundary'],
  );

  // Dry-run must NOT insert into paper_watch.
  const checkRo = openSynapseDb(dbPath, { readOnly: true });
  try {
    assert.equal(listPapers({ db: checkRo }).papers_total, 0);
  } finally {
    checkRo.close();
  }

  // Apply=true persists the 5 candidates.
  const applyRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    maxResults: 10,
    dailyLimit: 5,
    apply: true,
    fetchImpl: customFetch,
    now: () => new Date('2026-12-16T07:00:00.000Z'),
  });
  assert.equal(applyRes.mode, 'apply');
  assert.equal(applyRes.saved_count, 5);
  assert.equal(applyRes.candidates_count, 5);

  // Re-running watchPapers deduplicates the 5 already-watched papers in paper_watch, leaving only 2612.10006.
  const secondRun = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    maxResults: 10,
    dailyLimit: 5,
    apply: true,
    fetchImpl: customFetch,
    now: () => new Date('2026-12-16T08:00:00.000Z'),
  });
  assert.equal(secondRun.deduplicated, 6);
  assert.equal(secondRun.candidates_count, 1);
  assert.equal(secondRun.papers[0].paper_id, '2612.10006');
  assert.equal(secondRun.saved_count, 1);
});

test('watchPapers handles local HTTP redirects/timeouts cleanly and records errors', async (t) => {
  const { cfg, state, dbPath } = await createTempPapersEnv(t);
  openSynapseDb(dbPath).close();

  const server = http.createServer((req, res) => {
    if (req.url?.includes('redirect')) {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/nope' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
    res.end(makeSampleAtomFeed());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const wrappedFetch = (url, init) => globalThis.fetch(url, init);

  // Redirect must fail closed via redirect: 'error'.
  const redirRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'harness',
    baseUrl: `http://127.0.0.1:${port}/redirect`,
    fetchImpl: wrappedFetch,
  });
  assert.equal(redirRes.fetched, 0);
  assert.equal(redirRes.errors.length, 1);

  // Successful local server fetch via custom fetchImpl wrapper.
  const okRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'overconfidence_calibration',
    baseUrl: `http://127.0.0.1:${port}/api/query`,
    fetchImpl: wrappedFetch,
    dailyLimit: 2,
  });
  assert.equal(okRes.errors.length, 0);
  assert.equal(okRes.candidates_count, 2);
  assert.equal(okRes.papers[0].paper_id, '2612.03206');

  // AbortController timeout test.
  const slowFetch = (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const timeoutRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'harness',
    timeoutMs: 20,
    fetchImpl: slowFetch,
  });
  assert.equal(timeoutRes.errors.length, 1);
  assert.equal(timeoutRes.errors[0].code, 'arxiv_timeout');
});

test('listPapers and triagePaper handle unmigrated readOnly DBs, filters, status updates, and errors', async (t) => {
  const { root, cfg, state, dbPath } = await createTempPapersEnv(t);

  // Unmigrated readOnly DB without paper_watch table returns empty safely.
  const legacyDbPath = path.join(root, 'legacy-v1.db');
  {
    const raw = new DatabaseSync(legacyDbPath);
    raw.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    raw.prepare(`INSERT INTO schema_meta(key, value) VALUES ('version', '1')`).run();
    raw.close();
  }
  const legacyRo = openSynapseDb(legacyDbPath, { readOnly: true });
  try {
    assert.deepEqual(listPapers({ db: legacyRo }), { papers_total: 0, papers: [] });
  } finally {
    legacyRo.close();
  }

  // Populate via watchPapers apply.
  openSynapseDb(dbPath).close();
  await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    dailyLimit: 5,
    apply: true,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => makeSampleAtomFeed() }),
    now: () => new Date('2026-12-16T09:00:00.000Z'),
  });

  const db = openSynapseDb(dbPath);
  try {
    const allCand = listPapers({ db, status: 'candidate', limit: 20 });
    assert.equal(allCand.papers_total, 5);
    assert.equal(listPapers({ db, status: 'candidate', limit: 2 }).papers.length, 2);
    assert.equal(listPapers({ db, axis: 'overconfidence_calibration' }).papers_total, 1);

    const triaged = triagePaper({
      db,
      paperId: 'arXiv:2612.03206v1',
      status: 'triaged',
      notePath: '10 노트/DoG-과신탐지.md',
      now: () => new Date('2026-12-16T10:00:00.000Z'),
    });
    assert.equal(triaged.paper_id, '2612.03206');
    assert.equal(triaged.status, 'triaged');
    assert.equal(triaged.note_path, '10 노트/DoG-과신탐지.md');
    assert.equal(triaged.updated_at, '2026-12-16T10:00:00.000Z');

    // Re-triage without notePath preserves existing note_path.
    const analyzed = triagePaper({
      db,
      paperId: '2612.03206',
      status: 'analyzed',
      now: () => new Date('2026-12-16T11:00:00.000Z'),
    });
    assert.equal(analyzed.status, 'analyzed');
    assert.equal(analyzed.note_path, '10 노트/DoG-과신탐지.md');

    assert.throws(
      () => triagePaper({ db, paperId: '2612.03206', status: 'bogus' }),
      (err) => err?.code === 'invalid_paper_status',
    );
    assert.throws(
      () => triagePaper({ db, paperId: '9999.99999', status: 'dismissed' }),
      (err) => err?.code === 'paper_not_found',
    );
  } finally {
    db.close();
  }
});

test('config.js includes Phase 3 synapse ideas and papers defaults without altering paths', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'synapse-cfg-p3-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const defaults = defaultConfig({ home });
  assert.deepEqual(defaults.paths, {
    inbox: '00 수집함',
    notes: '10 노트',
    review: '90 검토',
    bases: '95 베이스',
  });
  assert.deepEqual(defaults.synapse.ideas, {
    folder: '30 아이디어',
    daily_limit: 20,
    min_bridge_cos: 0.58,
    min_paper_repo_cos: 0.60,
  });
  assert.deepEqual(defaults.synapse.papers, {
    daily_candidates: 5,
    weekly_triaged_target: 10,
    max_results_per_axis: 10,
    axes: ['harness', 'self_eval', 'memory_context', 'tool_boundary', 'overconfidence_calibration'],
  });

  await saveConfig({
    synapse: {
      ideas: { daily_limit: 12 },
      papers: { daily_candidates: 3 },
    },
  }, { home });
  const loaded = await loadConfig({ home });
  assert.equal(loaded.synapse.ideas.daily_limit, 12);
  assert.equal(loaded.synapse.ideas.folder, '30 아이디어');
  assert.equal(loaded.synapse.papers.daily_candidates, 3);
  assert.equal(loaded.synapse.papers.max_results_per_axis, 10);
});

test('CLI routes synapse ideas and synapse papers subcommands and rejects invalid flags with exit 2', async (t) => {
  const calls = [];
  const deps = {
    load: async () => defaultConfig({ home: '/Users/test' }),
    stateRoot: () => '/state',
    synapseIdeasDiscover: async (req) => {
      calls.push(['ideasDiscover', req.limit, req.signal, req.writeNotes, req.apply]);
      return {
        mode: req.apply ? 'apply' : 'dry_run',
        signal: req.signal,
        scanned_notes: 10,
        candidates_considered: 4,
        ideas_count: 1,
        written_notes_count: req.writeNotes && req.apply ? 1 : 0,
        ideas: [{ signal: 'cross_topic_bridge', score: 0.81, local_only: false, title: 'Bridge Idea' }],
        errors: [],
        duration_ms: 12,
      };
    },
    synapseIdeasList: (req) => {
      calls.push(['ideasList', req.status, req.limit]);
      return {
        ideas_total: 1,
        ideas: [{ id: 1, signal: 'cross_topic_bridge', status: 'new', score: 0.81, local_only: false, title: 'Bridge Idea' }],
      };
    },
    synapsePapersWatch: async (req) => {
      calls.push(['papersWatch', req.axis, req.maxResults, req.dailyLimit, req.apply]);
      return {
        mode: req.apply ? 'apply' : 'dry_run',
        axis: req.axis,
        fetched: 5,
        deduplicated: 1,
        candidates_count: 1,
        saved_count: req.apply ? 1 : 0,
        papers: [{ paper_id: '2612.03206', axis: 'overconfidence_calibration', score: 5.5, code_url: null, title: 'DoG' }],
        errors: [],
        duration_ms: 15,
      };
    },
    synapsePapersList: (req) => {
      calls.push(['papersList', req.status, req.axis, req.limit]);
      return {
        papers_total: 1,
        papers: [{ paper_id: '2612.03206', status: 'candidate', axis: 'overconfidence_calibration', score: 5.5, title: 'DoG' }],
      };
    },
    synapsePapersTriage: (req) => {
      calls.push(['papersTriage', req.paperId, req.status, req.notePath]);
      return { paper_id: req.paperId, status: req.status, note_path: req.notePath };
    },
  };

  const runOut = async (argv) => {
    const lines = [];
    const code = await cli.runCli(argv, { deps, write: (s) => lines.push(s), writeError: () => {} });
    return { code, lines };
  };

  const r1 = await runOut(['synapse', 'ideas', '--limit', '15', '--signal', 'cross_topic_bridge', '--write-notes', '--apply', '--json']);
  const r2 = await runOut(['synapse', 'ideas']);
  const r3 = await runOut(['synapse', 'ideas', 'list', '--status', 'new', '--limit', '10', '--json']);
  const r4 = await runOut(['synapse', 'papers', 'watch', '--axis', 'overconfidence_calibration', '--max-results', '5', '--daily-limit', '3', '--apply', '--json']);
  const r5 = await runOut(['synapse', 'papers', 'list', '--status', 'candidate', '--axis', 'harness', '--limit', '10']);
  const r6 = await runOut(['synapse', 'papers', 'triage', '2612.03206', '--status', 'triaged', '--note-path', '10 노트/dog.md', '--json']);

  for (const res of [r1, r2, r3, r4, r5, r6]) {
    assert.equal(res.code, 0);
  }

  assert.deepEqual(calls, [
    ['ideasDiscover', 15, 'cross_topic_bridge', true, true],
    ['ideasDiscover', 20, 'all', false, false],
    ['ideasList', 'new', 10],
    ['papersWatch', 'overconfidence_calibration', 5, 3, true],
    ['papersList', 'candidate', 'harness', 10],
    ['papersTriage', '2612.03206', 'triaged', '10 노트/dog.md'],
  ]);

  assert.equal(JSON.parse(r1.lines[0]).mode, 'apply');
  assert.match(r2.lines[0], /synapse_ideas mode=dry_run/u);
  assert.equal(JSON.parse(r3.lines[0]).ideas_total, 1);
  assert.equal(JSON.parse(r4.lines[0]).saved_count, 1);
  assert.match(r5.lines[0], /synapse_papers_list total=1/u);
  assert.equal(JSON.parse(r6.lines[0]).status, 'triaged');

  for (const bad of [
    ['synapse', 'ideas', '--dry-run', '--apply'],
    ['synapse', 'ideas', '--signal', 'bad_signal'],
    ['synapse', 'ideas', '--signal'],
    ['synapse', 'ideas', '--limit', '0'],
    ['synapse', 'ideas', '--limit', '101'],
    ['synapse', 'ideas', '--limit', '1.5'],
    ['synapse', 'ideas', '--json', '--json'],
    ['synapse', 'ideas', 'unknown-pos'],
    ['synapse', 'ideas', 'list', '--apply'],
    ['synapse', 'ideas', 'list', '--signal', 'all'],
    ['synapse', 'ideas', 'list', '--status'],
    ['synapse', 'ideas', 'list', '--limit', '0'],
    ['synapse', 'ideas', 'list', 'extra'],
    ['synapse', 'papers'],
    ['synapse', 'papers', 'unknown'],
    ['synapse', 'papers', 'watch', '--dry-run', '--apply'],
    ['synapse', 'papers', 'watch', '--axis', 'bogus'],
    ['synapse', 'papers', 'watch', '--max-results', '0'],
    ['synapse', 'papers', 'watch', '--max-results', '101'],
    ['synapse', 'papers', 'watch', '--daily-limit', '0'],
    ['synapse', 'papers', 'watch', '--daily-limit', '51'],
    ['synapse', 'papers', 'watch', '--json', '--json'],
    ['synapse', 'papers', 'watch', 'pos'],
    ['synapse', 'papers', 'list', '--status', 'bogus'],
    ['synapse', 'papers', 'list', '--axis', 'bogus'],
    ['synapse', 'papers', 'list', '--limit', '0'],
    ['synapse', 'papers', 'list', 'pos'],
    ['synapse', 'papers', 'triage'],
    ['synapse', 'papers', 'triage', '2612.03206'],
    ['synapse', 'papers', 'triage', '--status', 'triaged'],
    ['synapse', 'papers', 'triage', '2612.03206', '--status', 'bogus'],
    ['synapse', 'papers', 'triage', '2612.03206', '--status', 'triaged', '--note-path'],
    ['synapse', 'papers', 'triage', '2612.03206', 'extra', '--status', 'triaged'],
  ]) {
    assert.equal(await cli.runCli(bad, { deps, write: () => {}, writeError: () => {} }), 2, bad.join(' '));
  }

  // Real DB integration through runCli without mocking synapsePapersList / synapsePapersTriage / synapseIdeasList.
  const { vault, state, cfg, dbPath } = await createTempPapersEnv(t);
  await writeFile(path.join(vault, '10 노트', 'a.md'), '---\ntitle: Alpha\n---\n# Alpha\n본문 텍스트입니다.\n');
  const realOut = [];
  const realErr = [];
  const realDeps = {
    load: async () => cfg,
    stateRoot: () => state,
  };

  assert.equal(await cli.runCli(['synapse', 'papers', 'list'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 1);
  assert.equal(realErr[0], 'synapse_db_missing');

  assert.equal(await cli.runCli(['synapse', 'index', '--no-embed', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);

  await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'overconfidence_calibration',
    apply: true,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => makeSampleAtomFeed() }),
  });

  assert.equal(await cli.runCli(['synapse', 'papers', 'list', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  const listed = JSON.parse(realOut.at(-1));
  assert.equal(listed.papers_total, 5);

  assert.equal(await cli.runCli(
    ['synapse', 'papers', 'triage', '2612.03206', '--status', 'triaged', '--note-path', '10 노트/dog.md', '--json'],
    { deps: realDeps, write: (s) => realOut.push(s), writeError: (s) => realErr.push(s) },
  ), 0);
  assert.equal(JSON.parse(realOut.at(-1)).status, 'triaged');

  assert.equal(await cli.runCli(['synapse', 'ideas', '--dry-run', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  assert.equal(JSON.parse(realOut.at(-1)).mode, 'dry_run');

  assert.equal(await cli.runCli(['synapse', 'ideas', 'list', '--json'], {
    deps: realDeps,
    write: (s) => realOut.push(s),
    writeError: (s) => realErr.push(s),
  }), 0);
  assert.equal(JSON.parse(realOut.at(-1)).ideas_total, 0);
  assert.ok(dbPath);
});

test('standalone top-level await processes stay alive across sleep() in watchPapers and judgePairWithJev retries', async (t) => {
  const { root, state, dbPath } = await createTempPapersEnv(t);
  openSynapseDb(dbPath).close();

  const cfgPath = path.join(root, 'config.json');
  const cfg = defaultConfig();
  cfg.synapse = {
    ...cfg.synapse,
    db_path: dbPath,
    papers: {
      ...cfg.synapse.papers,
      axes: ['harness', 'self_eval'],
      daily_candidates: 2,
      max_results_per_axis: 2,
    },
  };
  await writeFile(cfgPath, `${JSON.stringify(cfg)}\n`, 'utf8');

  const synapseIndexUrl = pathToFileURL(path.resolve('src/synapse/index.js')).href;
  const childCode = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { watchPapers, judgePairWithJev } from ${JSON.stringify(synapseIndexUrl)};

    const cfg = JSON.parse(readFileSync(process.env.TEST_CFG_PATH, 'utf8'));
    const atomXml = \`<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>http://arxiv.org/abs/2612.99901v1</id>
          <title>Agent Harness Sleep Verification</title>
          <summary>Benchmarking coding agent harness self-improvement loops.</summary>
          <published>2026-12-16T00:00:00Z</published>
          <author><name>Alice</name></author>
        </entry>
      </feed>\`;

    let jevCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('https://export.arxiv.org/')) {
        return { ok: true, status: 200, text: async () => atomXml };
      }
      if (String(url).startsWith('https://apis.opengateway.ai/')) {
        jevCalls += 1;
        if (jevCalls === 1) return { ok: false, status: 500, text: async () => 'transient error' };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            answers: [
              { name: 'worth_linking', probability: 0.72 },
              { name: 'relation', choice: 'complements' },
            ],
            usage: { input_tokens: 42 },
          }),
        };
      }
      throw new Error('unexpected url: ' + url);
    };

    const watchOut = await watchPapers({
      config: cfg,
      stateRoot: process.env.TEST_STATE_ROOT,
      axis: 'all',
    });
    assert.equal(watchOut.fetched, 1);

    const jevOut = await judgePairWithJev({
      db: null,
      noteA: { id: 1, path: '10 노트/a.md', title: 'A', summary: 'sa', body_hash: 'ha', local_only: 0 },
      noteB: { id: 2, path: '10 노트/b.md', title: 'B', summary: 'sb', body_hash: 'hb', local_only: 0 },
      config: cfg,
      apiKey: 'dummy-test-key',
      maxRetries: 1,
      retryDelayMs: 60,
    });
    assert.equal(jevOut.ok, true);
    assert.equal(jevOut.prob, 0.72);
    assert.equal(jevCalls, 2);
    console.log(JSON.stringify({ ok: true, jevCalls }));
  `;

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', childCode],
    {
      env: { ...process.env, TEST_CFG_PATH: cfgPath, TEST_STATE_ROOT: state },
      timeout: 15_000,
    },
  );
  assert.equal(stderr, '');
  const summary = JSON.parse(stdout.trim());
  assert.deepEqual(summary, { ok: true, jevCalls: 2 });
});

test('watchPapers enforces dynamic active axes, excludeKeywords filtering, round-robin quota fairness, and score-fair spillover', async (t) => {
  const { cfg, state, dbPath } = await createTempPapersEnv(t);
  openSynapseDb(dbPath).close();

  // Pause tool_boundary, exclude overconfidence_calibration, add custom axis, mute 'medical' on memory_context.
  setPaperAxisStatus({ stateRoot: state, id: 'tool_boundary', status: 'paused', apply: true });
  setPaperAxisStatus({ stateRoot: state, id: 'overconfidence_calibration', status: 'excluded', apply: true });
  mutePaperAxis({ stateRoot: state, id: 'memory_context', excludeKeywords: ['medical', 'SURVEY'], apply: true });
  addPaperAxis({
    stateRoot: state,
    id: 'kv_routing',
    label: 'KV 라우팅',
    handoff_policy: 'threshold',
    handoff_threshold: 6.0,
    daily_quota: 1,
    queryTerms: ['cascade router'],
    keywords: ['cascade router', 'token routing'],
    apply: true,
  });

  // Build noisy feed: self_eval (quota=1) floods 6 ultra-high-scoring papers, memory_context (quota=2) has 2 valid + 2 muted,
  // harness (quota=2) has 2 valid, kv_routing (quota=1) has 1 valid.
  const entriesXml = [];
  for (let i = 1; i <= 6; i += 1) {
    entriesXml.push(`
      <entry>
        <id>http://arxiv.org/abs/2612.4000${i}v1</id>
        <published>2026-12-16T1${i}:00:00Z</published>
        <title>Self-Improvement Agent Evaluation Judge Reliability Rubric Calibration ${i}</title>
        <summary>Verifier benchmark llm-as-a-judge self-correction self-reflection rubric. https://github.com/org/eval-${i}</summary>
        <author><name>Eval Author</name></author>
      </entry>`);
  }
  entriesXml.push(`
    <entry>
      <id>http://arxiv.org/abs/2612.50001v1</id>
      <published>2026-12-16T08:00:00Z</published>
      <title>Agent Memory and Retrieval Memory Architecture</title>
      <summary>Working memory management for long-context agents.</summary>
      <author><name>Mem Author</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.50002v1</id>
      <published>2026-12-16T07:00:00Z</published>
      <title>Context Compression via Episodic Memory</title>
      <summary>Compaction for agent memory context window.</summary>
      <author><name>Mem Author 2</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.50003v1</id>
      <published>2026-12-16T09:00:00Z</published>
      <title>Agent Memory for Medical Imaging</title>
      <summary>Episodic memory context compression in hospitals.</summary>
      <author><name>Muted Medical</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.50004v1</id>
      <published>2026-12-16T09:30:00Z</published>
      <title>Comprehensive Literature Survey on Agent Memory</title>
      <summary>Retrieval memory compaction review.</summary>
      <author><name>Muted Survey</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.60001v1</id>
      <published>2026-12-16T06:00:00Z</published>
      <title>Coding Agent Harness</title>
      <summary>Multi-agent workflow orchestration.</summary>
      <author><name>Harness 1</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.60002v1</id>
      <published>2026-12-16T05:00:00Z</published>
      <title>Tool-Use Loop Subagent</title>
      <summary>Agentic workflow code agent.</summary>
      <author><name>Harness 2</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.60003v1</id>
      <published>2026-12-16T04:00:00Z</published>
      <title>Extra Coding Agent Harness Spillover</title>
      <summary>Multi-agent tool use orchestration.</summary>
      <author><name>Harness 3</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2612.70001v1</id>
      <published>2026-12-16T03:00:00Z</published>
      <title>Cascade Router for Token Routing</title>
      <summary>Dynamic cascade router selection.</summary>
      <author><name>Router 1</name></author>
    </entry>`);

  const xmlFeed = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${entriesXml.join('\n')}</feed>`;
  const fetchedQueries = [];
  const customFetch = async (url) => {
    fetchedQueries.push(url);
    return { ok: true, status: 200, text: async () => xmlFeed };
  };

  // Active axes are: memory_context (quota 2), harness (quota 2), self_eval (quota 1), kv_routing (quota 1) -> 4 fetches!
  // Paused tool_boundary and excluded overconfidence_calibration must NOT be fetched.
  const quotaRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    dailyLimit: 6,
    apply: false,
    fetchImpl: customFetch,
  });

  assert.equal(fetchedQueries.length, 4);
  assert.equal(quotaRes.excluded_by_keyword_count, 2); // Medical + Survey filtered out!
  assert.equal(quotaRes.candidates_count, 6);

  const byAxis = {};
  for (const p of quotaRes.papers) {
    byAxis[p.axis] = (byAxis[p.axis] ?? 0) + 1;
  }
  // Within sum(quotas)=6: memory_context=2, harness=2, self_eval=1 (capped despite 6 high-score papers!), kv_routing=1!
  assert.deepEqual(byAxis, {
    self_eval: 1,
    memory_context: 2,
    harness: 2,
    kv_routing: 1,
  });

  // Spillover test: with dailyLimit=8, 2 extra slots spill fairly across axes with remaining candidates
  // (1 to self_eval and 1 to harness — self_eval cannot monopolize both spillover slots!).
  const spillRes = await watchPapers({
    config: cfg,
    stateRoot: state,
    axis: 'all',
    dailyLimit: 8,
    apply: false,
    fetchImpl: customFetch,
  });
  assert.equal(spillRes.candidates_count, 8);
  const spillByAxis = {};
  for (const p of spillRes.papers) {
    spillByAxis[p.axis] = (spillByAxis[p.axis] ?? 0) + 1;
  }
  assert.deepEqual(spillByAxis, {
    self_eval: 2,
    memory_context: 2,
    harness: 3,
    kv_routing: 1,
  });
});

test('exportPapersForLab enforces synapse-lab-handoff/v1 contract, dry-run safety, apply persistence, and idempotency', async (t) => {
  const { cfg, state, dbPath } = await createTempPapersEnv(t);
  const fixedNow = new Date('2026-12-17T03:40:00.000Z');

  // Add radar_only axis and paused axis to verify filtering.
  addPaperAxis({
    stateRoot: state,
    id: 'radar_experiment',
    label: 'Radar Only Axis',
    handoff_policy: 'radar_only',
    daily_quota: 1,
    queryTerms: ['radar test'],
    keywords: ['radar test'],
    apply: true,
  });
  setPaperAxisStatus({ stateRoot: state, id: 'tool_boundary', status: 'paused', apply: true });

  const db = openSynapseDb(dbPath);
  try {
    const ins = db.prepare(`
      INSERT INTO paper_watch(
        paper_id, source, axis, title, authors, published_at,
        abstract, url, code_url, score, status, first_seen_at, updated_at
      ) VALUES (?, 'arxiv', ?, ?, '["Alice"]', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // 1. memory_context (policy: always) -> qualifies even with score 4.5 < 8.0!
    ins.run(
      '2612.25039',
      'memory_context',
      'Memory Compaction Always Handoff',
      '2026-12-16T01:00:00.000Z',
      'Always exported memory paper.',
      'https://arxiv.org/abs/2612.25039',
      'https://github.com/org/mem-compaction',
      4.5,
      'candidate',
      '2026-12-16T02:00:00.000Z',
      '2026-12-16T02:30:00.000Z',
    );
    // 2. harness (policy: threshold 8.0) with score 8.5 -> qualifies with reason 'threshold'!
    ins.run(
      '2612.25040',
      'harness',
      'High Score Harness Paper',
      '2026-12-16T03:00:00.000Z',
      'Exceeds 8.0 threshold.',
      'https://arxiv.org/abs/2612.25040',
      null,
      8.5,
      'triaged',
      '2026-12-16T03:10:00.000Z',
      '2026-12-16T03:20:00.000Z',
    );
    // 3. harness below threshold (score 7.9) -> skipped!
    ins.run(
      '2612.25041',
      'harness',
      'Below Threshold Harness',
      '2026-12-16T03:00:00.000Z',
      'Below 8.0.',
      'https://arxiv.org/abs/2612.25041',
      null,
      7.9,
      'candidate',
      '2026-12-16T03:10:00.000Z',
      '2026-12-16T03:20:00.000Z',
    );
    // 4. radar_only axis with score 12.0 -> skipped!
    ins.run(
      '2612.25042',
      'radar_experiment',
      'Radar Only Paper',
      '2026-12-16T03:00:00.000Z',
      'Never exported.',
      'https://arxiv.org/abs/2612.25042',
      null,
      12.0,
      'candidate',
      '2026-12-16T03:10:00.000Z',
      '2026-12-16T03:20:00.000Z',
    );
    // 5. paused axis tool_boundary with score 10.0 -> skipped under axis='all'!
    ins.run(
      '2612.25043',
      'tool_boundary',
      'Paused Axis Paper',
      '2026-12-16T03:00:00.000Z',
      'Paused.',
      'https://arxiv.org/abs/2612.25043',
      null,
      10.0,
      'candidate',
      '2026-12-16T03:10:00.000Z',
      '2026-12-16T03:20:00.000Z',
    );
    // 6. dismissed paper in memory_context -> skipped!
    ins.run(
      '2612.25044',
      'memory_context',
      'Dismissed Memory Paper',
      '2026-12-16T03:00:00.000Z',
      'Dismissed.',
      'https://arxiv.org/abs/2612.25044',
      null,
      9.5,
      'dismissed',
      '2026-12-16T03:10:00.000Z',
      '2026-12-16T03:20:00.000Z',
    );
  } finally {
    db.close();
  }

  // Dry-run returns exact payload and leaves paper_handoff & synapse_run_log empty.
  const dry = exportPapersForLab({
    config: cfg,
    stateRoot: state,
    apply: false,
    now: fixedNow,
  });
  assert.equal(dry.schema, 'synapse-lab-handoff/v1');
  assert.equal(dry.exported_at, '2026-12-17T03:40:00.000Z');
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.exported_count, 2);
  assert.deepEqual(dry.items, [
    {
      paper_id: '2612.25040',
      lab_candidate_id: 'arxiv:2612.25040',
      axis: 'harness',
      handoff_reason: 'threshold',
      synapse_score: 8.5,
      title: 'High Score Harness Paper',
      summary: 'Exceeds 8.0 threshold.',
      url: 'https://arxiv.org/abs/2612.25040',
      published: '2026-12-16T03:00:00.000Z',
      updated: '2026-12-16T03:20:00.000Z',
      code_url: null,
    },
    {
      paper_id: '2612.25039',
      lab_candidate_id: 'arxiv:2612.25039',
      axis: 'memory_context',
      handoff_reason: 'always',
      synapse_score: 4.5,
      title: 'Memory Compaction Always Handoff',
      summary: 'Always exported memory paper.',
      url: 'https://arxiv.org/abs/2612.25039',
      published: '2026-12-16T01:00:00.000Z',
      updated: '2026-12-16T02:30:00.000Z',
      code_url: 'https://github.com/org/mem-compaction',
    },
  ]);

  {
    const checkRo = openSynapseDb(dbPath, { readOnly: true });
    try {
      assert.equal(checkRo.prepare('SELECT COUNT(*) AS c FROM paper_handoff').get().c, 0);
      assert.equal(checkRo.prepare(`SELECT COUNT(*) AS c FROM synapse_run_log WHERE command = 'papers_export_lab'`).get().c, 0);
    } finally {
      checkRo.close();
    }
  }

  // Apply=true persists paper_handoff and logs synapse_run_log.
  const applied = exportPapersForLab({
    config: cfg,
    stateRoot: state,
    apply: true,
    now: fixedNow,
  });
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.exported_count, 2);

  // Second call without includeAlreadyExported is idempotent (0 new items).
  const repeat = exportPapersForLab({
    config: cfg,
    stateRoot: state,
    apply: true,
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(repeat.exported_count, 0);
  assert.deepEqual(repeat.items, []);

  // includeAlreadyExported=true re-exports cleanly.
  const reExport = exportPapersForLab({
    config: cfg,
    stateRoot: state,
    axis: 'memory_context',
    includeAlreadyExported: true,
    apply: false,
    now: new Date('2026-12-17T04:05:00.000Z'),
  });
  assert.equal(reExport.exported_count, 1);
  assert.equal(reExport.items[0].paper_id, '2612.25039');

  {
    const checkRo = openSynapseDb(dbPath, { readOnly: true });
    try {
      assert.equal(checkRo.prepare('SELECT COUNT(*) AS c FROM paper_handoff').get().c, 2);
      assert.equal(checkRo.prepare(`SELECT COUNT(*) AS c FROM synapse_run_log WHERE command = 'papers_export_lab'`).get().c, 2);
    } finally {
      checkRo.close();
    }
  }
});

test('standalone CLI subprocess executes synapse papers axis, export-lab, and guide end-to-end', async (t) => {
  const { state, cfg, dbPath } = await createTempPapersEnv(t);
  await saveConfig(cfg, { stateRoot: state });

  const db = openSynapseDb(dbPath);
  try {
    db.prepare(`
      INSERT INTO paper_watch(
        paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at
      ) VALUES (
        '2612.88801', 'arxiv', 'memory_context', 'CLI Subprocess Memory Paper',
        'Testing standalone CLI export.', 'https://arxiv.org/abs/2612.88801',
        7.2, 'candidate', '2026-12-17T01:00:00.000Z', '2026-12-17T01:00:00.000Z'
      )
    `).run();
  } finally {
    db.close();
  }

  const binPath = path.resolve('bin/obsidian-automation.js');
  const runBin = async (args) => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [binPath, '--config-root', state, ...args],
      { timeout: 15_000 },
    );
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  };

  // 1) axis add -> pause -> resume -> exclude -> mute -> list
  const addOut = JSON.parse((await runBin([
    'synapse', 'papers', 'axis', 'add', 'cli_custom',
    '--label', 'CLI 커스텀 축',
    '--queries', 'agent router,cascade llm',
    '--keywords', 'agent router,cascade llm',
    '--policy', 'threshold',
    '--threshold', '7.5',
    '--quota', '2',
    '--apply', '--json',
  ])).stdout);
  assert.equal(addOut.mode, 'apply');
  assert.equal(addOut.axis.id, 'cli_custom');

  assert.equal(
    JSON.parse((await runBin(['synapse', 'papers', 'axis', 'pause', 'cli_custom', '--apply', '--json'])).stdout).axis.status,
    'paused',
  );
  assert.equal(
    JSON.parse((await runBin(['synapse', 'papers', 'axis', 'resume', 'cli_custom', '--apply', '--json'])).stdout).axis.status,
    'active',
  );
  assert.equal(
    JSON.parse((await runBin(['synapse', 'papers', 'axis', 'exclude', 'self_eval', '--apply', '--json'])).stdout).axis.status,
    'excluded',
  );
  assert.deepEqual(
    JSON.parse((await runBin(['synapse', 'papers', 'axis', 'mute', 'cli_custom', '--exclude', 'survey,medical', '--apply', '--json'])).stdout).axis.excludeKeywords,
    ['survey', 'medical'],
  );

  const axisList = JSON.parse((await runBin(['synapse', 'papers', 'axis', 'list', '--json'])).stdout);
  assert.equal(axisList.counts.total, 6);
  assert.equal(axisList.counts.excluded, 1);
  assert.equal(axisList.axes.find((a) => a.id === 'memory_context').watched_14d, 1);

  // 2) export-lab --apply --json
  const exported = JSON.parse((await runBin(['synapse', 'papers', 'export-lab', '--apply', '--json'])).stdout);
  assert.equal(exported.schema, 'synapse-lab-handoff/v1');
  assert.equal(exported.exported_count, 1);
  assert.equal(exported.items[0].lab_candidate_id, 'arxiv:2612.88801');

  // 3) guide --json
  const guide = JSON.parse((await runBin(['synapse', 'guide', '--json'])).stdout);
  assert.equal(guide.schema, 'synapse-guide/v1');
  assert.equal(guide.bot_name, 'Paper & Fusion Lab Bot');
  assert.ok(guide.axes.active.some((a) => a.id === 'cli_custom'));
  assert.deepEqual(guide.axes.excluded.map((a) => a.id), ['self_eval']);

  // 4) CLI exit code 2 checks for invalid axis/export-lab/guide invocations
  for (const bad of [
    ['synapse', 'papers', 'axis'],
    ['synapse', 'papers', 'axis', 'bogus'],
    ['synapse', 'papers', 'axis', 'list', '--apply'],
    ['synapse', 'papers', 'axis', 'add', 'all', '--label', 'x', '--queries', 'q', '--keywords', 'k'],
    ['synapse', 'papers', 'axis', 'add', 'valid_slug', '--queries', 'q', '--keywords', 'k'],
    ['synapse', 'papers', 'axis', 'add', 'valid_slug', '--label', 'x', '--queries', 'q', '--keywords', 'k', '--dry-run', '--apply'],
    ['synapse', 'papers', 'axis', 'pause'],
    ['synapse', 'papers', 'axis', 'mute', 'harness'],
    ['synapse', 'papers', 'export-lab', '--limit', '0'],
    ['synapse', 'papers', 'export-lab', '--dry-run', '--apply'],
    ['synapse', 'papers', 'export-lab', '--axis', 'nonexistent_axis'],
  ]) {
    assert.equal(
      await cli.runCli(bad, {
        deps: { load: async () => cfg, stateRoot: () => state },
        write: () => {},
        writeError: () => {},
      }),
      2,
      bad.join(' '),
    );
  }
});
