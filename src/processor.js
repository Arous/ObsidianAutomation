import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, stat, lstat, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

import { normalizeClassification } from './classifier.js';
import { parseNote, updateFrontmatter, validateNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { completeJson } from './provider.js';
import { fetchVerifiedPublicInput, publicClassificationMessages, readPublicInput } from './public-input.js';
import { loadTaxonomy, taxonomyPrompt } from './taxonomy.js';
import { captureLinkSnapshot, createLinkInspector, linkSnapshotHash } from './link-audit.js';
import { applyTransaction, moveWithObsidian } from './vault.js';
import { verifyVaultBinding } from './doctor.js';
import { withVaultLock } from './vault-lock.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const inside = (value, root) => typeof root === 'string' && (value === root || value.startsWith(`${root}/`));
const digestPattern = /^[a-f0-9]{64}$/u;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function allowedSource(config, relativePath, record, allowedPolicies) {
  if (typeof relativePath !== 'string' || !relativePath.endsWith('.md')) return false;
  if (!record || !allowedPolicies.includes(record.policy) || !digestPattern.test(record.sha256 ?? '')) return false;
  if (record.locked !== false || record.local_only !== false || record.scope !== 'managed') return false;
  if (![config.paths.inbox, config.paths.notes].some((root) => inside(relativePath, root))) return false;
  if (typeof config.paths.review !== 'string') return false;
  if (inside(relativePath.normalize('NFC').toLowerCase(), config.paths.review.normalize('NFC').toLowerCase())) return false;
  return !(config.local_only_folders ?? []).some((root) => inside(relativePath.normalize('NFC').toLowerCase(), root.normalize('NFC').toLowerCase()));
}

function allowedDestination(config, relativePath) {
  const fold = (value) => typeof value === 'string' ? value.normalize('NFC').toLowerCase() : null;
  const candidate = fold(relativePath);
  const notes = fold(config.paths.notes);
  if (!candidate || !notes || !inside(candidate, notes)) return false;
  const protectedRoots = [config.paths.review, ...(config.local_only_folders ?? [])].map(fold);
  return !protectedRoots.some((root) => root && inside(candidate, root));
}

function checkNote(note, record) {
  if ((Object.hasOwn(note.data, 'classification_locked') && note.data.classification_locked !== false) || (Object.hasOwn(note.data, 'local_only') && note.data.local_only !== false)) throw failure('protected_note');
  if (record.source !== undefined && note.data.source !== record.source) throw failure('stale_source');
}


function classificationPatch(data, classification) {
  return {
    primary_topic: classification.primary_topic,
    secondary_topics: classification.secondary_topics,
    summary: Object.hasOwn(data, 'summary') ? data.summary : classification.summary,
    resource_form: classification.resource_form,
    taxonomy_version: classification.taxonomy_version,
  };
}

function proposedDestination(config, relativePath, classification) {
  return `${config.paths.notes}/${classification.primary_topic}/${path.posix.basename(relativePath)}`;
}

async function ensureSubjectDirectoryLocked({ config, stateRoot, topic }) {
  if (!allowedDestination(config, `${config.paths.notes}/${topic}`)) throw failure('protected_destination');
  const base = await resolveSafeVaultPath(config.vault_path, config.paths.notes);
  let part = config.vault_path;
  for (const segment of config.paths.notes.split('/')) {
    part = path.join(part, segment);
    const info = await lstat(part);
    if (info.isSymbolicLink() || !info.isDirectory()) throw failure('unsafe_path');
  }
  const target = await resolveSafeVaultPath(config.vault_path, `${config.paths.notes}/${topic}`);
  const journals = path.join(stateRoot, 'subject-directories');
  let prior = [];
  try { prior = await readdir(journals); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of prior) {
    if (!name.endsWith('.json')) throw failure('directory_journal_requires_reconciliation');
    let journal;
    try { journal = JSON.parse(await readFile(path.join(journals, name), 'utf8')); } catch { throw failure('directory_journal_requires_reconciliation'); }
    if (journal.topic === topic && journal.status !== 'created') throw failure('directory_journal_requires_reconciliation');
  }
  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  const entries = await readdir(base);
  const match = entries.find((name) => collator.compare(name.normalize('NFC'), topic.normalize('NFC')) === 0);
  if (match) {
    if (match.normalize('NFC') !== topic.normalize('NFC')) throw failure('destination_directory_collision');
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) throw failure('unsafe_path');
    return;
  }
  // The pending record precedes the filesystem mutation; interrupted creation is held.
  await mkdir(journals, { recursive: true, mode: 0o700 });
  const file = path.join(journals, `${randomUUID()}.json`);
  const journal = { status: 'pending', topic, created: false };
  await writeFile(file, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
  await mkdir(target);
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) throw failure('unsafe_path');
  const temp = `${file}.tmp`;
  await writeFile(temp, JSON.stringify({ ...journal, status: 'created', created: true }), { flag: 'wx', mode: 0o600 });
  await rename(temp, file);
}

