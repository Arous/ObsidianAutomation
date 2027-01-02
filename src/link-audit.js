import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { isAlias, visit } from 'yaml';
import { parseNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';

const execute = promisify(execFile);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code) => Object.assign(new Error(code), { code });

// Runs in Obsidian; the result stays in the local process and private journal.
const CAPTURE = `(()=>{const m=app.metadataCache;const files=app.vault.getMarkdownFiles();const paths=new Set(files.map(f=>f.path));if(Object.keys(m.resolvedLinks).some(p=>!paths.has(p))||Object.keys(m.unresolvedLinks).some(p=>!paths.has(p)))throw Error('unsupported_link_source');const rows=[];for(const f of files){const c=m.getFileCache(f);if(!c)throw Error('cache_unavailable');const refs=[];for(const kind of ['links','embeds','frontmatterLinks']){const a=c[kind]||[];for(let i=0;i<a.length;i++){const r=a[i];if(typeof r.link!=='string'||typeof r.original!=='string')throw Error('reference_unavailable');const p=r.link.split('#')[0];const t=p?m.getFirstLinkpathDest(p,f.path):f;refs.push({kind,index:i,key:r.key??null,link:r.link,original:r.original,target:t?.path??null})}}rows.push({source:f.path,refs,resolved:m.resolvedLinks[f.path]||{}})}rows.sort((a,b)=>a.source.localeCompare(b.source));return JSON.stringify(rows)})()`;

export function createCacheFence({ vaultName, run = execute }) {
  const key = `__obsidian_automation_${randomUUID().replaceAll('-', '')}`;
  const quoted = JSON.stringify(key);
  const evaluate = async (code) => {
    const { stdout } = await run('obsidian', [`vault=${vaultName}`, 'eval', `code=${code}`], { timeout: 30000, killSignal: 'SIGKILL' });
    return stdout.trim().replace(/^=>\s*/u, '');
  };
  return {
    async install() {
      const result = await evaluate(`(()=>{const m=app.metadataCache;const s={paths:[],done:false};s.a=m.on('resolve',f=>s.paths.push(f.path));s.b=m.on('resolved',()=>s.done=true);globalThis[${quoted}]=s;setTimeout(()=>{if(globalThis[${quoted}]===s){m.offref(s.a);m.offref(s.b);delete globalThis[${quoted}]}},120000);return 'installed'})()`);
      if (result !== 'installed') throw fail('link_cache_fence_unavailable');
    },
    async arm() {
      const result = await evaluate(`(()=>{const s=globalThis[${quoted}];if(!s)return 'missing';s.paths=[];s.done=false;return 'armed'})()`);
      if (result !== 'armed') throw fail('link_cache_fence_unavailable');
    },
    async ready(required) {
      const result = await evaluate(`(()=>{const s=globalThis[${quoted}];if(!s)return false;return s.done&&${JSON.stringify(required)}.every(p=>s.paths.includes(p))})()`);
      return result === 'true';
    },
    async close() {
      await evaluate(`(()=>{const s=globalThis[${quoted}];if(s){app.metadataCache.offref(s.a);app.metadataCache.offref(s.b);delete globalThis[${quoted}]}return 'closed'})()`);
    },
  };
}

