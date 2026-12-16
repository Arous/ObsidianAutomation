import { existsSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { createEmbedClient } from './embed-client.js';
import { discoverIdeasReadOnly, listSynapseIdeas } from './ideas.js';
import { findRelatedNotes, searchSynapse } from './query.js';
import { openSynapseDb } from './schema.js';

export const MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

const SERVER_INFO = Object.freeze({
  name: 'vault-synapse',
  version: '1.0.0',
});

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FLOAT_EPS = 1e-9;

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

export const SYNAPSE_MCP_TOOLS = deepFreeze([
  {
    name: 'vault_search',
    description: 'Search indexed Obsidian vault notes using hybrid vector + FTS5 trigram RRF (or FTS5 fallback) on a read-only synapse.db handle.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query text (Korean and/or English).',
        },
        k: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 10,
          description: 'Maximum number of notes to return (1..30).',
        },
        no_embed: {
          type: 'boolean',
          default: false,
          description: 'Skip local embedding inference and use FTS5 trigram search only.',
        },
        include_local_only: {
          type: 'boolean',
          default: true,
          description: 'Include local_only notes (LORE, private folders) in search results.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'vault_related',
    description: 'Find semantically related notes and near-duplicates for a target vault note on a read-only synapse.db handle.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Vault-relative path or unique note filename/title stem.',
        },
        k: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 8,
          description: 'Maximum number of related candidates to return (1..30).',
        },
        explain: {
          type: 'boolean',
          default: true,
          description: 'Include shared terms, shared entities, and policy reasons per candidate.',
        },
        include_local_only: {
          type: 'boolean',
          default: true,
          description: 'Allow querying local_only source notes and returning local_only candidates/duplicates.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'vault_bridges',
    description: 'Discover unlinked cross-topic bridges and concept triangles across the vault without writing to the database or vault.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum number of bridge candidates to return (1..50).',
        },
        signal: {
          type: 'string',
          enum: ['all', 'cross_topic_bridge', 'concept_triangle'],
          default: 'all',
          description: 'Bridge signal filter.',
        },
        include_local_only: {
          type: 'boolean',
          default: true,
          description: 'Include bridges involving local_only notes or local_only common neighbors.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'vault_ideas',
    description: 'List saved Synapse ideas and optionally supplement with fresh unpersisted live discovery candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', 'new', 'draft', 'accepted', 'dismissed'],
          default: 'all',
          description: 'Filter saved ideas by status.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum number of ideas to return (1..50).',
        },
        include_live_candidates: {
          type: 'boolean',
          default: true,
          description: 'Supplement under-limit all/new queries with deduplicated live discovery candidates.',
        },
        include_local_only: {
          type: 'boolean',
          default: true,
          description: 'Include ideas referencing local_only notes.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'vault_gaps',
    description: 'Return a read-only vault link coverage, unlinked note, limitation-solution, paper-repo gap, kind/topic distribution, and paper_watch report.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 10,
          description: 'Maximum items per section (unlinked notes, gap signals, sparse topics) (1..30).',
        },
        include_local_only: {
          type: 'boolean',
          default: true,
          description: 'Include local_only notes, links, and candidates in the report.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
]);

const TOOL_MAP = new Map(SYNAPSE_MCP_TOOLS.map((tool) => [tool.name, tool]));