export async function validateSubjectDirectoryScopes({ config, taxonomy: suppliedTaxonomy }) {
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  for (const topic of taxonomy.subjectNames) {
    if (!allowedDestination(config, `${config.paths.notes}/${topic}`)) throw failure('protected_destination');
  }
}

export async function prepareSubjectDirectories({ config, stateRoot, taxonomy: suppliedTaxonomy }) {
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  await validateSubjectDirectoryScopes({ config, taxonomy });
  return withVaultLock(config.vault_path, { purpose: 'subject-directories' }, async () => {
    for (const topic of taxonomy.subjectNames) await ensureSubjectDirectoryLocked({ config, stateRoot, topic });
  });
}

async function checkDestination(config, from, to) {
  const target = await resolveSafeVaultPath(config.vault_path, to);
  if (from === to) return;
  const directory = path.dirname(target);
  let entries;
  try { entries = await readdir(directory); } catch (error) {
    if (error.code === 'ENOENT') throw failure('destination_directory_missing');
    throw error;
  }
  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  if (entries.some((name) => collator.compare(name.normalize('NFC'), path.basename(target).normalize('NFC')) === 0)) throw failure('destination_exists');
}

function approvedClassification(entry, taxonomy) {
  if (!entry || entry.decision !== 'apply' || entry.taxonomy_revision !== taxonomy.taxonomy_revision) throw failure('manifest_not_approved');
  return normalizeClassification({ ...entry.classification, taxonomy_version: entry.taxonomy_revision }, { taxonomy });
}

async function applyClassification({ config, stateRoot, relativePath, text, record, classification, taxonomy, entry, moveFile, inspectLinks, automatic = false }) {
  const destination = proposedDestination(config, relativePath, classification);
  if (entry.destination !== destination) throw failure('manifest_destination_mismatch');
  if (!digestPattern.test(entry.link_snapshot_sha256 ?? '')) throw failure('link_audit_required');
  const audit = inspectLinks ?? createLinkInspector({ config, stateRoot });
  let auditTransition;
  const patched = updateFrontmatter(text, classificationPatch(parseNote(text).data, classification));
  const validate = async () => {
    if (!inspectLinks) await verifyVaultBinding(config);
    if (!allowedDestination(config, destination)) throw failure('protected_destination');
    if (!allowedSource(config, relativePath, record, automatic ? ['public_auto'] : ['approved_guarded_note', 'public_source_only'])) throw failure('input_not_authorized');
    if (entry.taxonomy_revision !== taxonomy.taxonomy_revision || entry.source_sha256 !== record.sha256) throw failure('stale_manifest');
    if (entry.destination !== destination || JSON.stringify(approvedClassification(entry, taxonomy)) !== JSON.stringify(classification)) throw failure('stale_manifest');
    const current = await readFile(await resolveSafeVaultPath(config.vault_path, relativePath), 'utf8');
    if (sha256(current) !== record.sha256 || current !== text) throw failure('stale_transaction');
    checkNote(validateNote(current, { maxBytes: config.max_note_bytes }), record);
    try { await checkDestination(config, relativePath, destination); } catch (error) {
      if (error.code !== 'destination_directory_missing') throw error;
    }
    const impact = await audit({ phase: 'preflight', from: relativePath, to: destination, entry });
    if (!impact || impact.complete !== true || impact.blocked === true || impact.snapshot_sha256 !== entry.link_snapshot_sha256 || impact.unauthorized_writes !== 0) throw failure('link_audit_blocked');
    await ensureSubjectDirectoryLocked({ config, stateRoot, topic: classification.primary_topic });
    await checkDestination(config, relativePath, destination);
  };
  const mover = async (from, to) => {
    const before = await audit({ phase: 'beforemove', from, to, entry });
    if (!before || before.complete !== true) throw failure('link_audit_blocked');
    if (moveFile) await moveFile(from, to);
    else {
      await verifyVaultBinding(config);
      await moveWithObsidian({ vaultName: config.vault_name, from, to });
    }
  };
  const postApply = async () => {
    const result = await audit({ phase: 'postmove', from: relativePath, to: destination, entry, expectedSource: patched });
    if (!result || result.complete !== true || result.identity_mismatches !== 0 || result.unapproved_changes !== 0 || result.unauthorized_writes !== 0) throw failure('link_identity_mismatch');
    if (!moveFile && destination !== relativePath && !digestPattern.test(result.source_sha256 ?? '')) throw failure('link_identity_mismatch');
    if (result.next_snapshot_sha256) {
      auditTransition = {
        next_snapshot_sha256: result.next_snapshot_sha256,
        changes: result.changes,
        moved: { from: relativePath, to: destination, before_sha256: record.sha256, after_sha256: sha256(await readFile(await resolveSafeVaultPath(config.vault_path, destination))) },
      };
    }
    return result.source_sha256;
  };
  const transactionId = await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot,
    writes: new Map([[relativePath, patched]]),
    expected: new Map([[relativePath, text]]),
    move: destination === relativePath ? undefined : { from: relativePath, to: destination },
    moveFile: mover,
    validate,
    postApply,
    rollbackOnFailure: false,
    retainEvidence: !automatic,
    deferMoveVerification: !moveFile && destination !== relativePath,
    subjectMove: destination !== relativePath,
  });
  return { status: 'classified', path: destination, transaction_id: transactionId, ...(auditTransition ? { audit_transition: auditTransition } : {}) };
}

