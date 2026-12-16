import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { runCli } from '../src/cli.js';
import { defaultConfig } from '../src/config.js';
import {
  MCP_PROTOCOL_VERSIONS,
  SYNAPSE_MCP_TOOLS,
  createSynapseMcpHandler,
  discoverIdeasReadOnly,
  openSynapseDb,
  serveSynapseMcp,
} from '../src/synapse/index.js';
import { int8ToBuffer, quantizeInt8 } from '../src/synapse/vectors.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'obsidian-automation.js');

function basisVec(weights, dim = 768) {
  const arr = new Float32Array(dim);
  for (const [idx, val] of weights) {
    arr[idx] = val;
  }
  return quantizeInt8(arr);
}

function pairVec(targetCos, orthoIdx, baseIdx = 0, dim = 768) {
  const sin = Math.sqrt(Math.max(0, 1 - targetCos * targetCos));
  return basisVec([[baseIdx, targetCos], [orthoIdx, sin]], dim);
}

function insertNote(db, {
  notePath,
  title,
  kind = 'other',
  primaryTopic = null,
  summary = '요약입니다.',
  localOnly = 0,
  classificationLocked = 0,
  vec = null,
  indexedAt = '2026-12-16T00:00:00.000Z',
}) {
  const row = db.prepare(`
    INSERT INTO note (
      path, meta_hash, body_hash, title, kind, primary_topic, summary,
      local_only, synapse_external, classification_locked,
      paper_id, code_url, github_stars, community, note_vec, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?, ?)
    RETURNING id
  `).get(
    notePath,
    `meta-${notePath}`,
    `body-${notePath}`,
    title,
    kind,
    primaryTopic,
    summary,
    localOnly,
    classificationLocked,
    vec ? int8ToBuffer(vec) : null,
    indexedAt,
  );
  return row.id;
}