export async function captureLinkSnapshot({ vaultName, run = execute }) {
  const { stdout } = await run('obsidian', [`vault=${vaultName}`, 'eval', `code=${CAPTURE}`], { timeout: 30000, maxBuffer: 64 * 1024 * 1024, killSignal: 'SIGKILL' });
  let rows;
  try {
    rows = JSON.parse(stdout.trim().replace(/^=>\s*/u, ''));
    if (typeof rows === 'string') rows = JSON.parse(rows);
  } catch { throw fail('link_cache_unavailable'); }
  if (!Array.isArray(rows) || rows.length === 0) throw fail('link_cache_unavailable');
  const sources = new Set();
  for (const row of rows) {
    if (typeof row.source !== 'string' || sources.has(row.source) || !Array.isArray(row.refs) || !row.resolved || typeof row.resolved !== 'object') throw fail('link_cache_ambiguous');
    sources.add(row.source);
    const frontmatterKeys = new Set();
    const counts = new Map();
    for (const ref of row.refs) {
      if (!['links', 'embeds', 'frontmatterLinks'].includes(ref.kind) || !Number.isInteger(ref.index) || ref.index < 0 || typeof ref.link !== 'string' || typeof ref.original !== 'string' || (ref.target !== null && typeof ref.target !== 'string')) throw fail('link_cache_ambiguous');
      if (ref.kind === 'frontmatterLinks') {
        if (typeof ref.key !== 'string' || frontmatterKeys.has(ref.key)) throw fail('link_cache_ambiguous');
        frontmatterKeys.add(ref.key);
      }
      if (ref.target !== null) counts.set(ref.target, (counts.get(ref.target) ?? 0) + 1);
    }
    const actual = Object.entries(row.resolved).sort(([a], [b]) => a.localeCompare(b));
    const expected = [...counts].sort(([a], [b]) => a.localeCompare(b));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw fail('link_cache_incomplete');
  }
  rows.sort((a, b) => a.source.localeCompare(b.source));
  return rows;
}