function codedError(code, message = code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function rpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id, error };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidRpcId(id) {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function hasTable(db, tableName) {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return Boolean(row);
}

function toNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function validateToolArguments(toolDef, rawArgs) {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
    throw rpcError(-32602, 'Invalid params: arguments must be an object');
  }
  const input = rawArgs ?? {};
  const schema = toolDef.inputSchema;
  const props = schema.properties ?? {};
  const required = schema.required ?? [];

  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(props, key)) {
      throw rpcError(-32602, `Invalid params: unknown argument "${key}"`);
    }
  }
  for (const reqKey of required) {
    if (!Object.hasOwn(input, reqKey) || input[reqKey] === undefined) {
      throw rpcError(-32602, `Invalid params: missing required argument "${reqKey}"`);
    }
  }

  const parsed = {};
  for (const [key, spec] of Object.entries(props)) {
    const val = Object.hasOwn(input, key) && input[key] !== undefined ? input[key] : spec.default;
    if (spec.type === 'string') {
      if (typeof val !== 'string') {
        throw rpcError(-32602, `Invalid params: "${key}" must be a string`);
      }
      if (spec.enum && !spec.enum.includes(val)) {
        throw rpcError(-32602, `Invalid params: "${key}" must be one of ${spec.enum.join(', ')}`);
      }
    } else if (spec.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val) || val < spec.minimum || val > spec.maximum) {
        throw rpcError(-32602, `Invalid params: "${key}" must be an integer between ${spec.minimum} and ${spec.maximum}`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw rpcError(-32602, `Invalid params: "${key}" must be a boolean`);
      }
    }
    parsed[key] = val;
  }
  return parsed;
}

function buildPairOrderKey(aId, bId, signal) {
  const lo = Math.min(aId, bId);
  const hi = Math.max(aId, bId);
  return `${lo}:${hi}:${signal}`;
}

function compareBridgeCandidates(x, y) {
  const scoreDiff = y.score - x.score;
  if (Math.abs(scoreDiff) > FLOAT_EPS) return scoreDiff;
  return x.signal.localeCompare(y.signal)
    || x.a_path.localeCompare(y.a_path)
    || x.b_path.localeCompare(y.b_path);
}

/**
 * Create a JSON-RPC 2.0 handler exposing the 5 read-only Synapse MCP tools.
 */
