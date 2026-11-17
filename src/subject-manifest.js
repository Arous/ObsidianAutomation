import { createHash } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { processNote } from './processor.js';
import { loadTaxonomy } from './taxonomy.js';

const failure = (code) => Object.assign(new Error(code), { code });
const approvedDigests = new WeakMap();

export async function readApprovedManifest(filePath, expectedSha256) {
  if (!/^[a-f0-9]{64}$/u.test(expectedSha256 ?? '')) throw failure('manifest_hash_required');
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw failure('manifest_permissions');
  const bytes = await readFile(filePath);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) throw failure('manifest_stale');
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw failure('manifest_invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('manifest_invalid');
  approvedDigests.set(value, { digest: expectedSha256, content: JSON.stringify(value) });
  return value;
}

export async function applySubjectManifest({ config, stateRoot, manifest, manifestDigest, process = processNote, taxonomy: suppliedTaxonomy }) {
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  if (!manifest || manifest.approved !== true || manifest.taxonomy_revision !== taxonomy.taxonomy_revision || !Array.isArray(manifest.entries) || manifest.entries.length === 0) throw failure('manifest_invalid');
  const ids = new Set(), sources = new Set(), destinations = [];
  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  for (const entry of manifest.entries) {
    if (!entry || entry.decision !== 'apply' || entry.taxonomy_revision !== taxonomy.taxonomy_revision || typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(entry.id) || typeof entry.path !== 'string' || typeof entry.destination !== 'string' || !['approved_guarded_note', 'public_source_only'].includes(entry.authorization?.policy)) throw failure('manifest_invalid');
    const destination = entry.destination.normalize('NFC');
    if (ids.has(entry.id) || sources.has(entry.path) || destinations.some((other) => collator.compare(other, destination) === 0)) throw failure('manifest_collision');
    ids.add(entry.id); sources.add(entry.path); destinations.push(destination);
  }
  const digest = manifestDigest ?? createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  if (manifestDigest && (approvedDigests.get(manifest)?.digest !== manifestDigest || approvedDigests.get(manifest)?.content !== JSON.stringify(manifest))) throw failure('manifest_stale');
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw failure('manifest_hash_required');
  const directory = path.join(stateRoot, 'subject-manifest', digest);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = path.join(directory, 'run.lock');
  try { await mkdir(lock, { mode: 0o700 }); } catch (error) {
    if (error.code === 'EEXIST') throw failure('manifest_requires_reconciliation');
    throw error;
  }
  try {
    for (const name of await readdir(directory)) {
      if (name === 'run.lock') continue;
      if (!name.endsWith('.jsonl')) throw failure('manifest_requires_reconciliation');
      let records;
      try { records = (await readFile(path.join(directory, name), 'utf8')).trim().split('\n').map(JSON.parse); } catch { throw failure('manifest_requires_reconciliation'); }
      if (records.some((record) => record.event === 'result' && (record.status === 'classified' || record.transaction_id))
        || records.filter((record) => record.event === 'started').length !== records.filter((record) => record.event === 'result').length) throw failure('manifest_requires_reconciliation');
    }
    const run = path.join(directory, `${randomUUID()}.jsonl`);
    await writeFile(run, `${JSON.stringify({ event: 'run', manifest_sha256: digest })}\n`, { mode: 0o600, flag: 'wx' });
    const record = (value) => appendFile(run, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  const pending = structuredClone(manifest.entries);
  const baselineSnapshot = pending[0].link_snapshot_sha256;
  let expectedSnapshot = baselineSnapshot;
  const results = [];
  for (let index = 0; index < pending.length; index++) {
    const entry = pending[index];
    if (index > 0) {
      if (entry.link_snapshot_sha256 !== baselineSnapshot && entry.link_snapshot_sha256 !== expectedSnapshot) {
        return { status: 'blocked', results, remaining: pending.length - index, error: 'stale_link_snapshot' };
      }
      entry.link_snapshot_sha256 = expectedSnapshot;
    }
    await record({ event: 'started', id: entry.id });
    const result = await process({ config, stateRoot, relativePath: entry.path, manifestEntry: entry, taxonomy });
    await record({ event: 'result', id: entry.id, status: result.status, error: result.error ?? null, transaction_id: result.transaction_id ?? null, audit_transition: result.audit_transition ?? null });
    results.push({ id: entry.id, status: result.status, ...(result.error ? { error: result.error } : {}), ...(result.transaction_id ? { transaction_id: result.transaction_id } : {}) });
    if (result.status !== 'classified') return { status: 'blocked', results, remaining: pending.length - index };
    if (index === pending.length - 1) break;
    const transition = result.audit_transition;
    if (!transition || !/^[a-f0-9]{64}$/u.test(transition.next_snapshot_sha256 ?? '') || !Array.isArray(transition.changes) || transition.moved?.from !== entry.path || transition.moved?.to !== entry.destination || transition.moved?.before_sha256 !== entry.source_sha256 || !/^[a-f0-9]{64}$/u.test(transition.moved?.after_sha256 ?? '')) {
      return { status: 'blocked', results, remaining: pending.length - results.length, error: 'link_journal_missing' };
    }
    expectedSnapshot = transition.next_snapshot_sha256;
    const updates = [...transition.changes, { path: transition.moved.from, to: transition.moved.to, before_sha256: transition.moved.before_sha256, after_sha256: transition.moved.after_sha256 }];
    for (const change of updates) {
      if (typeof change.path !== 'string' || !/^[a-f0-9]{64}$/u.test(change.before_sha256 ?? '') || !/^[a-f0-9]{64}$/u.test(change.after_sha256 ?? '')) return { status: 'blocked', results, remaining: pending.length - results.length, error: 'link_journal_invalid' };
      for (const next of pending.slice(index + 1)) {
        if (next.path === change.path) {
          if (next.source_sha256 !== change.before_sha256 || next.authorization.sha256 !== change.before_sha256) return { status: 'blocked', results, remaining: pending.length - results.length, error: 'stale_source' };
          next.source_sha256 = change.after_sha256;
          next.authorization.sha256 = change.after_sha256;
          if (change.to) next.path = change.to;
        }
        for (const backlink of next.authorized_backlinks ?? []) {
          if (backlink.path !== change.path) continue;
          if (backlink.sha256 !== change.before_sha256) return { status: 'blocked', results, remaining: pending.length - results.length, error: 'stale_backlink' };
          backlink.sha256 = change.after_sha256;
          if (change.to) backlink.path = change.to;
        }
      }
    }
  }
  return { status: 'applied', results, remaining: 0 };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