export async function captureCanvasPaths({ vaultName, run = execute }) {
  const code = `JSON.stringify(app.vault.getFiles().filter(f=>f.extension==='canvas').map(f=>f.path).sort())`;
  const { stdout } = await run('obsidian', [`vault=${vaultName}`, 'eval', `code=${code}`], { timeout: 30000, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' });
  let value;
  try {
    value = JSON.parse(stdout.trim().replace(/^=>\s*/u, ''));
    if (typeof value === 'string') value = JSON.parse(value);
  } catch { throw fail('canvas_inventory_unavailable'); }
  if (!Array.isArray(value) || value.some((p) => typeof p !== 'string' || !p.endsWith('.canvas')) || new Set(value).size !== value.length) throw fail('canvas_inventory_unavailable');
  return value.sort();
}

function canvasMayReference(value, needles) {
  if (typeof value === 'string') {
    let decoded = value;
    if (value.includes('%')) {
      try { decoded = decodeURIComponent(value); } catch { return true; }
    }
    const normalized = decoded.normalize('NFC').toUpperCase();
    if (needles.some((needle) => normalized.includes(needle))) return true;
    return /\[\[|\]\(|obsidian:\/\/|<a\b/iu.test(decoded);
  }
  if (Array.isArray(value)) return value.some((item) => canvasMayReference(item, needles));
  return value !== null && typeof value === 'object' && Object.values(value).some((item) => canvasMayReference(item, needles));
}

async function vaultLinkInventory(vaultRoot) {
  const notes = [], canvases = [];
  async function visit(relative) {
    const entries = await readdir(path.join(vaultRoot, relative), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw fail('unsafe_link_inventory');
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) notes.push(child);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.canvas')) canvases.push(child);
    }
  }
  await visit('');
  notes.sort(); canvases.sort();
  return { notes, canvases };
}

export function linkSnapshotHash(snapshot) {
  return digest(JSON.stringify(snapshot));
}

const FORBIDDEN_FM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX_SEGMENT = /^(0|[1-9][0-9]*)$/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasYamlCommentsOrAliases(doc) {
  if (!doc) return true;
  if (doc.comment || doc.commentBefore) return true;
  if (doc.contents?.comment || doc.contents?.commentBefore) return true;
  let found = false;
  visit(doc, (_key, node) => {
    if (isAlias(node) || node?.comment || node?.commentBefore) {
      found = true;
      return visit.BREAK;
    }
  });
  return found;
}

function replaceFrontmatterRef(data, key, oldOriginal, newOriginal) {
  if (typeof key !== 'string' || key.length === 0) return false;
  const segments = key.split('.');
  let cursor = data;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || FORBIDDEN_FM_KEYS.has(seg)) return false;
    const isLeaf = i === segments.length - 1;
    if (Array.isArray(cursor)) {
      if (!ARRAY_INDEX_SEGMENT.test(seg)) return false;
      const idx = Number(seg);
      if (!Number.isSafeInteger(idx) || idx >= cursor.length) return false;
      if (isLeaf) {
        if (typeof cursor[idx] !== 'string' || !cursor[idx].includes(oldOriginal)) return false;
        cursor[idx] = cursor[idx].replace(oldOriginal, () => newOriginal);
        return true;
      }
      cursor = cursor[idx];
    } else if (isPlainObject(cursor)) {
      if (!Object.hasOwn(cursor, seg)) return false;
      if (isLeaf) {
        if (typeof cursor[seg] !== 'string' || !cursor[seg].includes(oldOriginal)) return false;
        cursor[seg] = cursor[seg].replace(oldOriginal, () => newOriginal);
        return true;
      }
      cursor = cursor[seg];
    } else {
      return false;
    }
  }
  return false;
}

function verifyAuditedNoteBytes(beforeText, actualBuffer, oldRefs, newRefs) {
  if (oldRefs.length !== newRefs.length) return false;
  const changedRefs = [];
  const fmChanges = [];
  const bodyChanges = [];
  for (let i = 0; i < oldRefs.length; i++) {
    const oldRef = oldRefs[i], newRef = newRefs[i];
    if (oldRef.kind !== newRef.kind || oldRef.key !== newRef.key) return false;
    if (oldRef.original === newRef.original) continue;
    const pair = { oldRef, newRef };
    changedRefs.push(pair);
    if (oldRef.kind === 'frontmatterLinks') fmChanges.push(pair);
    else bodyChanges.push(pair);
  }
  let expected = beforeText;
  let rawMatched = true;
  for (const { oldRef, newRef } of changedRefs) {
    if (!expected.includes(oldRef.original)) { rawMatched = false; break; }
    expected = expected.replace(oldRef.original, () => newRef.original);
  }
  if (rawMatched && Buffer.from(expected, 'utf8').equals(actualBuffer)) return true;
  if (fmChanges.length === 0) return false;

  const actualText = actualBuffer.toString('utf8');
  if (!Buffer.from(actualText, 'utf8').equals(actualBuffer)) return false;
  let beforeNote, actualNote;
  try {
    beforeNote = parseNote(beforeText);
    actualNote = parseNote(actualText);
  } catch {
    return false;
  }
  if (beforeNote.bom !== actualNote.bom) return false;
  if (hasYamlCommentsOrAliases(beforeNote.document) || hasYamlCommentsOrAliases(actualNote.document)) return false;
  let expectedBody = beforeNote.body;
  for (const { oldRef, newRef } of bodyChanges) {
    if (!expectedBody.includes(oldRef.original)) return false;
    expectedBody = expectedBody.replace(oldRef.original, () => newRef.original);
  }
  if (!Buffer.from(expectedBody, 'utf8').equals(Buffer.from(actualNote.body, 'utf8'))) return false;

  let expectedData;
  try {
    expectedData = structuredClone(beforeNote.data);
  } catch {
    return false;
  }
  for (const { oldRef, newRef } of fmChanges) {
    if (!replaceFrontmatterRef(expectedData, oldRef.key, oldRef.original, newRef.original)) return false;
  }
  return isDeepStrictEqual(expectedData, actualNote.data);
}

export function compareLinkSnapshots(before, after, from, to) {
  const mapped = (value) => value === from ? to : value;
  const afterByPath = new Map(after.map((row) => [row.source, row]));
  if (afterByPath.size !== after.length || before.length !== after.length) return false;
  for (const oldRow of before) {
    const newRow = afterByPath.get(mapped(oldRow.source));
    if (!newRow || oldRow.refs.length !== newRow.refs.length) return false;
    for (let i = 0; i < oldRow.refs.length; i++) {
      const a = oldRow.refs[i], b = newRow.refs[i];
      if (a.kind !== b.kind || a.index !== b.index || a.key !== b.key || mapped(a.target) !== b.target) return false;
      if (a.link === b.link && a.original === b.original) continue;
      if (a.target !== from || a.link === b.link || !a.original.includes(a.link) || a.original.replace(a.link, () => b.link) !== b.original) return false;
      const oldFragment = a.link.includes('#') ? a.link.slice(a.link.indexOf('#')) : '';
      const newFragment = b.link.includes('#') ? b.link.slice(b.link.indexOf('#')) : '';
      if (oldFragment !== newFragment) return false;
    }
  }
  return true;
}

export function createLinkInspector({ config, stateRoot, capture = captureLinkSnapshot, canvas = captureCanvasPaths, fence = createCacheFence({ vaultName: config.vault_name }), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  let baseline;
  let journalPath;
  let journal;
  let fileHashes;
  let canvasPaths;
  let sourceText;
  let canvasHashes;
  const checkInventory = async (snapshot) => {
    const inventory = await vaultLinkInventory(config.vault_path);
    // macOS hands back decomposed Hangul from readdir while Obsidian reports composed names,
    // so the same file would otherwise look missing on both sides forever.
    const composed = (paths) => paths.map((value) => value.normalize('NFC')).sort();
    const indexed = snapshot.map((row) => row.source);
    if (JSON.stringify(composed(inventory.notes)) !== JSON.stringify(composed(indexed))
      || JSON.stringify(composed(inventory.canvases)) !== JSON.stringify(composed([...canvasPaths]))) throw fail('link_inventory_incomplete');
  };
  const checkCanvasState = async () => {
    const current = await canvas({ vaultName: config.vault_name });
    if (JSON.stringify(current) !== JSON.stringify(canvasPaths)) throw fail('canvas_inventory_changed');
    for (const [canvasPath, hash] of Object.entries(canvasHashes)) {
      if (digest(await readFile(await resolveSafeVaultPath(config.vault_path, canvasPath))) !== hash) throw fail('canvas_changed');
    }
  };
  const writeJournal = async () => {
    await writeFile(`${journalPath}.${journal.status}`, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
  };
  return async ({ phase, from, to, entry, expectedSource }) => {
    if (phase === 'preflight') {
      const snapshot = await capture({ vaultName: config.vault_name });
      const repeat = await capture({ vaultName: config.vault_name });
      if (JSON.stringify(snapshot) !== JSON.stringify(repeat)) throw fail('link_cache_unstable');
      if (!snapshot.some((row) => row.source === from)) throw fail('link_cache_incomplete');
      const snapshotHash = linkSnapshotHash(snapshot);
      const approved = new Map((entry.authorized_backlinks ?? []).map((item) => [item.path, item]));
      const affected = from === to ? [] : snapshot.filter((row) => row.source !== from && row.refs.some((ref) => ref.target === from));
      const directory = path.join(stateRoot, 'link-audit', entry.id ?? '');
      if (typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(entry.id)) throw fail('invalid_manifest_id');
      const backups = [];
      fileHashes = {};
      for (const row of snapshot) {
        const contents = await readFile(await resolveSafeVaultPath(config.vault_path, row.source));
        fileHashes[row.source] = digest(contents);
      }
      sourceText = await readFile(await resolveSafeVaultPath(config.vault_path, from), 'utf8');
      const sourceNote = parseNote(sourceText);
      const aliases = sourceNote.data.aliases ?? [];
      if (!Array.isArray(aliases) && typeof aliases !== 'string') throw fail('canvas_audit_ambiguous');
      const names = [path.posix.basename(from, '.md'), ...(Array.isArray(aliases) ? aliases : [aliases])];
      if (names.some((name) => typeof name !== 'string' || !name.trim())) throw fail('canvas_audit_ambiguous');
      const needles = names.map((name) => name.normalize('NFC').toUpperCase());
      canvasPaths = await canvas({ vaultName: config.vault_name });
      await checkInventory(snapshot);
      canvasHashes = {};
      for (const canvasPath of canvasPaths) {
        const text = await readFile(await resolveSafeVaultPath(config.vault_path, canvasPath));
        let data;
        try { data = JSON.parse(text.toString('utf8')); } catch { throw fail('canvas_audit_ambiguous'); }
        // An empty canvas serializes as `{}` in some Obsidian builds; absent arrays mean no nodes to audit.
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('canvas_audit_ambiguous');
        const nodes = data.nodes ?? [];
        const edges = data.edges ?? [];
        if (!Array.isArray(nodes) || !Array.isArray(edges)) throw fail('canvas_audit_ambiguous');
        if (from !== to && canvasMayReference(data, needles)) return { complete: true, blocked: true, snapshot_sha256: snapshotHash, unauthorized_writes: 1 };
        canvasHashes[canvasPath] = digest(text);
      }
      for (const row of affected) {
        const authorization = approved.get(row.source);
        if (!authorization || authorization.scope !== 'managed' || authorization.locked !== false || authorization.local_only !== false || !/^[a-f0-9]{64}$/u.test(authorization.sha256 ?? '')) return { complete: true, blocked: true, snapshot_sha256: snapshotHash, unauthorized_writes: 1 };
        const fold = (value) => value.normalize('NFC').toLowerCase();
        if ((config.local_only_folders ?? []).some((root) => fold(row.source) === fold(root) || fold(row.source).startsWith(`${fold(root)}/`)) || fold(row.source) === fold(config.paths.review) || fold(row.source).startsWith(`${fold(config.paths.review)}/`) || !row.source.startsWith(`${config.paths.notes}/`)) return { complete: true, blocked: true, snapshot_sha256: snapshotHash, unauthorized_writes: 1 };
        const text = await readFile(await resolveSafeVaultPath(config.vault_path, row.source));
        if (digest(text) !== authorization.sha256) throw fail('stale_backlink');
        const note = parseNote(text.toString('utf8'));
        if ((Object.hasOwn(note.data, 'classification_locked') && note.data.classification_locked !== false) || (Object.hasOwn(note.data, 'local_only') && note.data.local_only !== false)) return { complete: true, blocked: true, snapshot_sha256: snapshotHash, unauthorized_writes: 1 };
        backups.push({ path: row.source, sha256: authorization.sha256, text: text.toString('base64') });
      }
      if (snapshotHash !== entry.link_snapshot_sha256) return { complete: true, blocked: true, snapshot_sha256: snapshotHash, unauthorized_writes: 0 };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const prior of await readdir(directory, { withFileTypes: true })) {
        const file = prior.isDirectory() ? path.join(directory, prior.name, 'journal.json') : path.join(directory, prior.name);
        let previous;
        try { previous = JSON.parse(await readFile(file, 'utf8')); } catch { throw fail('link_attempt_requires_reconciliation'); }
        if (previous.status !== 'preflight' || previous.from !== from || previous.to !== to
          || JSON.stringify(previous.snapshot) !== JSON.stringify(snapshot)
          || JSON.stringify(previous.fileHashes) !== JSON.stringify(fileHashes)
          || JSON.stringify(previous.canvasHashes) !== JSON.stringify(canvasHashes)) throw fail('link_attempt_requires_reconciliation');
      }
      journalPath = path.join(directory, `${randomUUID()}.json`);
      journal = { status: 'preflight', from, to, snapshot, backups, fileHashes, canvasPaths, canvasHashes };
      await writeFile(journalPath, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
      await fence.install();
      await fence.arm();
      baseline = snapshot;
      return { complete: true, blocked: false, snapshot_sha256: snapshotHash, unauthorized_writes: 0 };
    }
    if (phase === 'beforemove') {
      if (!baseline || !journalPath) throw fail('link_audit_required');
      const current = await capture({ vaultName: config.vault_name });
      await checkInventory(current);
      if (!compareLinkSnapshots(baseline, current, from, from)) throw fail('link_cache_unstable');
      await checkCanvasState();
      for (const [source, hash] of Object.entries(fileHashes)) {
        if (source === from) continue;
        if (digest(await readFile(await resolveSafeVaultPath(config.vault_path, source))) !== hash) throw fail('stale_backlink');
      }
      await fence.arm();
      return { complete: true };
    }
    if (phase !== 'postmove' || !baseline || !journalPath) throw fail('link_audit_required');
    await checkCanvasState();
    // A resolve event only fires when something links to the moved note, so notes without
    // backlinks would wait forever. Wait for two identical snapshots that already contain the
    // destination (with the source removed on moves) instead, and keep polling after an
    // unexpected stable snapshot so async link rewrites have time to finish before returning
    // the last stable snapshot for conflict reporting.
    const RETRYABLE_SETTLE_CODES = new Set(['link_cache_unavailable', 'link_cache_incomplete']);
    const SETTLE_ATTEMPTS = 40;
    const backoffMs = (attempt) => Math.min(1500, 250 * (attempt + 1));
    const settle = async () => {
      let previous = null;
      let lastStable = null;
      let lastTransientError = null;
      for (let i = 0; i < SETTLE_ATTEMPTS; i++) {
        let current;
        try {
          current = await capture({ vaultName: config.vault_name });
          lastTransientError = null;
        } catch (error) {
          if (RETRYABLE_SETTLE_CODES.has(error?.code)) {
            previous = null;
            lastStable = null;
            lastTransientError = error;
            await wait(backoffMs(i));
            continue;
          }
          throw error;
        }
        const hasDestination = current.some((row) => row.source === to);
        const stillHasSource = from !== to && current.some((row) => row.source === from);
        if (!hasDestination || stillHasSource) { previous = null; lastStable = null; await wait(backoffMs(i)); continue; }
        const matched = compareLinkSnapshots(baseline, current, from, to);
        if (previous && JSON.stringify(previous) === JSON.stringify(current)) {
          lastStable = current;
          if (matched) return current;
        } else {
          previous = current;
        }
        await wait(matched ? 250 : backoffMs(i));
      }
      if (lastStable) return lastStable;
      if (lastTransientError) throw lastTransientError;
      throw fail('link_cache_not_resolved');
    };
    let current;
    try { current = await settle(); } finally { await fence.close(); }
    await checkCanvasState();
    await checkInventory(current);
    let matches = compareLinkSnapshots(baseline, current, from, to);
    const afterByPath = new Map(current.map((row) => [row.source, row]));
    const backedUp = new Map(journal.backups.map((item) => [item.path, item]));
    const changes = [];
    let sourceHash;
    for (const oldRow of baseline) {
      if (oldRow.source === from) {
        const newRow = afterByPath.get(to);
        if (!newRow) { matches = false; continue; }
        const actual = await readFile(await resolveSafeVaultPath(config.vault_path, to));
        sourceHash = digest(actual);
        if (!verifyAuditedNoteBytes(expectedSource ?? sourceText, actual, oldRow.refs, newRow.refs)) matches = false;
        continue;
      }
      const currentText = await readFile(await resolveSafeVaultPath(config.vault_path, oldRow.source));
      const backup = backedUp.get(oldRow.source);
      if (!backup) {
        if (digest(currentText) !== fileHashes[oldRow.source]) matches = false;
        continue;
      }
      const newRow = afterByPath.get(oldRow.source);
      if (!newRow) { matches = false; continue; }
      if (!verifyAuditedNoteBytes(Buffer.from(backup.text, 'base64').toString('utf8'), currentText, oldRow.refs, newRow.refs)) matches = false;
      if (digest(currentText) !== backup.sha256) changes.push({ path: oldRow.source, before_sha256: backup.sha256, after_sha256: digest(currentText) });
    }
    journal.status = matches ? 'verified' : 'conflict';
    journal.after = current;
    journal.changes = matches ? changes : [];
    journal.source_sha256 = matches ? sourceHash : null;
    await writeJournal();
    return { complete: true, identity_mismatches: matches ? 0 : 1, unapproved_changes: matches ? 0 : 1, unauthorized_writes: 0, ...(matches ? { next_snapshot_sha256: linkSnapshotHash(current), changes, source_sha256: sourceHash } : {}) };
  };
}