export function createSynapseMcpHandler({
  config = null,
  stateRoot = null,
  dbPath = null,
  embedder = null,
  now = () => new Date(),
} = {}) {
  let ownSharedEmbedder = null;
  let closed = false;

  const resolveDbPath = () => dbPath
    ?? config?.synapse?.db_path
    ?? (stateRoot ? path.join(stateRoot, 'synapse.db') : null);

  const withReadOnlyDb = async (fn) => {
    const targetDbPath = resolveDbPath();
    if (!targetDbPath || (targetDbPath !== ':memory:' && !existsSync(targetDbPath))) {
      throw codedError(
        'synapse_db_missing',
        targetDbPath ? `Synapse index missing at ${targetDbPath}` : 'synapse.db path is not configured',
      );
    }
    const db = openSynapseDb(targetDbPath, { readOnly: true });
    try {
      return await fn(db);
    } finally {
      db.close();
    }
  };

  const resolveSharedEmbedder = () => {
    if (embedder) return embedder;
    if (closed) return null;
    if (ownSharedEmbedder) return ownSharedEmbedder;

    const embCfg = config?.synapse?.embedder ?? {};
    const runtimeDir = embCfg.runtime_dir ?? (stateRoot ? path.join(stateRoot, 'synapse-runtime') : null);
    const modelPath = embCfg.model_path ?? (stateRoot ? path.join(stateRoot, 'models', 'embeddinggemma-300M-Q8_0.gguf') : null);
    if (!runtimeDir || !modelPath) return null;
    if (!existsSync(path.join(runtimeDir, 'node_modules', 'node-llama-cpp')) || !existsSync(modelPath)) {
      return null;
    }

    ownSharedEmbedder = createEmbedClient({
      runtimeDir,
      modelPath,
      idleTimeoutMs: embCfg.idle_timeout_ms ?? 60_000,
      maxTokens: embCfg.max_tokens ?? 500,
      gpu: embCfg.gpu ?? 'auto',
    });
    return ownSharedEmbedder;
  };

  const runVaultSearch = async (args) => {
    const { query, k, no_embed: noEmbed, include_local_only: includeLocalOnly } = args;
    if (!query.trim()) {
      throw codedError('invalid_query', 'query must not be empty');
    }

    return withReadOnlyDb(async (db) => {
      const internalK = includeLocalOnly ? k : Math.min(100, k * 3);
      const client = noEmbed ? null : resolveSharedEmbedder();
      let raw;

      if (client) {
        try {
          raw = await searchSynapse({
            db,
            query,
            k: internalK,
            noEmbed: false,
            embedder: client,
            config,
            stateRoot,
          });
        } catch (err) {
          if (err?.code === 'invalid_query' || String(err?.message ?? '').startsWith('SQLITE_')) {
            throw err;
          }
          raw = await searchSynapse({
            db,
            query,
            k: internalK,
            noEmbed: true,
            config,
            stateRoot,
          });
        }
      } else {
        raw = await searchSynapse({
          db,
          query,
          k: internalK,
          noEmbed: true,
          config,
          stateRoot,
        });
      }

      const results = (includeLocalOnly ? raw.results : raw.results.filter((r) => !r.local_only)).slice(0, k);
      return {
        query: raw.query,
        mode: raw.mode,
        count: results.length,
        results,
      };
    });
  };

  const runVaultRelated = (args) => withReadOnlyDb((db) => {
    const { path: notePath, k, explain, include_local_only: includeLocalOnly } = args;
    const res = findRelatedNotes({
      db,
      notePath,
      k: includeLocalOnly ? k : 1_000_000,
      explain,
      config,
    });

    if (!includeLocalOnly && res.note.local_only) {
      throw codedError('local_only_filtered', `Note "${res.note.path}" is local_only`);
    }

    let candidates = res.candidates;
    let duplicates = res.duplicates;
    if (!includeLocalOnly) {
      candidates = candidates.filter((c) => !c.local_only).slice(0, k);
      if (duplicates.length > 0) {
        const localStmt = db.prepare('SELECT local_only FROM note WHERE path = ?');
        duplicates = duplicates.filter((d) => !Boolean(localStmt.get(d.path)?.local_only));
      }
    } else {
      candidates = candidates.slice(0, k);
    }

    return {
      note: res.note,
      mode: res.mode,
      count: candidates.length,
      candidates,
      duplicates,
    };
  });

  const runVaultBridges = (args) => withReadOnlyDb((db) => {
    const { limit, signal, include_local_only: includeLocalOnly } = args;
    if (signal === 'cross_topic_bridge' || signal === 'concept_triangle') {
      const res = discoverIdeasReadOnly(db, {
        config,
        limit,
        signal,
        includeLocalOnly,
        now,
      });
      return {
        signal,
        include_local_only: includeLocalOnly,
        scanned_notes: res.scanned_notes,
        candidates_considered: res.candidates_considered,
        count: res.ideas.length,
        bridges: res.ideas,
      };
    }

    const bridgeRes = discoverIdeasReadOnly(db, {
      config,
      limit,
      signal: 'cross_topic_bridge',
      includeLocalOnly,
      now,
    });
    const triRes = discoverIdeasReadOnly(db, {
      config,
      limit,
      signal: 'concept_triangle',
      includeLocalOnly,
      now,
    });
    const bridges = [...bridgeRes.ideas, ...triRes.ideas]
      .sort(compareBridgeCandidates)
      .slice(0, limit);

    return {
      signal: 'all',
      include_local_only: includeLocalOnly,
      scanned_notes: bridgeRes.scanned_notes,
      candidates_considered: bridgeRes.candidates_considered + triRes.candidates_considered,
      count: bridges.length,
      bridges,
    };
  });

  const runVaultIdeas = (args) => withReadOnlyDb((db) => {
    const {
      status,
      limit,
      include_live_candidates: includeLiveCandidates,
      include_local_only: includeLocalOnly,
    } = args;

    const queryStatus = status === 'all' ? null : status;
    const listLimit = includeLocalOnly ? limit : 100;
    const listed = listSynapseIdeas({ db, status: queryStatus, limit: listLimit });
    const saved = (includeLocalOnly
      ? listed.ideas
      : listed.ideas.filter((item) => !item.local_only)
    ).slice(0, limit).map((item) => ({ ...item, source: 'saved' }));

    const canSupplement = includeLiveCandidates
      && saved.length < limit
      && (status === 'all' || status === 'new');

    const liveCandidates = [];
    if (canSupplement) {
      const existingKeys = new Set();
      if (hasTable(db, 'idea')) {
        for (const row of db.prepare('SELECT a_id, b_id, signal FROM idea').all()) {
          existingKeys.add(buildPairOrderKey(row.a_id, row.b_id, row.signal));
        }
      }
      for (const item of saved) {
        existingKeys.add(buildPairOrderKey(item.a_id, item.b_id, item.signal));
      }

      const remaining = limit - saved.length;
      const discoverLimit = Math.min(100, remaining + existingKeys.size);
      const discovered = discoverIdeasReadOnly(db, {
        config,
        limit: discoverLimit,
        signal: 'all',
        includeLocalOnly,
        now,
      });

      for (const cand of discovered.ideas) {
        const key = buildPairOrderKey(cand.a_id, cand.b_id, cand.signal);
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        liveCandidates.push({ ...cand, source: 'live_candidate' });
        if (liveCandidates.length >= remaining) break;
      }
    }

    const ideas = [...saved, ...liveCandidates];
    return {
      status,
      include_local_only: includeLocalOnly,
      include_live_candidates: includeLiveCandidates,
      saved_count: saved.length,
      live_candidates_count: liveCandidates.length,
      count: ideas.length,
      ideas,
    };
  });

  const runVaultGaps = (args) => withReadOnlyDb((db) => {
    const { limit, include_local_only: includeLocalOnly } = args;
    const noteWhere = includeLocalOnly ? '' : 'WHERE local_only = 0';
    const noteWhereN = includeLocalOnly ? '' : 'WHERE n.local_only = 0';

    const notesTotal = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM note ${noteWhere}`).get()?.c,
    );

    const hasEdgeTable = hasTable(db, 'edge');
    let notesLinked = 0;
    let synapseLinksTotal = 0;
    let unlinkedRows = [];

    if (hasEdgeTable) {
      const edgeVisibility = includeLocalOnly ? '' : 'AND s.local_only = 0 AND d.local_only = 0';
      const noteVisibility = includeLocalOnly ? '' : 'n.local_only = 0 AND';
      const linkedPredicate = `
        EXISTS (
          SELECT 1 FROM edge e
          JOIN note s ON s.id = e.src_id
          JOIN note d ON d.id = e.dst_id
          WHERE e.kind IN ('wikilink', 'synapse_link')
            ${edgeVisibility}
            AND (e.src_id = n.id OR e.dst_id = n.id)
        )
      `;
      synapseLinksTotal = toNonNegInt(
        db.prepare(`
          SELECT COUNT(*) AS c
          FROM edge e
          JOIN note s ON s.id = e.src_id
          JOIN note d ON d.id = e.dst_id
          WHERE e.kind = 'synapse_link'
            ${edgeVisibility}
        `).get()?.c,
      );
      notesLinked = toNonNegInt(
        db.prepare(`SELECT COUNT(*) AS c FROM note n WHERE ${noteVisibility} ${linkedPredicate}`).get()?.c,
      );
      unlinkedRows = db.prepare(`
        SELECT n.id, n.path, n.title, n.kind, n.primary_topic, n.local_only
        FROM note n
        WHERE ${noteVisibility} NOT ${linkedPredicate}
        ORDER BY n.indexed_at DESC, n.path ASC
        LIMIT ?
      `).all(limit);
    } else {
      unlinkedRows = db.prepare(`
        SELECT n.id, n.path, n.title, n.kind, n.primary_topic, n.local_only
        FROM note n
        ${noteWhereN}
        ORDER BY n.indexed_at DESC, n.path ASC
        LIMIT ?
      `).all(limit);
    }

    const unlinkedCount = Math.max(0, notesTotal - notesLinked);
    const unlinkedNotes = unlinkedRows.map((row) => ({
      id: row.id,
      path: row.path,
      title: row.title,
      kind: row.kind,
      primary_topic: row.primary_topic ?? null,
      local_only: Boolean(row.local_only),
    }));

    const notesByKind = {};
    for (const row of db.prepare(`
      SELECT kind, COUNT(*) AS c
      FROM note
      ${noteWhere}
      GROUP BY kind
      ORDER BY c DESC, kind ASC
    `).all()) {
      if (row.kind && !FORBIDDEN_MAP_KEYS.has(row.kind)) {
        notesByKind[row.kind] = toNonNegInt(row.c);
      }
    }

    const sparseTopics = db.prepare(`
      SELECT
        CASE WHEN primary_topic IS NULL OR TRIM(primary_topic) = '' THEN NULL ELSE TRIM(primary_topic) END AS primary_topic,
        COUNT(*) AS count
      FROM note
      ${noteWhere}
      GROUP BY 1
      ORDER BY count ASC, COALESCE(primary_topic, '') ASC
      LIMIT ?
    `).all(limit).map((row) => ({
      primary_topic: row.primary_topic ?? null,
      count: toNonNegInt(row.count),
    }));

    const limSolRes = discoverIdeasReadOnly(db, {
      config,
      limit,
      signal: 'limitation_solution',
      includeLocalOnly,
      now,
    });
    const paperRepoRes = discoverIdeasReadOnly(db, {
      config,
      limit,
      signal: 'paper_repo_gap',
      includeLocalOnly,
      now,
    });

    const paperWatch = {
      available: hasTable(db, 'paper_watch'),
      total: 0,
      by_status: {
        candidate: 0,
        triaged: 0,
        analyzed: 0,
        dismissed: 0,
      },
    };
    if (paperWatch.available) {
      for (const row of db.prepare('SELECT status, COUNT(*) AS c FROM paper_watch GROUP BY status').all()) {
        const count = toNonNegInt(row.c);
        paperWatch.total += count;
        if (row.status && !FORBIDDEN_MAP_KEYS.has(row.status)) {
          paperWatch.by_status[row.status] = count;
        }
      }
    }

    return {
      include_local_only: includeLocalOnly,
      coverage: {
        notes_total: notesTotal,
        notes_linked: notesLinked,
        unlinked_count: unlinkedCount,
        synapse_links_total: synapseLinksTotal,
      },
      unlinked_notes: unlinkedNotes,
      limitation_solutions: limSolRes.ideas,
      paper_repo_gaps: paperRepoRes.ideas,
      notes_by_kind: notesByKind,
      sparse_topics: sparseTopics,
      paper_watch: paperWatch,
    };
  });

  const TOOL_RUNNERS = {
    vault_search: runVaultSearch,
    vault_related: runVaultRelated,
    vault_bridges: runVaultBridges,
    vault_ideas: runVaultIdeas,
    vault_gaps: runVaultGaps,
  };

  const handleMessage = async (msg) => {
    if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    if (hasId && !isValidRpcId(msg.id)) {
      return jsonRpcError(null, -32600, 'Invalid Request: invalid id');
    }
    if (!hasId) {
      return null;
    }

    const { id, method, params } = msg;

    if (method === 'initialize') {
      if (params !== undefined && !isPlainObject(params)) {
        return jsonRpcError(id, -32602, 'Invalid params');
      }
      const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
      const protocolVersion = requestedVersion && MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, { tools: SYNAPSE_MCP_TOOLS });
    }

    if (method === 'tools/call') {
      if (!isPlainObject(params)) {
        return jsonRpcError(id, -32602, 'Invalid params: expected object');
      }
      const toolName = params.name;
      if (typeof toolName !== 'string' || !TOOL_MAP.has(toolName)) {
        return jsonRpcError(id, -32602, `Invalid params: unknown tool "${String(toolName)}"`);
      }

      let validatedArgs;
      try {
        validatedArgs = validateToolArguments(TOOL_MAP.get(toolName), params.arguments);
      } catch (err) {
        if (typeof err?.rpcCode === 'number') {
          return jsonRpcError(id, err.rpcCode, err.message);
        }
        throw err;
      }

      try {
        const result = await TOOL_RUNNERS[toolName](validatedArgs);
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (err) {
        const errorCode = err?.code ?? 'internal_error';
        const errorMessage = err?.message ?? 'Tool execution failed';
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: errorCode, message: errorMessage }) }],
          isError: true,
        });
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  };

  const close = async () => {
    closed = true;
    const client = ownSharedEmbedder;
    ownSharedEmbedder = null;
    if (client) {
      await client.close();
    }
  };

  return { handleMessage, close };
}

/**
 * Serve the Synapse MCP server over newline-delimited UTF-8 JSON-RPC 2.0 stdio.
 */
export async function serveSynapseMcp({
  config = null,
  stateRoot = null,
  dbPath = null,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  embedder = null,
  now = () => new Date(),
} = {}) {
  const handler = createSynapseMcpHandler({ config, stateRoot, dbPath, embedder, now });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let stopped = false;
  let streamEnded = false;
  let finishing = false;
  let activeQueue = Promise.resolve();
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const writeLine = (payload) => {
    if (stdout.destroyed) return;
    try {
      stdout.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      stderr?.write?.(`synapse mcp stdout error: ${err?.message ?? err}\n`);
    }
  };

  const processLine = async (rawLine) => {
    if (stopped) return;
    const line = rawLine.replace(/\r$/u, '').trim();
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeLine(jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    try {
      const response = await handler.handleMessage(msg);
      if (response !== null && response !== undefined) {
        writeLine(response);
      }
    } catch (err) {
      stderr?.write?.(`synapse mcp internal error: ${err?.message ?? err}\n`);
      const hasObjId = isPlainObject(msg) && Object.hasOwn(msg, 'id') && msg.id !== undefined;
      if (hasObjId) {
        const safeId = isValidRpcId(msg.id) ? msg.id : null;
        writeLine(jsonRpcError(safeId, -32603, 'Internal error'));
      }
    }
  };

  const enqueueLine = (rawLine) => {
    activeQueue = activeQueue.then(() => processLine(rawLine));
  };

  const maybeFinish = () => {
    if (finishing || (!streamEnded && !stopped)) return;
    finishing = true;
    activeQueue.finally(async () => {
      try {
        await handler.close();
      } catch (err) {
        stderr?.write?.(`synapse mcp close error: ${err?.message ?? err}\n`);
      } finally {
        resolveDone();
      }
    });
  };

  const onData = (chunk) => {
    if (stopped) return;
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      enqueueLine(line);
    }
  };

  const onEnd = () => {
    if (streamEnded) return;
    streamEnded = true;
    buffer += decoder.end();
    if (buffer.trim()) {
      enqueueLine(buffer);
    }
    buffer = '';
    maybeFinish();
  };

  const onSignal = () => {
    if (stopped) return;
    stopped = true;
    stdin.pause?.();
    stdin.unref?.();
    maybeFinish();
  };

  const onStdinError = (err) => {
    stderr?.write?.(`synapse mcp stdin error: ${err?.message ?? err}\n`);
    onEnd();
  };

  stdin.on('data', onData);
  stdin.once('end', onEnd);
  stdin.once('close', onEnd);
  stdin.once('error', onStdinError);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  stdin.resume?.();

  try {
    await donePromise;
  } finally {
    stdin.removeListener?.('data', onData);
    stdin.removeListener?.('end', onEnd);
    stdin.removeListener?.('close', onEnd);
    stdin.removeListener?.('error', onStdinError);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