function insertChunk(db, {
  noteId,
  ord = 0,
  section = '개요',
  role = 'general',
  text,
  tokens = '',
  vec = null,
}) {
  const row = db.prepare(`
    INSERT INTO chunk (note_id, ord, section, role, content_hash, text, tokens_ko_en, vec)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(
    noteId,
    ord,
    section,
    role,
    `hash-${noteId}-${ord}-${section}`,
    text,
    tokens || text,
    vec ? int8ToBuffer(vec) : null,
  );
  return row.id;
}

function linkTerm(db, noteId, canonical, display, df = 2) {
  db.prepare(`
    INSERT INTO term(canonical, display, df) VALUES (?, ?, ?)
    ON CONFLICT(canonical) DO UPDATE SET df = excluded.df
  `).run(canonical, display, df);
  const termRow = db.prepare('SELECT id FROM term WHERE canonical = ?').get(canonical);
  db.prepare('INSERT OR IGNORE INTO note_term(note_id, term_id) VALUES (?, ?)').run(noteId, termRow.id);
}

function linkEntity(db, noteId, kind, value) {
  db.prepare('INSERT OR IGNORE INTO entity(kind, value) VALUES (?, ?)').run(kind, value);
  const entRow = db.prepare('SELECT id FROM entity WHERE kind = ? AND value = ?').get(kind, value);
  db.prepare('INSERT OR IGNORE INTO note_entity(note_id, entity_id) VALUES (?, ?)').run(noteId, entRow.id);
}

async function seedRichSynapseDb(dir) {
  const stateRoot = path.join(dir, 'state');
  const vaultRoot = path.join(dir, 'vault');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(vaultRoot, { recursive: true });

  const cfg = defaultConfig({ home: dir, stateRoot });
  cfg.vault_path = vaultRoot;
  const dbPath = path.join(stateRoot, 'synapse.db');
  const db = openSynapseDb(dbPath);

  const ids = {};
  try {
    // Cluster 1: bridge + related + local_only duplicate + public duplicate
    ids.pubA = insertNote(db, {
      notePath: '10 노트/pub-a.md',
      title: 'Agent Boundary Firewall',
      kind: 'concept',
      primaryTopic: '보안·경계',
      localOnly: 0,
      vec: basisVec([[0, 1]]),
      indexedAt: '2026-12-16T05:00:00.000Z',
    });
    ids.pubB = insertNote(db, {
      notePath: '10 노트/pub-b.md',
      title: 'Execution Harness Loop',
      kind: 'concept',
      primaryTopic: '에이전트 실행',
      localOnly: 0,
      vec: pairVec(0.75, 1, 0),
      indexedAt: '2026-12-16T04:00:00.000Z',
    });
    ids.localSecret = insertNote(db, {
      notePath: 'LORE/local-secret.md',
      title: 'Local Firewall Private Diary',
      kind: 'other',
      primaryTopic: '보안·경계',
      localOnly: 1,
      vec: pairVec(0.92, 2, 0),
      indexedAt: '2026-12-16T06:00:00.000Z',
    });
    ids.localDup = insertNote(db, {
      notePath: 'LORE/local-dup.md',
      title: 'Local Secret Duplicate',
      kind: 'other',
      primaryTopic: '개인',
      localOnly: 1,
      vec: pairVec(0.99, 3, 0),
      indexedAt: '2026-12-16T01:00:00.000Z',
    });
    ids.pubDup = insertNote(db, {
      notePath: '10 노트/pub-dup.md',
      title: 'Public Firewall Mirror',
      kind: 'concept',
      primaryTopic: '보안·경계',
      localOnly: 0,
      vec: pairVec(0.985, 4, 0),
      indexedAt: '2026-12-16T02:00:00.000Z',
    });
    ids.localBridge = insertNote(db, {
      notePath: 'LORE/local-bridge.md',
      title: 'Private Architecture Bridge',
      kind: 'note',
      primaryTopic: '아키텍처',
      localOnly: 1,
      vec: pairVec(0.86, 5, 0),
      indexedAt: '2026-12-16T03:00:00.000Z',
    });

    // Cluster 2: concept_triangle with both public and local_only hubs
    ids.triPubA = insertNote(db, {
      notePath: '10 노트/tri-pub-a.md',
      title: 'Tri Pub A',
      kind: 'note',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: basisVec([[20, 1]]),
    });
    ids.triPubB = insertNote(db, {
      notePath: '10 노트/tri-pub-b.md',
      title: 'Tri Pub B',
      kind: 'note',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: pairVec(0.5, 21, 20),
    });
    ids.hubPub1 = insertNote(db, {
      notePath: '10 노트/hub-pub-1.md',
      title: 'Hub Pub 1',
      kind: 'concept',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: basisVec([[22, 1]]),
    });
    ids.hubPub2 = insertNote(db, {
      notePath: '10 노트/hub-pub-2.md',
      title: 'Hub Pub 2',
      kind: 'concept',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: basisVec([[23, 1]]),
    });
    ids.triMixedA = insertNote(db, {
      notePath: '10 노트/tri-mixed-a.md',
      title: 'Tri Mixed A',
      kind: 'note',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: basisVec([[25, 1]]),
    });
    ids.triMixedB = insertNote(db, {
      notePath: '10 노트/tri-mixed-b.md',
      title: 'Tri Mixed B',
      kind: 'note',
      primaryTopic: '그래프',
      localOnly: 0,
      vec: pairVec(0.55, 26, 25),
    });
    ids.hubLocal = insertNote(db, {
      notePath: 'LORE/hub-local.md',
      title: 'Local Hub',
      kind: 'other',
      primaryTopic: '개인',
      localOnly: 1,
      vec: basisVec([[27, 1]]),
    });

    // Cluster 3: limitation_solution & paper_repo_gap (public + local_only)
    ids.limPub = insertNote(db, {
      notePath: '10 노트/lim-pub.md',
      title: 'Overconfidence Gap Note',
      kind: 'paper',
      primaryTopic: '평가·보정',
      localOnly: 0,
      vec: basisVec([[40, 1]]),
    });
    ids.solPub = insertNote(db, {
      notePath: '10 노트/sol-pub.md',
      title: 'Calibration Verifier Repo',
      kind: 'repo',
      primaryTopic: '평가·보정',
      localOnly: 0,
      vec: pairVec(0.76, 41, 40),
    });
    ids.limLocal = insertNote(db, {
      notePath: 'LORE/lim-local.md',
      title: 'Private Limitation Note',
      kind: 'note',
      primaryTopic: '개인',
      localOnly: 1,
      vec: basisVec([[42, 1]]),
    });

    // Cluster 4: ambiguous basename notes & completely unlinked notes
    ids.dupName1 = insertNote(db, {
      notePath: '00 수집함/same-name.md',
      title: 'Same Name Inbox',
      kind: 'note',
      primaryTopic: '희소주제',
      localOnly: 0,
      vec: basisVec([[60, 1]]),
      indexedAt: '2026-12-16T08:00:00.000Z',
    });
    ids.dupName2 = insertNote(db, {
      notePath: '10 노트/same-name.md',
      title: 'Same Name Notes',
      kind: 'note',
      primaryTopic: '희소주제',
      localOnly: 0,
      vec: basisVec([[61, 1]]),
      indexedAt: '2026-12-16T07:00:00.000Z',
    });
    ids.unlinkedLocal = insertNote(db, {
      notePath: 'LORE/unlinked-local.md',
      title: 'Unlinked Local Note',
      kind: 'other',
      primaryTopic: null,
      localOnly: 1,
      vec: null,
      indexedAt: '2026-12-16T09:00:00.000Z',
    });

    // Chunks (searchable via FTS5 trigram & vector RRF)
    insertChunk(db, {
      noteId: ids.pubA,
      section: '메커니즘',
      role: 'mechanism',
      text: 'PreToolUse firewall policy validates tool calls at agent boundary.',
      tokens: 'pretooluse firewall policy validates tool calls agent boundary',
      vec: basisVec([[0, 1]]),
    });
    insertChunk(db, {
      noteId: ids.pubB,
      section: '실행 루프',
      role: 'mechanism',
      text: 'Execution harness loop enforces firewall boundary around tool calls.',
      tokens: 'execution harness loop enforces firewall boundary tool calls',
      vec: pairVec(0.75, 1, 0),
    });
    insertChunk(db, {
      noteId: ids.localSecret,
      section: '비공개 메모',
      role: 'general',
      text: 'Local firewall diary with boundary secrets for private workflow.',
      tokens: 'local firewall diary boundary secrets private workflow',
      vec: pairVec(0.92, 2, 0),
    });
    insertChunk(db, {
      noteId: ids.localBridge,
      section: '개인 기록',
      role: 'general',
      text: 'Private firewall bridge notes for internal agent architecture.',
      tokens: 'private firewall bridge internal agent architecture',
      vec: pairVec(0.86, 5, 0),
    });
    insertChunk(db, {
      noteId: ids.pubDup,
      section: '개요',
      role: 'general',
      text: 'Firewall policy mirror concept note.',
      tokens: 'firewall policy mirror concept',
      vec: pairVec(0.985, 4, 0),
    });
    insertChunk(db, {
      noteId: ids.limPub,
      section: '한계',
      role: 'limitation',
      text: 'Agent overconfidence causes unverified tool execution.',
      tokens: 'agent overconfidence unverified tool execution',
      vec: basisVec([[45, 1]]),
    });
    insertChunk(db, {
      noteId: ids.solPub,
      section: '해법',
      role: 'method',
      text: 'Selective abstention verifier calibrates agent confidence scores.',
      tokens: 'selective abstention verifier calibrates agent confidence',
      vec: pairVec(0.84, 46, 45),
    });
    insertChunk(db, {
      noteId: ids.limLocal,
      section: '한계',
      role: 'limitation',
      text: 'Private limitation on uncalibrated agent confidence.',
      tokens: 'private limitation uncalibrated agent confidence',
      vec: pairVec(0.91, 47, 45),
    });

    linkTerm(db, ids.pubA, 'firewall', 'Firewall', 3);
    linkTerm(db, ids.pubB, 'firewall', 'Firewall', 3);
    linkTerm(db, ids.localSecret, 'firewall', 'Firewall', 3);
    linkEntity(db, ids.pubA, 'github', 'org/firewall');
    linkEntity(db, ids.pubB, 'github', 'org/firewall');

    // Edges: synapse_link, wikilink, legacy_related
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'synapse_link', 0.78, '2026-12-16T00:00:00Z')`)
      .run(ids.pubA, ids.hubPub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'synapse_link', 0.90, '2026-12-16T00:00:00Z')`)
      .run(ids.localSecret, ids.localBridge);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triPubA, ids.hubPub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'synapse_link', 0.8, '2026-12-16T00:00:00Z')`)
      .run(ids.hubPub1, ids.triPubB);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'legacy_related', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triPubA, ids.hubPub2);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'legacy_related', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triPubB, ids.hubPub2);

    // Mixed triangle: 1 public hub + 1 local_only hub (excluded when include_local_only=false)
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triMixedA, ids.hubPub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triMixedB, ids.hubPub1);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triMixedA, ids.hubLocal);
    db.prepare(`INSERT INTO edge(src_id, dst_id, kind, weight, updated_at) VALUES (?, ?, 'wikilink', 1.0, '2026-12-16T00:00:00Z')`)
      .run(ids.triMixedB, ids.hubLocal);

    // Saved ideas:
    // 1) pubA <-> pubB cross_topic_bridge saved as 'accepted' (must NOT reappear as live_candidate!)
    const savedPubIdea = db.prepare(`
      INSERT INTO idea(a_id, b_id, signal, score, status, note_path, created_at)
      VALUES (?, ?, 'cross_topic_bridge', 0.81, 'accepted', NULL, '2026-12-16T00:00:00Z')
      RETURNING id
    `).get(ids.pubA, ids.pubB).id;
    db.prepare(`
      INSERT INTO idea_card(idea_id, title, thesis, evidence_json, local_only, synthesis_mode, updated_at)
      VALUES (?, 'Saved Public Bridge', 'Saved public thesis', '{}', 0, 'grounded_offline', '2026-12-16T00:00:00Z')
    `).run(savedPubIdea);

    // 2) limPub <-> solPub paper_repo_gap saved as 'dismissed' (must NOT reappear under status='new' or 'all'!)
    const dismissedIdea = db.prepare(`
      INSERT INTO idea(a_id, b_id, signal, score, status, note_path, created_at)
      VALUES (?, ?, 'paper_repo_gap', 0.76, 'dismissed', NULL, '2026-12-16T00:00:00Z')
      RETURNING id
    `).get(ids.limPub, ids.solPub).id;
    db.prepare(`
      INSERT INTO idea_card(idea_id, title, thesis, evidence_json, local_only, synthesis_mode, updated_at)
      VALUES (?, 'Dismissed Paper Repo Gap', 'Dismissed thesis', '{}', 0, 'grounded_offline', '2026-12-16T00:00:00Z')
    `).run(dismissedIdea);

    // 3) pubA <-> localBridge cross_topic_bridge saved as 'new' with local_only = 1
    const savedLocalIdea = db.prepare(`
      INSERT INTO idea(a_id, b_id, signal, score, status, note_path, created_at)
      VALUES (?, ?, 'cross_topic_bridge', 0.90, 'new', NULL, '2026-12-16T00:00:00Z')
      RETURNING id
    `).get(ids.pubA, ids.localBridge).id;
    db.prepare(`
      INSERT INTO idea_card(idea_id, title, thesis, evidence_json, local_only, synthesis_mode, updated_at)
      VALUES (?, 'Saved Local Idea', 'Local secret thesis', '{}', 1, 'grounded_offline', '2026-12-16T00:00:00Z')
    `).run(savedLocalIdea);

    // paper_watch status rows
    db.prepare(`
      INSERT INTO paper_watch(paper_id, source, axis, title, abstract, url, score, status, first_seen_at, updated_at)
      VALUES
        ('2612.0001', 'arxiv', 'harness', 'Paper 1', 'Abstract 1', 'https://arxiv.org/abs/2612.0001', 0.9, 'candidate', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z'),
        ('2612.0002', 'arxiv', 'self_eval', 'Paper 2', 'Abstract 2', 'https://arxiv.org/abs/2612.0002', 0.8, 'triaged', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z'),
        ('2612.0003', 'arxiv', 'tool_boundary', 'Paper 3', 'Abstract 3', 'https://arxiv.org/abs/2612.0003', 0.7, 'analyzed', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')
    `).run();

    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }

  return { stateRoot, vaultRoot, dbPath, cfg, ids };
}

