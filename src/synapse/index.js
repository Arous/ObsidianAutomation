import path from 'node:path';

import { getDailyAppliedNoteCount, getSynapseActivity, recordSynapseRun } from './activity.js';
import { createEmbedClient, formatDocumentInput, formatQueryInput } from './embed-client.js';
import { IDEA_SIGNALS, discoverIdeas, discoverIdeasReadOnly, listSynapseIdeas } from './ideas.js';
import { indexVault, resolveSynapseRoots } from './indexer.js';
import {
  MCP_PROTOCOL_VERSIONS,
  SYNAPSE_MCP_TOOLS,
  createSynapseMcpHandler,
  serveSynapseMcp,
} from './mcp.js';
import {
  DEFAULT_JEV_CONCURRENCY,
  DEFAULT_JEV_TIMEOUT_MS,
  JEV_FALLBACK_COST_PER_M_INPUT_USD,
  JEV_PROMPT_VERSION,
  JEV_RELATIONS,
  JEV_V2_PREDICATE,
  buildJevPairInput,
  computeJevCacheKey,
  computePairAuditHash,
  judgePairWithJev,
  judgePairsBatch,
} from './jev.js';
import { formatWikilinkTarget, isSkipLinkNote, linkVault } from './linker.js';
import {
  DEFAULT_ARXIV_API_URL,
  DEFAULT_ARXIV_TIMEOUT_MS,
  PAPER_AXES,
  PAPER_STATUSES,
  buildArxivQueryUrl,
  listPapers,
  normalizePaperId,
  parseArxivAtom,
  triagePaper,
  watchPapers,
} from './papers.js';
import { normalizeTermCandidates, parseVaultNote, sectionRole } from './parser.js';
import { buildL1Payload, evaluateExternalPolicy, hasSensitiveText, isDenyPath } from './policy.js';
import { findRelatedNotes, resolveNoteRow, searchSynapse, synapseStatus } from './query.js';
import { openSynapseDb, SYNAPSE_SCHEMA_VERSION } from './schema.js';
import { bufferToInt8, cosineInt8, int8ToBuffer, l2Normalize, meanNoteVector, quantizeInt8 } from './vectors.js';

export function synapseDbPath(config, stateRoot) {
  return config?.synapse?.db_path ?? path.join(stateRoot, 'synapse.db');
}

export function synapseModelPath(config, stateRoot) {
  return config?.synapse?.embedder?.model_path
    ?? path.join(stateRoot, 'models', 'embeddinggemma-300M-Q8_0.gguf');
}

export function synapseRuntimeDir(config, stateRoot) {
  return config?.synapse?.embedder?.runtime_dir
    ?? path.join(stateRoot, 'synapse-runtime');
}

export {
  DEFAULT_ARXIV_API_URL,
  DEFAULT_ARXIV_TIMEOUT_MS,
  DEFAULT_JEV_CONCURRENCY,
  DEFAULT_JEV_TIMEOUT_MS,
  IDEA_SIGNALS,
  JEV_FALLBACK_COST_PER_M_INPUT_USD,
  JEV_PROMPT_VERSION,
  JEV_RELATIONS,
  JEV_V2_PREDICATE,
  MCP_PROTOCOL_VERSIONS,
  PAPER_AXES,
  PAPER_STATUSES,
  SYNAPSE_MCP_TOOLS,
  SYNAPSE_SCHEMA_VERSION,
  bufferToInt8,
  buildArxivQueryUrl,
  buildJevPairInput,
  buildL1Payload,
  computeJevCacheKey,
  computePairAuditHash,
  cosineInt8,
  createEmbedClient,
  createSynapseMcpHandler,
  discoverIdeas,
  discoverIdeasReadOnly,
  evaluateExternalPolicy,
  findRelatedNotes,
  formatDocumentInput,
  formatQueryInput,
  formatWikilinkTarget,
  getDailyAppliedNoteCount,
  getSynapseActivity,
  hasSensitiveText,
  indexVault,
  int8ToBuffer,
  isDenyPath,
  isSkipLinkNote,
  judgePairWithJev,
  judgePairsBatch,
  l2Normalize,
  linkVault,
  listPapers,
  listSynapseIdeas,
  meanNoteVector,
  normalizePaperId,
  normalizeTermCandidates,
  openSynapseDb,
  parseArxivAtom,
  parseVaultNote,
  quantizeInt8,
  recordSynapseRun,
  resolveNoteRow,
  resolveSynapseRoots,
  searchSynapse,
  sectionRole,
  serveSynapseMcp,
  synapseStatus,
  triagePaper,
  watchPapers,
};
