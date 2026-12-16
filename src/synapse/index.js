import path from 'node:path';

import { getDailyAppliedNoteCount, getSynapseActivity, recordSynapseRun } from './activity.js';
import { createEmbedClient, formatDocumentInput, formatQueryInput } from './embed-client.js';
import { indexVault, resolveSynapseRoots } from './indexer.js';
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
  DEFAULT_JEV_CONCURRENCY,
  DEFAULT_JEV_TIMEOUT_MS,
  JEV_FALLBACK_COST_PER_M_INPUT_USD,
  JEV_PROMPT_VERSION,
  JEV_RELATIONS,
  JEV_V2_PREDICATE,
  SYNAPSE_SCHEMA_VERSION,
  bufferToInt8,
  buildJevPairInput,
  buildL1Payload,
  computeJevCacheKey,
  computePairAuditHash,
  cosineInt8,
  createEmbedClient,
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
  meanNoteVector,
  normalizeTermCandidates,
  openSynapseDb,
  parseVaultNote,
  quantizeInt8,
  recordSynapseRun,
  resolveNoteRow,
  resolveSynapseRoots,
  searchSynapse,
  sectionRole,
  synapseStatus,
};