test('discoverIdeasReadOnly runs on readOnly DB with zero writes and filters local_only notes and neighbors', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-ro-ideas-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { dbPath, cfg } = await seedRichSynapseDb(dir);

  const beforeStat = await stat(dbPath);
  const roDb = openSynapseDb(dbPath, { readOnly: true });
  try {
    assert.throws(() => discoverIdeasReadOnly(null), { code: 'synapse_db_missing' });
    assert.throws(() => discoverIdeasReadOnly(roDb, { signal: 'nope' }), { code: 'invalid_signal' });
    assert.throws(() => discoverIdeasReadOnly(roDb, { limit: 0 }), { code: 'invalid_limit' });

    const allRes = discoverIdeasReadOnly(roDb, {
      config: cfg,
      limit: 50,
      signal: 'all',
      includeLocalOnly: true,
      now: () => new Date('2026-12-16T12:00:00.000Z'),
    });
    assert.equal(allRes.mode, 'read_only');
    assert.equal(allRes.written_notes_count, 0);
    assert.ok(allRes.ideas.some((i) => i.local_only));
    assert.ok(allRes.ideas.some((i) => i.a_path === '10 노트/tri-mixed-a.md' && i.b_path === '10 노트/tri-mixed-b.md'));

    const publicRes = discoverIdeasReadOnly(roDb, {
      config: cfg,
      limit: 50,
      signal: 'all',
      includeLocalOnly: false,
      now: () => new Date('2026-12-16T12:00:00.000Z'),
    });
    assert.equal(publicRes.ideas.some((i) => i.local_only), false);
    assert.equal(
      publicRes.ideas.some((i) => i.a_path.startsWith('LORE/') || i.b_path.startsWith('LORE/')),
      false,
    );
    // tri-mixed only has 1 public hub once hubLocal is filtered out, so it must NOT form a concept_triangle
    assert.equal(
      publicRes.ideas.some((i) => i.a_path === '10 노트/tri-mixed-a.md' && i.b_path === '10 노트/tri-mixed-b.md'),
      false,
    );
    // Any remaining concept_triangle must have zero local_only paths in common_neighbors
    for (const idea of publicRes.ideas) {
      for (const neighbor of idea.evidence.common_neighbors ?? []) {
        assert.equal(neighbor.startsWith('LORE/'), false);
      }
    }

    assert.equal(roDb.prepare('SELECT COUNT(*) AS c FROM synapse_run_log').get().c, 0);
    assert.equal(roDb.prepare('SELECT COUNT(*) AS c FROM idea').get().c, 3);
  } finally {
    roDb.close();
  }

  const afterStat = await stat(dbPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test('MCP protocol handler handles initialize, notifications, ping, tools/list, and JSON-RPC errors', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-proto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { dbPath, stateRoot, cfg } = await seedRichSynapseDb(dir);

  const handler = createSynapseMcpHandler({ config: cfg, stateRoot, dbPath });
  t.after(() => handler.close());

  assert.deepEqual(MCP_PROTOCOL_VERSIONS, ['2025-06-18', '2025-03-26', '2024-11-05']);

  // Initialize version negotiation
  const initKnown = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(initKnown.result.protocolVersion, '2025-03-26');
  assert.deepEqual(initKnown.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(initKnown.result.serverInfo, { name: 'vault-synapse', version: '1.0.0' });

  const initFallback = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(initFallback.result.protocolVersion, '2025-06-18');

  // Notifications must return null (no stdout frame emitted)
  assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);

  // Ping (including id: 0)
  const pingRes = await handler.handleMessage({ jsonrpc: '2.0', id: 0, method: 'ping' });
  assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 0, result: {} });

  // tools/list returns exact 5 read-only tools
  const listRes = await handler.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(listRes.result.tools.length, 5);
  assert.deepEqual(
    listRes.result.tools.map((tool) => tool.name),
    ['vault_search', 'vault_related', 'vault_bridges', 'vault_ideas', 'vault_gaps'],
  );
  for (const tool of listRes.result.tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }
  assert.equal(listRes.result.tools, SYNAPSE_MCP_TOOLS);

  // Invalid requests -> -32600
  for (const badReq of [null, 'str', [], { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 1 }]) {
    const errRes = await handler.handleMessage(badReq);
    assert.equal(errRes.error.code, -32600);
  }

  // Unknown method with id -> -32601
  const unknownMethod = await handler.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
  assert.equal(unknownMethod.error.code, -32601);

  // Bad tools/call params -> -32602
  for (const badParams of [
    null,
    {},
    { name: 'unknown_tool', arguments: {} },
    { name: 'vault_search', arguments: {} },
    { name: 'vault_search', arguments: { query: 123 } },
    { name: 'vault_search', arguments: { query: 'test', k: 0 } },
    { name: 'vault_search', arguments: { query: 'test', k: 31 } },
    { name: 'vault_search', arguments: { query: 'test', k: 1.5 } },
    { name: 'vault_search', arguments: { query: 'test', extra: true } },
    { name: 'vault_related', arguments: [] },
    { name: 'vault_related', arguments: { path: 'a.md', explain: 'yes' } },
    { name: 'vault_bridges', arguments: { signal: 'limitation_solution' } },
    { name: 'vault_bridges', arguments: { limit: 51 } },
    { name: 'vault_ideas', arguments: { status: 'invalid' } },
    { name: 'vault_gaps', arguments: { limit: 31 } },
  ]) {
    const res = await handler.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: badParams });
    assert.equal(res.error.code, -32602, JSON.stringify(badParams));
  }

  // Operational errors -> isError: true without crashing
  const emptyQueryRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'vault_search', arguments: { query: '   ' } },
  });
  assert.equal(emptyQueryRes.result.isError, true);
  assert.equal(JSON.parse(emptyQueryRes.result.content[0].text).error, 'invalid_query');

  const notFoundRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'vault_related', arguments: { path: '10 노트/missing-note.md' } },
  });
  assert.equal(notFoundRes.result.isError, true);
  assert.equal(JSON.parse(notFoundRes.result.content[0].text).error, 'note_not_found');

  const ambiguousRes = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'vault_related', arguments: { path: 'same-name.md' } },
  });
  assert.equal(ambiguousRes.result.isError, true);
  assert.equal(JSON.parse(ambiguousRes.result.content[0].text).error, 'note_ambiguous');

  const missingDbHandler = createSynapseMcpHandler({
    config: cfg,
    stateRoot,
    dbPath: path.join(dir, 'does-not-exist.db'),
  });
  t.after(() => missingDbHandler.close());
  const missingDbRes = await missingDbHandler.handleMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'vault_gaps', arguments: {} },
  });
  assert.equal(missingDbRes.result.isError, true);
  assert.equal(JSON.parse(missingDbRes.result.content[0].text).error, 'synapse_db_missing');
});