export async function processNote({ config, stateRoot, relativePath, complete = completeJson, moveFile, readText = (filePath) => readFile(filePath, 'utf8'), dryRun = false, taxonomy: suppliedTaxonomy, manifestEntry, inspectLinks, snapshotLinks = captureLinkSnapshot }) {
  const candidate = manifestEntry ? null : await readPublicInput({ config, stateRoot, relativePath });
  const record = manifestEntry?.authorization ?? (candidate && { ...candidate, policy: 'public_auto', scope: 'managed', locked: false, local_only: false });
  const allowedPolicies = manifestEntry ? ['approved_guarded_note', 'public_source_only'] : ['public_auto'];
  if (!allowedSource(config, relativePath, record, allowedPolicies)) return { status: 'blocked', path: relativePath, error: 'input_not_authorized' };
  let text;
  try {
    const source = await resolveSafeVaultPath(config.vault_path, relativePath);
    if (!manifestEntry) {
      const current = await stat(source);
      if (!current.isFile() || current.size !== candidate.size || current.mtimeMs !== candidate.mtime_ms) throw failure('stale_source');
    }
    text = await readText(source);
    if (sha256(text) !== record.sha256) throw failure('stale_source');
    const note = validateNote(text, { maxBytes: config.max_note_bytes });
    checkNote(note, record);
    const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
    let classification;
    if (manifestEntry) {
      classification = approvedClassification(manifestEntry, taxonomy);
      if (manifestEntry.source_sha256 !== record.sha256) throw failure('stale_manifest');
    } else {
      if (Object.hasOwn(note.data, 'classification_input_policy') && !['public', 'public_source_only'].includes(note.data.classification_input_policy)) throw failure('input_not_authorized');
      if (note.data.classification_status === 'classified' || ['primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version'].some((key) => Object.hasOwn(note.data, key))) throw failure('manual_or_existing_classification');
      const publicEvidence = await fetchVerifiedPublicInput(candidate.source, {
        token: config.github?.token,
        relaxed: note.data.source_access === 'relaxed',
      });
      const completion = await complete({ providers: config.providers, inputPolicy: 'verified_public_source', messages: publicClassificationMessages(publicEvidence, taxonomyPrompt(taxonomy)), timeoutMs: 600_000, validate: (value) => normalizeClassification(value, { taxonomy }) });
      classification = normalizeClassification(completion.value, { taxonomy });
      const latest = await readText(await resolveSafeVaultPath(config.vault_path, relativePath));
      if (sha256(latest) !== record.sha256 || latest !== text) throw failure('stale_transaction');
    }
    const destination = proposedDestination(config, relativePath, classification);
    if (dryRun) return { status: 'dry-run', action: manifestEntry ? 'apply' : 'classify', path: relativePath, proposed_path: destination, classification };
    if (manifestEntry) return await applyClassification({ config, stateRoot, relativePath, text, record, classification, taxonomy, entry: manifestEntry, moveFile, inspectLinks });
    if (!inspectLinks) await verifyVaultBinding(config);
    const snapshot = await snapshotLinks({ vaultName: config.vault_name });
    const entry = {
      id: `auto-${randomUUID()}`, decision: 'apply', taxonomy_revision: taxonomy.taxonomy_revision,
      source_sha256: record.sha256, destination, classification,
      link_snapshot_sha256: linkSnapshotHash(snapshot), authorized_backlinks: [],
    };
    return await applyClassification({ config, stateRoot, relativePath, text, record, classification, taxonomy, entry, moveFile, inspectLinks, automatic: true });
  } catch (error) {
    return { status: 'blocked', path: relativePath, error: typeof error?.code === 'string' ? error.code : 'classification_failed', ...(error?.transaction_id ? { transaction_id: error.transaction_id } : {}) };
  }
}
