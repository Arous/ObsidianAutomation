import path from 'node:path';

import { getDailyAppliedNoteCount, getSynapseActivity, recordSynapseRun } from './activity.js';
import { createEmbedClient, formatDocumentInput, formatQueryInput } from './embed-client.js';
import {
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_TIMEOUT_SEC,
  FUSION_NOTE_JSON_SCHEMA,
  synthesizeFusionCluster,
  synthesizeFusionOffline,
  synthesizeFusionWithAgy,
} from './fusion-synthesizer.js';
import {
  DEFAULT_DECAY_CONFIG,
  PROVENANCE_END,
  PROVENANCE_START,
  archiveFusion,
  auditFusions,
  computeFusionFreshness,
  countUnverifiedArxivRevisions,
  healProvenanceWikilink,
  refreshFusionNote,
  replaceProvenanceBlock,
  resolveHalfLifeDays,
  verifyFusion,
} from './fusion-decay.js';
import {
  DEFAULT_FUSION_CONFIG,
  FUSION_STATUSES,
  discoverFusionClusters,
  listFusions,
  renderFusionNoteMarkdown,
  runFusionDiscovery,
} from './fusion.js';
import { SYNAPSE_GUIDE_SCHEMA, buildSynapseGuide } from './guide.js';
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
  AXIS_STATUSES,
  DEFAULT_PAPER_AXES,
  HANDOFF_POLICIES,
  PAPER_AXES_SCHEMA,
  addPaperAxis,
  listPaperAxes,
  loadPaperAxes,
  mutePaperAxis,
  paperAxesFilePath,
  setPaperAxisStatus,
  validateAxisId,
  validatePaperAxisRecord,
} from './paper-axes.js';
import {
  DEFAULT_ARXIV_API_URL,
  DEFAULT_ARXIV_TIMEOUT_MS,
  LAB_HANDOFF_SCHEMA,
  PAPER_AXES,
  PAPER_STATUSES,
  buildArxivQueryUrl,
  exportPapersForLab,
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
  AXIS_STATUSES,
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_AGY_TIMEOUT_SEC,
  DEFAULT_ARXIV_API_URL,
  DEFAULT_ARXIV_TIMEOUT_MS,
  DEFAULT_DECAY_CONFIG,
  DEFAULT_FUSION_CONFIG,
  DEFAULT_JEV_CONCURRENCY,
  DEFAULT_JEV_TIMEOUT_MS,
  DEFAULT_PAPER_AXES,
  FUSION_NOTE_JSON_SCHEMA,
  FUSION_STATUSES,
  HANDOFF_POLICIES,
  IDEA_SIGNALS,
  JEV_FALLBACK_COST_PER_M_INPUT_USD,
  JEV_PROMPT_VERSION,
  JEV_RELATIONS,
  JEV_V2_PREDICATE,
  LAB_HANDOFF_SCHEMA,
  MCP_PROTOCOL_VERSIONS,
  PAPER_AXES,
  PAPER_AXES_SCHEMA,
  PAPER_STATUSES,
  PROVENANCE_END,
  PROVENANCE_START,
  SYNAPSE_GUIDE_SCHEMA,
  SYNAPSE_MCP_TOOLS,
  SYNAPSE_SCHEMA_VERSION,
  addPaperAxis,
  archiveFusion,
  auditFusions,
  bufferToInt8,
  buildArxivQueryUrl,
  buildJevPairInput,
  buildL1Payload,
  buildSynapseGuide,
  computeFusionFreshness,
  computeJevCacheKey,
  countUnverifiedArxivRevisions,
  computePairAuditHash,
  cosineInt8,
  createEmbedClient,
  createSynapseMcpHandler,
  discoverFusionClusters,
  discoverIdeas,
  discoverIdeasReadOnly,
  evaluateExternalPolicy,
  exportPapersForLab,
  findRelatedNotes,
  formatDocumentInput,
  formatQueryInput,
  formatWikilinkTarget,
  getDailyAppliedNoteCount,
  getSynapseActivity,
  hasSensitiveText,
  healProvenanceWikilink,
  indexVault,
  int8ToBuffer,
  isDenyPath,
  isSkipLinkNote,
  judgePairWithJev,
  judgePairsBatch,
  l2Normalize,
  linkVault,
  listFusions,
  listPaperAxes,
  listPapers,
  listSynapseIdeas,
  loadPaperAxes,
  meanNoteVector,
  mutePaperAxis,
  normalizePaperId,
  normalizeTermCandidates,
  openSynapseDb,
  paperAxesFilePath,
  parseArxivAtom,
  parseVaultNote,
  quantizeInt8,
  recordSynapseRun,
  refreshFusionNote,
  renderFusionNoteMarkdown,
  replaceProvenanceBlock,
  resolveHalfLifeDays,
  resolveNoteRow,
  resolveSynapseRoots,
  runFusionDiscovery,
  searchSynapse,
  sectionRole,
  serveSynapseMcp,
  setPaperAxisStatus,
  synapseStatus,
  synthesizeFusionCluster,
  synthesizeFusionOffline,
  synthesizeFusionWithAgy,
  triagePaper,
  validateAxisId,
  validatePaperAxisRecord,
  verifyFusion,
  watchPapers,
};