test('all 5 MCP tools work read-only, respect include_local_only=false, reuse/fallback embedder, and leave DB immutable', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { dbPath, stateRoot, cfg } = await seedRichSynapseDb(dir);

  const beforeStat = await stat(dbPath);
  let embedCalls = 0;
  const sharedEmbedder = {
    async embedQuery() {
      embedCalls += 1;
      return basisVec([[0, 1]]);
    },
  };

  const handler = createSynapseMcpHandler({
    config: cfg,
    stateRoot,
    dbPath,
    embedder: sharedEmbedder,
    now: () => new Date('2026-12-16T12:00:00.000Z'),
  });
  t.after(() => handler.close());

  const callTool = async (name, args, id = 1) => {
    const res = await handler.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(res.error, undefined);
    return res.result;
  };

  // 1) vault_search (shared embedder reused -> hybrid_rrf, no_embed -> fts5, include_local_only=false filters)
  const searchAll = await callTool('vault_search', { query: 'firewall boundary', k: 2, include_local_only: true }, 10);
  assert.equal(searchAll.isError, false);
  assert.equal(searchAll.structuredContent.mode, 'hybrid_rrf');
  assert.equal(searchAll.structuredContent.count, 2);
  assert.deepEqual(JSON.parse(searchAll.content[0].text), searchAll.structuredContent);

  const searchPublicOnly = await callTool('vault_search', { query: 'firewall boundary', k: 3, include_local_only: false }, 11);
  assert.equal(searchPublicOnly.isError, false);
  assert.equal(embedCalls, 2);
  assert.ok(searchPublicOnly.structuredContent.results.length >= 2);
  assert.equal(searchPublicOnly.structuredContent.results.some((r) => r.local_only), false);

  const searchNoEmbed = await callTool('vault_search', { query: 'firewall boundary', k: 5, no_embed: true }, 12);
  assert.equal(searchNoEmbed.isError, false);
  assert.equal(searchNoEmbed.structuredContent.mode, 'fts5');
  assert.equal(embedCalls, 2);

  // Failing embedder must fall back cleanly to FTS5
  const failingHandler = createSynapseMcpHandler({
    config: cfg,
    stateRoot,
    dbPath,
    embedder: {
      async embedQuery() {
        const err = new Error('worker failed');
        err.code = 'synapse_worker_failed';
        throw err;
      },
    },
  });
  t.after(() => failingHandler.close());
  const fallbackRes = await failingHandler.handleMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'vault_search', arguments: { query: 'firewall boundary', k: 5 } },
  });
  assert.equal(fallbackRes.result.isError, false);
  assert.equal(fallbackRes.result.structuredContent.mode, 'fts5');
  assert.ok(fallbackRes.result.structuredContent.count >= 1);

  // 2) vault_related (filters local_only candidates & duplicates; refuses local_only source when include_local_only=false)
  const relAll = await callTool('vault_related', { path: '10 노트/pub-a.md', k: 5, include_local_only: true }, 20);
  assert.equal(relAll.isError, false);
  assert.ok(relAll.structuredContent.candidates.some((c) => c.local_only));
  assert.ok(relAll.structuredContent.duplicates.some((d) => d.path === 'LORE/local-dup.md'));
  assert.ok(relAll.structuredContent.duplicates.some((d) => d.path === '10 노트/pub-dup.md'));

  const relPublic = await callTool('vault_related', { path: '10 노트/pub-a.md', k: 5, include_local_only: false }, 21);
  assert.equal(relPublic.isError, false);
  assert.equal(relPublic.structuredContent.candidates.some((c) => c.local_only), false);
  assert.equal(relPublic.structuredContent.duplicates.some((d) => d.path === 'LORE/local-dup.md'), false);
  assert.ok(relPublic.structuredContent.duplicates.some((d) => d.path === '10 노트/pub-dup.md'));

  const relLocalRefused = await callTool('vault_related', { path: 'LORE/local-secret.md', include_local_only: false }, 22);
  assert.equal(relLocalRefused.isError, true);
  assert.equal(JSON.parse(relLocalRefused.content[0].text).error, 'local_only_filtered');

  // 3) vault_bridges (restricted to cross_topic_bridge and concept_triangle)
  const bridgesAll = await callTool('vault_bridges', { limit: 15, signal: 'all', include_local_only: true }, 30);
  assert.equal(bridgesAll.isError, false);
  assert.ok(bridgesAll.structuredContent.bridges.length >= 2);
  for (const item of bridgesAll.structuredContent.bridges) {
    assert.ok(item.signal === 'cross_topic_bridge' || item.signal === 'concept_triangle');
  }
  assert.ok(bridgesAll.structuredContent.bridges.some((b) => b.local_only));

  const bridgesPublic = await callTool('vault_bridges', { limit: 15, signal: 'all', include_local_only: false }, 31);
  assert.equal(bridgesPublic.isError, false);
  assert.equal(bridgesPublic.structuredContent.bridges.some((b) => b.local_only), false);
  assert.equal(
    bridgesPublic.structuredContent.bridges.some((b) => b.a_path === '10 노트/tri-mixed-a.md' && b.b_path === '10 노트/tri-mixed-b.md'),
    false,
  );
  assert.ok(
    bridgesPublic.structuredContent.bridges.some((b) => b.signal === 'concept_triangle' && b.a_path === '10 노트/tri-pub-a.md'),
  );

  const bridgesCrossOnly = await callTool('vault_bridges', { limit: 15, signal: 'cross_topic_bridge', include_local_only: false }, 32);
  assert.equal(bridgesCrossOnly.isError, false);
  assert.ok(bridgesCrossOnly.structuredContent.bridges.length >= 1);
  assert.equal(bridgesCrossOnly.structuredContent.bridges.every((b) => b.signal === 'cross_topic_bridge'), true);

  const bridgesTriOnly = await callTool('vault_bridges', { limit: 15, signal: 'concept_triangle', include_local_only: false }, 33);
  assert.equal(bridgesTriOnly.isError, false);
  assert.ok(bridgesTriOnly.structuredContent.bridges.length >= 1);
  assert.equal(bridgesTriOnly.structuredContent.bridges.every((b) => b.signal === 'concept_triangle'), true);

  // 4) vault_ideas (saved + live_candidate supplementation + deduplication + status/local_only filtering)
  const ideasAll = await callTool('vault_ideas', { status: 'all', limit: 15, include_live_candidates: true, include_local_only: true }, 40);
  assert.equal(ideasAll.isError, false);
  assert.equal(ideasAll.structuredContent.saved_count, 3);
  assert.ok(ideasAll.structuredContent.live_candidates_count >= 1);
  // Saved accepted pubA<->pubB must appear ONCE as 'saved', never duplicated as 'live_candidate'
  const pubBridgeItems = ideasAll.structuredContent.ideas.filter(
    (i) => i.signal === 'cross_topic_bridge' && i.a_path === '10 노트/pub-a.md' && i.b_path === '10 노트/pub-b.md',
  );
  assert.equal(pubBridgeItems.length, 1);
  assert.equal(pubBridgeItems[0].source, 'saved');
  // Dismissed limPub<->solPub paper_repo_gap must NOT reappear as 'live_candidate'
  const dismissedItems = ideasAll.structuredContent.ideas.filter(
    (i) => i.signal === 'paper_repo_gap' && i.a_path === '10 노트/lim-pub.md' && i.b_path === '10 노트/sol-pub.md',
  );
  assert.equal(dismissedItems.length, 1);
  assert.equal(dismissedItems[0].source, 'saved');

  const ideasPublic = await callTool('vault_ideas', { status: 'all', limit: 15, include_live_candidates: true, include_local_only: false }, 41);
  assert.equal(ideasPublic.isError, false);
  assert.equal(ideasPublic.structuredContent.ideas.some((i) => i.local_only), false);

  const ideasAccepted = await callTool('vault_ideas', { status: 'accepted', limit: 15, include_live_candidates: true }, 42);
  assert.equal(ideasAccepted.isError, false);
  assert.equal(ideasAccepted.structuredContent.saved_count, 1);
  assert.equal(ideasAccepted.structuredContent.live_candidates_count, 0);
  assert.equal(ideasAccepted.structuredContent.ideas[0].status, 'accepted');

  const ideasNoLive = await callTool('vault_ideas', { status: 'all', limit: 15, include_live_candidates: false }, 43);
  assert.equal(ideasNoLive.isError, false);
  assert.equal(ideasNoLive.structuredContent.live_candidates_count, 0);
  assert.equal(ideasNoLive.structuredContent.count, 3);

  const ideasNewPublic = await callTool('vault_ideas', { status: 'new', limit: 15, include_live_candidates: true, include_local_only: false }, 44);
  assert.equal(ideasNewPublic.isError, false);
  assert.equal(ideasNewPublic.structuredContent.ideas.some((i) => i.local_only), false);
  assert.equal(ideasNewPublic.structuredContent.ideas.every((i) => i.status === 'new'), true);
  assert.ok(ideasNewPublic.structuredContent.live_candidates_count >= 1);

  // 5) vault_gaps (coverage, unlinked_notes, limitation_solutions, paper_repo_gaps, notes_by_kind, sparse_topics, paper_watch)
  const gapsAll = await callTool('vault_gaps', { limit: 10, include_local_only: true }, 50);
  assert.equal(gapsAll.isError, false);
  assert.equal(gapsAll.structuredContent.coverage.notes_total, 19);
  assert.equal(
    gapsAll.structuredContent.coverage.notes_linked + gapsAll.structuredContent.coverage.unlinked_count,
    gapsAll.structuredContent.coverage.notes_total,
  );
  assert.equal(gapsAll.structuredContent.coverage.synapse_links_total, 3);
  assert.ok(gapsAll.structuredContent.unlinked_notes.some((n) => n.local_only));
  assert.ok(gapsAll.structuredContent.limitation_solutions.length >= 1);
  assert.ok(gapsAll.structuredContent.paper_repo_gaps.length >= 1);
  assert.ok(gapsAll.structuredContent.notes_by_kind.concept >= 1);
  assert.ok(gapsAll.structuredContent.sparse_topics.length >= 1);
  assert.deepEqual(gapsAll.structuredContent.paper_watch, {
    available: true,
    total: 3,
    by_status: { candidate: 1, triaged: 1, analyzed: 1, dismissed: 0 },
  });

  const gapsPublic = await callTool('vault_gaps', { limit: 10, include_local_only: false }, 51);
  assert.equal(gapsPublic.isError, false);
  assert.equal(gapsPublic.structuredContent.coverage.notes_total, 13);
  assert.equal(gapsPublic.structuredContent.coverage.synapse_links_total, 2);
  assert.equal(gapsPublic.structuredContent.unlinked_notes.some((n) => n.local_only), false);
  assert.equal(gapsPublic.structuredContent.limitation_solutions.some((i) => i.local_only), false);
  assert.equal(gapsPublic.structuredContent.paper_repo_gaps.some((i) => i.local_only), false);

  // Verify DB mtime and row counts remain completely untouched
  const afterStat = await stat(dbPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  const verifyDb = openSynapseDb(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM synapse_run_log').get().c, 0);
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM idea').get().c, 3);
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS c FROM idea_card').get().c, 3);
  } finally {
    verifyDb.close();
  }
});

