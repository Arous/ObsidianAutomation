import path from 'node:path';

import { createEmbedClient, formatDocumentInput, formatQueryInput } from './embed-client.js';
import { indexVault, resolveSynapseRoots } from './indexer.js';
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
  SYNAPSE_SCHEMA_VERSION,
  bufferToInt8,
  buildL1Payload,
  cosineInt8,
  createEmbedClient,
  evaluateExternalPolicy,
  findRelatedNotes,
  formatDocumentInput,
  formatQueryInput,
  hasSensitiveText,
  indexVault,
  int8ToBuffer,
  isDenyPath,
  l2Normalize,
  meanNoteVector,
  normalizeTermCandidates,
  openSynapseDb,
  parseVaultNote,
  quantizeInt8,
  resolveNoteRow,
  resolveSynapseRoots,
  searchSynapse,
  sectionRole,
  synapseStatus,
};