test('vault_gaps handles older DB without paper_watch/idea tables (hasTable-safe)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-v1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'legacy.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE note (
      id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, meta_hash TEXT NOT NULL,
      body_hash TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
      primary_topic TEXT, summary TEXT NOT NULL, local_only INTEGER NOT NULL DEFAULT 0,
      synapse_external TEXT, classification_locked INTEGER NOT NULL DEFAULT 0,
      paper_id TEXT, code_url TEXT, github_stars INTEGER, community INTEGER,
      note_vec BLOB, indexed_at TEXT NOT NULL
    );
    CREATE TABLE chunk (
      id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL, ord INTEGER NOT NULL,
      section TEXT NOT NULL, role TEXT NOT NULL, content_hash TEXT NOT NULL,
      text TEXT NOT NULL, tokens_ko_en TEXT NOT NULL, vec BLOB
    );
    CREATE TABLE term (id INTEGER PRIMARY KEY, canonical TEXT UNIQUE NOT NULL, display TEXT NOT NULL, df INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE note_term (note_id INTEGER NOT NULL, term_id INTEGER NOT NULL, PRIMARY KEY (note_id, term_id));
    CREATE TABLE entity (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(kind, value));
    CREATE TABLE note_entity (note_id INTEGER NOT NULL, entity_id INTEGER NOT NULL, PRIMARY KEY (note_id, entity_id));
    CREATE TABLE edge (src_id INTEGER NOT NULL, dst_id INTEGER NOT NULL, kind TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0, reason TEXT, updated_at TEXT NOT NULL);
  `);
  insertNote(db, { notePath: '10 노트/orphan.md', title: 'Orphan', kind: 'note', primaryTopic: '고아' });
  db.close();

  const handler = createSynapseMcpHandler({ dbPath });
  t.after(() => handler.close());
  const res = await handler.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'vault_gaps', arguments: {} },
  });
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.paper_watch.available, false);
  assert.equal(res.result.structuredContent.paper_watch.total, 0);
  assert.equal(res.result.structuredContent.coverage.unlinked_count, 1);
});

test('serveSynapseMcp streams JSON-RPC over PassThrough stdio, emits -32700 on bad JSON, and closes lazy embedClient on EOF', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-stdio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { dbPath, stateRoot, cfg } = await seedRichSynapseDb(dir);

  // Set up lightweight mock node-llama-cpp runtime so lazy createEmbedClient spawns real embed-worker.js
  const runtimeDir = path.join(stateRoot, 'synapse-runtime');
  const llamaDir = path.join(runtimeDir, 'node_modules', 'node-llama-cpp');
  await mkdir(llamaDir, { recursive: true });
  await writeFile(path.join(runtimeDir, 'package.json'), '{"name":"runtime","type":"module"}\n');
  await writeFile(path.join(llamaDir, 'package.json'), '{"name":"node-llama-cpp","type":"module","main":"./index.js"}\n');
  await writeFile(path.join(llamaDir, 'index.js'), `
export const LlamaLogLevel = { error: 'error' };
export async function getLlama() {
  return {
    gpu: 'metal-mock',
    async loadModel() {
      return {
        tokenize(text) { return String(text).split(/\\s+/u).filter(Boolean); },
        async createEmbeddingContext() {
          return {
            async getEmbeddingFor() {
              const vector = new Float32Array(768);
              vector[0] = 1;
              return { vector };
            },
            async dispose() {},
          };
        },
        async dispose() {},
      };
    },
    async dispose() {},
  };
}
`);
  const modelDir = path.join(stateRoot, 'models');
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'embeddinggemma-300M-Q8_0.gguf'), 'mock-gguf');

  const stdinStream = new PassThrough();
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdoutText = '';
  let stderrText = '';
  stdoutStream.setEncoding('utf8').on('data', (chunk) => { stdoutText += chunk; });
  stderrStream.setEncoding('utf8').on('data', (chunk) => { stderrText += chunk; });

  const serverDone = serveSynapseMcp({
    config: cfg,
    stateRoot,
    dbPath,
    stdin: stdinStream,
    stdout: stdoutStream,
    stderr: stderrStream,
  });

  stdinStream.write('\n   \n'); // ignored empty lines
  stdinStream.write('{not valid json\n'); // -32700 parse error
  stdinStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  stdinStream.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  stdinStream.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'vault_search', arguments: { query: 'firewall', k: 3 } } })}\n`);
  stdinStream.end();

  await serverDone;
  assert.equal(stderrText, '');

  const lines = stdoutText.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[0].id, null);
  assert.equal(lines[1].id, 1);
  assert.equal(lines[1].result.protocolVersion, '2025-06-18');
  assert.equal(lines[2].id, 2);
  assert.equal(lines[2].result.isError, false);
  assert.equal(lines[2].result.structuredContent.mode, 'hybrid_rrf');
});

test('CLI rejects invalid synapse serve-mcp flags and live child process completes stdio MCP round-trip cleanly', async (t) => {
  // Invalid extra flags return exit code 2 without loading config
  let loads = 0;
  const out = [];
  const badExit = await runCli(['synapse', 'serve-mcp', '--bad-flag'], {
    deps: {
      load: async () => {
        loads += 1;
        return {};
      },
      synapseServeMcp: async () => {
        throw new Error('should not execute');
      },
    },
    write: (s) => out.push(s),
    writeError: () => {},
  });
  assert.equal(badExit, 2);
  assert.equal(loads, 0);

  // HELP mentions synapse serve-mcp
  const helpOut = [];
  assert.equal(await runCli(['--help'], { write: (s) => helpOut.push(s), writeError: () => {} }), 0);
  assert.match(helpOut.join('\n'), /synapse serve-mcp/u);

  // Live child process round-trip
  const dir = await mkdtemp(path.join(tmpdir(), 'synapse-mcp-child-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { stateRoot, dbPath } = await seedRichSynapseDb(dir);
  const beforeStat = await stat(dbPath);

  const child = spawn(process.execPath, [BIN_PATH, '--config-root', stateRoot, 'synapse', 'serve-mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let childStdout = '';
  let childStderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { childStdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { childStderr += chunk; });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'vault_search', arguments: { query: 'firewall', no_embed: true, k: 3 } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vault_related', arguments: { path: '10 노트/pub-a.md', include_local_only: false } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'vault_bridges', arguments: { limit: 5, include_local_only: false } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'vault_ideas', arguments: { limit: 5, include_local_only: false } } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'vault_gaps', arguments: { limit: 5, include_local_only: false } } },
  ];
  for (const req of requests) {
    child.stdin.write(`${JSON.stringify(req)}\n`);
  }
  child.stdin.write('{bad_json\n');
  child.stdin.end();

  const exitInfo = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  assert.equal(exitInfo.code, 0);
  assert.equal(exitInfo.signal, null);
  assert.equal(childStderr, '');

  const responses = childStdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses.length, 9);
  assert.equal(responses[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(responses[1], { jsonrpc: '2.0', id: 2, result: {} });
  assert.equal(responses[2].result.tools.length, 5);
  for (const idx of [3, 4, 5, 6, 7]) {
    assert.equal(responses[idx].result.isError, false);
  }
  assert.equal(responses[8].error.code, -32700);

  const afterStat = await stat(dbPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

  // Live child process also shuts down cleanly on SIGTERM without closing stdin first
  const sigChild = spawn(process.execPath, [BIN_PATH, '--config-root', stateRoot, 'synapse', 'serve-mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let sigStdout = '';
  let sigStderr = '';
  sigChild.stdout.setEncoding('utf8').on('data', (chunk) => { sigStdout += chunk; });
  sigChild.stderr.setEncoding('utf8').on('data', (chunk) => { sigStderr += chunk; });

  await new Promise((resolve) => {
    sigChild.stdout.once('data', resolve);
    sigChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  });
  sigChild.kill('SIGTERM');

  const sigExit = await new Promise((resolve, reject) => {
    sigChild.once('error', reject);
    sigChild.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.equal(sigExit.code, 0);
  assert.equal(sigExit.signal, null);
  assert.equal(sigStderr, '');
  assert.deepEqual(JSON.parse(sigStdout.trim()), { jsonrpc: '2.0', id: 1, result: {} });
});
