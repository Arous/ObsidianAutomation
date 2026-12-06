import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { runCli } from '../src/cli.js';
import { defaultConfig, saveConfig } from '../src/config.js';
import { createLinkInspector, linkSnapshotHash } from '../src/link-audit.js';
import { pruneRetention, writeLog } from '../src/log.js';
import { parseNote } from '../src/note.js';
import { runNoteClassify, runNotePublish, runNoteRequeue, runNoteUpdate } from '../src/note-update.js';
import { processNote } from '../src/processor.js';
import {
  downgradePublicInputsToV2,
  entryKeyFor,
  isUuidV4,
  publicInputRecordPath,
  queuePublicInput,
  readPublicInput,
  vaultIdFor,
  verifyPublicInputFile,
} from '../src/public-input.js';
import { applySubjectManifest, readApprovedManifest } from '../src/subject-manifest.js';
import { applyTransaction } from '../src/vault.js';
import {
  queueLedgerLockPath,
  releaseAbandonedQueueLedgerLock,
  vaultLockPath,
  withQueueLedgerLock,
} from '../src/vault-lock.js';
import { createWorker, scanPaths } from '../src/worker.js';
import {
  approveInboxPromotionDraft,
  auditInbox,
  gcPublicInputs,
  inspectWorkerHealth,
  planInboxPromotion,
} from '../src/worker-health.js';
import {
  corruptQuarantinePath,
  enqueueAndSyncLedger,
  finalizeClassifiedInput,
  ledgerEntryPath,
  readLedgerEntry,
  recordDriftOrphan,
  recordFailureAttempt,
} from '../src/worker-ledger.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// Process-wide dual offline network trap: any accidental outbound fetch, https.request,
// or non-UNIX TCP net.connect fails immediately.
const originalFetch = globalThis.fetch;
const originalHttpsRequest = https.request;
const originalNetConnect = net.connect;

test.before(() => {
  globalThis.fetch = async (url) => {
    assert.fail(`unexpected outbound globalThis.fetch: ${String(url)}`);
  };
  https.request = (url) => {
    assert.fail(`unexpected outbound https.request: ${String(url)}`);
  };
  net.connect = (...args) => {
    const first = args[0];
    const isUnixPath = typeof first === 'string' || (first && typeof first === 'object' && typeof first.path === 'string' && !first.host && !first.port);
    if (!isUnixPath) {
      assert.fail(`unexpected non-UNIX net.connect: ${JSON.stringify(first)}`);
    }
    return originalNetConnect.apply(net, args);
  };
});

test.after(() => {
  globalThis.fetch = originalFetch;
  https.request = originalHttpsRequest;
  net.connect = originalNetConnect;
});

async function makeWorkspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'oa-phase3a-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  const lockRoot = path.join(root, 'locks');
  for (const dir of ['00 수집함', '10 노트', '10 노트/개발 워크플로', '90 검토']) {
    await mkdir(path.join(vault, dir), { recursive: true });
  }
  const config = {
    ...defaultConfig({ home: root }),
    vault_name: 'fixture',
    vault_path: vault,
    local_only_folders: [],
    stability_seconds: 0,
    scan_interval_minutes: 60,
    activation_approved_at: '2026-12-01T00:00:00.000Z',
    providers: {
      primary: 'openai',
      fallback: null,
      openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-test', api_key: 'test-key' },
    },
  };
  await saveConfig(config, { home: root, stateRoot });
  return {
    root,
    vault,
    stateRoot,
    lockRoot,
    config,
    apply: (opts) => applyTransaction({ ...opts, lockRoot }),
    activation: async () => ({ active: false }),
    notePath: (rel) => path.join(vault, ...rel.split('/')),
    async writeNote(rel, text) {
      const full = path.join(vault, ...rel.split('/'));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, text, 'utf8');
      return full;
    },
  };
}

function makeOfflineWebsiteStub(pages) {
  const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }];
  const requestImpl = (url, _options, callback) => {
    const req = new EventEmitter();
    req.end = () => process.nextTick(() => {
      const fixture = pages[url.pathname] ?? { status: 404, body: '' };
      const res = new PassThrough();
      res.statusCode = fixture.status ?? 200;
      res.headers = { 'content-type': fixture.type ?? 'text/html; charset=utf-8', ...fixture.headers };
      callback(res);
      res.end(fixture.body);
    });
    req.destroy = () => req.emit('error', new Error('destroyed'));
    return req;
  };
  return { webRequestImpl: requestImpl, dnsLookupImpl: lookupImpl };
}

const VALID_CLASSIFICATION = {
  primary_topic: '개발 워크플로',
  secondary_topics: ['에이전트 실행·관리'],
  summary: '공개 요약',
  resource_form: '도구',
  taxonomy_version: 'subject-v2',
};

// ---------------------------------------------------------------------------
// Scenario 1: ABA publish_id race (NEW-06, NEW-09) + queue-ledger lock guard
// ---------------------------------------------------------------------------
test('Scenario 1: ABA same-bytes republish generates a distinct UUIDv4 publish_id and blocks delayed old finalization', async (t) => {
  const ws = await makeWorkspace(t);
  const rel = '00 수집함/aba.md';
  const source = 'https://public.example.com/aba';
  const text = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nABA body\n`;
  await ws.writeNote(rel, text);

  const first = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text });
  assert.equal(first.version, 3);
  assert.equal(isUuidV4(first.publish_id), true);

  // Consume first record, then republish identical path + identical bytes.
  const consumedFirst = await finalizeClassifiedInput({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    expectedSha256: first.sha256,
    expectedPublishId: first.publish_id,
  });
  assert.equal(consumedFirst.consumed, true);
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel }), null);

  const second = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text });
  assert.equal(second.version, 3);
  assert.equal(isUuidV4(second.publish_id), true);
  assert.notEqual(second.publish_id, first.publish_id);

  // Attach a retrying ledger entry for second publish_id.
  await recordFailureAttempt({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    sha256: second.sha256,
    publishId: second.publish_id,
    errorCode: 'public_source_unavailable',
  });

  // Delayed consumer from first publish_id tries to finalize -> must preserve both new queue & new ledger!
  const staleFinalize = await finalizeClassifiedInput({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    expectedSha256: first.sha256,
    expectedPublishId: first.publish_id,
  });
  assert.equal(staleFinalize.consumed, false);
  assert.equal(staleFinalize.reason, 'preserved_newer_publish_id');

  const stillQueued = await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel });
  assert.equal(stillQueued?.publish_id, second.publish_id);
  const stillLedger = await readLedgerEntry({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel });
  assert.equal(stillLedger?.publish_id, second.publish_id);

  // Finalizing with matching second publish_id removes both queue and ledger atomically.
  const exactFinalize = await finalizeClassifiedInput({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    expectedSha256: second.sha256,
    expectedPublishId: second.publish_id,
  });
  assert.equal(exactFinalize.consumed, true);
  assert.equal(exactFinalize.ledger_cleared, true);
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel }), null);
  assert.equal(await readLedgerEntry({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel }), null);

  // Verify queueLedgerLock guard + abandoned lock release reuse.
  const lockPath = await queueLedgerLockPath(ws.stateRoot, ws.vault);
  let releaseHold;
  const held = new Promise((resolve) => { releaseHold = resolve; });
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  const holder = withQueueLedgerLock(ws.stateRoot, ws.vault, { purpose: 'test-hold' }, async () => {
    entered();
    await held;
  });
  await ready;
  const owner = JSON.parse(await readFile(path.join(lockPath, 'owner.json'), 'utf8'));
  await assert.rejects(
    withQueueLedgerLock(ws.stateRoot, ws.vault, { timeout: 0, purpose: 'contender' }, async () => {}),
    { code: 'lock_busy' },
  );
  assert.equal(await releaseAbandonedQueueLedgerLock({
    stateRoot: ws.stateRoot,
    vaultRoot: ws.vault,
    ownerToken: owner.token,
  }), true);
  releaseHold();
  await holder;
});

// ---------------------------------------------------------------------------
// Scenario 2: Requeue write failure preserves existing quarantined ledger (NEW-09)
// + backoff schedules + non-countable errors
// ---------------------------------------------------------------------------
test('Scenario 2: queue write failure preserves existing quarantined ledger and backoff transitions match spec', async (t) => {
  const ws = await makeWorkspace(t);
  const rel = '00 수집함/poison.md';
  const source = 'https://public.example.com/poison';
  const text = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nPoison pill body\n`;
  await ws.writeNote(rel, text);
  const rec = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text });

  const t0 = new Date('2026-12-06T00:00:00.000Z');
  // 1st permanent_source failure -> retrying (+60m)
  const r1 = await processNote({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    fetchPublicInput: async () => { throw Object.assign(new Error('unverifiable'), { code: 'public_source_unverifiable' }); },
    now: () => t0,
  });
  assert.equal(r1.status, 'blocked');
  assert.equal(r1.attempts, 1);
  assert.equal(r1.error_class, 'permanent_source');
  assert.equal(r1.quarantined, false);
  assert.equal(r1.next_eligible_at, new Date(t0.getTime() + 60 * 60_000).toISOString());

  // 2nd permanent_source failure -> quarantined immediately!
  const t1 = new Date(t0.getTime() + 61 * 60_000);
  const r2 = await processNote({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    fetchPublicInput: async () => { throw Object.assign(new Error('unverifiable'), { code: 'public_source_unverifiable' }); },
    now: () => t1,
  });
  assert.equal(r2.attempts, 2);
  assert.equal(r2.quarantined, true);
  assert.equal(r2.next_eligible_at, null);

  // dryRun must not increment attempts
  const dry = await processNote({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    dryRun: true,
    fetchPublicInput: async () => { throw Object.assign(new Error('unverifiable'), { code: 'public_source_unverifiable' }); },
    now: () => t1,
  });
  assert.equal(dry.status, 'blocked');
  assert.equal((await readLedgerEntry({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel })).attempts, 2);

  // Without --clear-quarantine, requeue holds quarantined_same_sha256
  const heldSameSha = await runNoteRequeue({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    ownerApproved: true,
    lockRoot: ws.lockRoot,
  });
  assert.equal(heldSameSha.status, 'held');
  assert.equal(heldSameSha.reason, 'quarantined_same_sha256');

  // Inject queue write failure during --owner-approved --clear-quarantine: existing quarantined ledger MUST be preserved!
  const failingWrite = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  await assert.rejects(
    enqueueAndSyncLedger({
      config: ws.config,
      stateRoot: ws.stateRoot,
      relativePath: rel,
      source,
      text,
      clearQuarantine: true,
      writeFileImpl: failingWrite,
    }),
    { code: 'ENOSPC' },
  );
  const failedRequeue = await runNoteRequeue({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    ownerApproved: true,
    clearQuarantine: true,
    lockRoot: ws.lockRoot,
    writeFileImpl: failingWrite,
  });
  assert.equal(failedRequeue.status, 'failed');
  assert.equal(failedRequeue.reason, 'ENOSPC');

  // Verify quarantined ledger and original queue record are completely intact!
  const preservedLedger = await readLedgerEntry({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel });
  assert.equal(preservedLedger?.status, 'quarantined');
  assert.equal(preservedLedger?.attempts, 2);
  const preservedQueue = await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel });
  assert.equal(preservedQueue?.publish_id, rec.publish_id);

  // Verify transient (6th -> quarantined) and unknown (3rd -> quarantined) schedules
  const relT = '00 수집함/transient.md';
  for (let i = 1; i <= 6; i += 1) {
    const entry = await recordFailureAttempt({
      config: ws.config,
      stateRoot: ws.stateRoot,
      relativePath: relT,
      sha256: 'a'.repeat(64),
      publishId: randomUUID(),
      errorCode: 'provider_http_503',
      now: () => t0,
    });
    assert.equal(entry.error_class, 'transient');
    assert.equal(entry.status, i < 6 ? 'retrying' : 'quarantined');
  }
  const relU = '00 수집함/unknown.md';
  for (let i = 1; i <= 3; i += 1) {
    const entry = await recordFailureAttempt({
      config: ws.config,
      stateRoot: ws.stateRoot,
      relativePath: relU,
      sha256: 'b'.repeat(64),
      publishId: randomUUID(),
      errorCode: 'classification_failed',
      now: () => t0,
    });
    assert.equal(entry.error_class, 'unknown');
    assert.equal(entry.status, i < 3 ? 'retrying' : 'quarantined');
  }
});

// ---------------------------------------------------------------------------
// Scenario 3: Watcher inFlight pre-emptive dirty preservation & re-evaluation
// + mtime_ms SHA-256 recovery + drift orphan deduplication (NEW-07, B04, B06)
// ---------------------------------------------------------------------------
test('Scenario 3: watcher preserves dirty event during inFlight even when processable() is momentarily false, then re-evaluates and runs', async (t) => {
  const ws = await makeWorkspace(t);
  const rel = '00 수집함/flight.md';
  const source = 'https://public.example.com/flight';
  const v1Text = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nVersion 1\n`;
  const v2Text = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nVersion 2 updated bytes\n`;
  await ws.writeNote(rel, v1Text);
  const q1 = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text: v1Text });

  const watchers = new Map();
  let enteredFirst;
  const firstInFlight = new Promise((resolve) => { enteredFirst = resolve; });
  let releaseFirst;
  const gateFirst = new Promise((resolve) => { releaseFirst = resolve; });
  const runs = [];

  const worker = createWorker({
    config: ws.config,
    stateRoot: ws.stateRoot,
    stability: async () => {},
    stabilityMs: 0,
    watchFactory: (dir, _opts, listener) => {
      const emitter = new EventEmitter();
      emitter.close = () => {};
      watchers.set(path.basename(dir), { emitter, listener });
      return emitter;
    },
    process: async (relativePath) => {
      const current = await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath });
      runs.push(current?.publish_id ?? null);
      if (runs.length === 1) {
        enteredFirst();
        await gateFirst;
        await finalizeClassifiedInput({
          config: ws.config,
          stateRoot: ws.stateRoot,
          relativePath,
          expectedSha256: q1.sha256,
          expectedPublishId: q1.publish_id,
        });
        return { status: 'classified', publish_id: q1.publish_id };
      }
      if (runs.length === 2) {
        return { status: 'rescheduled' };
      }
      await finalizeClassifiedInput({
        config: ws.config,
        stateRoot: ws.stateRoot,
        relativePath,
        expectedSha256: current.sha256,
        expectedPublishId: current.publish_id,
      });
      return { status: 'classified', publish_id: current.publish_id };
    },
  });
  t.after(() => worker.close());

  await worker.start();
  await firstInFlight;

  // Mutate file BEFORE queue is updated so processable() would return false right now!
  await ws.writeNote(rel, v2Text);
  // Emit watcher event while inFlight -> must mark dirty synchronously BEFORE calling processable()!
  watchers.get('00 수집함').listener('change', 'flight.md');
  // Hidden temp files must be ignored
  watchers.get('00 수집함').listener('change', '.flight.md.tmp');

  // Now queue v2 with a fresh publish_id and release first run.
  const q2 = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text: v2Text });
  assert.notEqual(q2.publish_id, q1.publish_id);
  releaseFirst();

  await worker.idle();
  assert.deepEqual(runs, [q1.publish_id, q2.publish_id, q2.publish_id]);

  // Also verify mtime_ms drift recovery (Stage A sha256_recovered + Stage B accepts without mtime rejection)
  const relM = '00 수집함/mtime-only.md';
  const mText = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nUnchanged bytes\n`;
  const mFile = await ws.writeNote(relM, mText);
  const qm = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relM, source, text: mText });
  const shifted = new Date(Date.now() + 5_000);
  await utimes(mFile, shifted, shifted);
  const verified = await verifyPublicInputFile({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relM });
  assert.equal(verified.ok, true);
  assert.equal(verified.mode, 'sha256_recovered');
  assert.equal(verified.record.publish_id, qm.publish_id);

  // Verify recordDriftOrphan deduplication on identical (path, publish_id, diskSize, diskSha256)
  await ws.writeNote(relM, `${mText}drifted`);
  const driftScan1 = await scanPaths(ws.config, { stateRoot: ws.stateRoot });
  assert.deepEqual(driftScan1, []);
  const driftEntry1 = await readLedgerEntry({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relM });
  assert.equal(driftEntry1?.status, 'drift_orphan');
  const dup = await recordDriftOrphan({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: relM,
    record: verified.record,
    diskSize: driftEntry1.drift.disk_size,
    diskSha256: driftEntry1.drift.disk_sha256,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.recorded, false);
});

// ---------------------------------------------------------------------------
// Scenario 4: Corrupt ledger persistent quarantine across restart & byte edit
// + corrupt-quarantine store self-corruption fail-closed (NEW-08, B07)
// ---------------------------------------------------------------------------
test('Scenario 4: corrupt ledger persists across restart and byte edits until --owner-approved --clear-quarantine; corrupt store fails closed', async (t) => {
  const ws = await makeWorkspace(t);
  const rel = '00 수집함/corrupt.md';
  const source = 'https://public.example.com/corrupt';
  const text1 = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nOriginal corrupt test\n`;
  await ws.writeNote(rel, text1);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text: text1 });

  const vaultId = await vaultIdFor(ws.vault);
  const entryKey = await entryKeyFor(ws.vault, rel);
  const entryFile = ledgerEntryPath(ws.stateRoot, entryKey);
  await mkdir(path.dirname(entryFile), { recursive: true, mode: 0o700 });
  await writeFile(entryFile, '{ broken json !!!', { mode: 0o600 });

  // 1st scan detects corruption, persists <vaultId>.corrupt-quarantine.json, archives corrupt file, writes tombstone.
  assert.deepEqual(await scanPaths(ws.config, { stateRoot: ws.stateRoot }), []);

  const storePath = corruptQuarantinePath(ws.stateRoot, vaultId);
  const storeStat = await lstat(storePath);
  assert.equal(storeStat.mode & 0o077, 0);
  const store = JSON.parse(await readFile(storePath, 'utf8'));
  assert.equal(store.entries[entryKey]?.reason, 'ledger_corrupt');
  assert.equal(store.entries[entryKey]?.path, rel);
  const archiveStat = await lstat(store.entries[entryKey].corrupt_archive_path);
  assert.equal(archiveStat.mode & 0o077, 0);
  const tombstone = JSON.parse(await readFile(entryFile, 'utf8'));
  assert.equal(tombstone.error_class, 'ledger_corrupt');
  assert.equal(tombstone.status, 'quarantined');

  // Simulate daemon restart + note byte edit + new publish + even deleting the tombstone file!
  const text2 = `---\nsource: ${source}\ncreated: 2026-12-01\n---\nEdited bytes after restart\n`;
  await ws.writeNote(rel, text2);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source, text: text2 });
  await rm(entryFile, { force: true });

  // Must STILL remain quarantined!
  assert.deepEqual(await scanPaths(ws.config, { stateRoot: ws.stateRoot }), []);

  // Requeue without --clear-quarantine must hold as ledger_corrupt_quarantined
  const heldCorrupt = await runNoteRequeue({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    ownerApproved: true,
    lockRoot: ws.lockRoot,
  });
  assert.equal(heldCorrupt.status, 'held');
  assert.equal(heldCorrupt.reason, 'ledger_corrupt_quarantined');

  // Clear via --owner-approved --clear-quarantine -> now eligible again!
  const cleared = await runNoteRequeue({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: rel,
    ownerApproved: true,
    clearQuarantine: true,
    lockRoot: ws.lockRoot,
  });
  assert.equal(cleared.status, 'queued');
  assert.equal(cleared.quarantine_cleared, true);
  assert.deepEqual(await scanPaths(ws.config, { stateRoot: ws.stateRoot }), [rel]);

  // Corrupting <vaultId>.corrupt-quarantine.json itself must fail-closed entire vault!
  await writeFile(storePath, 'NOT_JSON', { mode: 0o600 });
  await assert.rejects(scanPaths(ws.config, { stateRoot: ws.stateRoot }), {
    code: 'ledger_quarantine_store_corrupt',
  });
  const health = await inspectWorkerHealth({
    config: ws.config,
    stateRoot: ws.stateRoot,
    lockRoot: ws.lockRoot,
    serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
  });
  assert.equal(health.severity, 'p0');
  assert.ok(health.reasons.some((r) => r.code === 'ledger_quarantine_store_corrupt' && r.severity === 'p0'));
});

// ---------------------------------------------------------------------------
// Scenario 5: v2 + v3 mixed queue processing & worker downgrade-inputs-v2 (NEW-13)
// ---------------------------------------------------------------------------
test('Scenario 5: v2 and v3 public-inputs coexist and process offline; downgrade-inputs-v2 backs up and downgrades cleanly', async (t) => {
  const ws = await makeWorkspace(t);
  const relV2 = '00 수집함/legacy-v2.md';
  const relV3 = '00 수집함/modern-v3.md';
  const srcV2 = 'https://public.example.com/v2';
  const srcV3 = 'https://public.example.com/v3';
  const textV2 = `---\nsource: ${srcV2}\ncreated: 2026-12-01\n---\nLegacy v2 body\n`;
  const textV3 = `---\nsource: ${srcV3}\ncreated: 2026-12-01\n---\nModern v3 body\n`;
  const fileV2 = await ws.writeNote(relV2, textV2);
  await ws.writeNote(relV3, textV3);

  // Manually write a legacy v2 queue record
  const v2Stat = await stat(fileV2);
  const v2RecordFile = await publicInputRecordPath(ws.vault, ws.stateRoot, relV2);
  await mkdir(path.dirname(v2RecordFile), { recursive: true, mode: 0o700 });
  await writeFile(v2RecordFile, JSON.stringify({
    version: 2,
    origin: 'published',
    path: relV2,
    source: srcV2,
    sha256: sha256(textV2),
    size: v2Stat.size,
    mtime_ms: v2Stat.mtimeMs,
  }), { mode: 0o600 });

  // Write a v3 queue record via queuePublicInput
  const recV3 = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relV3, source: srcV3, text: textV3 });
  assert.equal(recV3.version, 3);
  const recV2 = await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relV2 });
  assert.equal(recV2.version, 2);
  assert.match(recV2.publish_id, /^legacy-v2:[a-f0-9]{64}$/u);

  // Both appear in scanPaths
  const scanned = (await scanPaths(ws.config, { stateRoot: ws.stateRoot })).sort();
  assert.deepEqual(scanned, [relV2, relV3]);

  // Process both completely offline using injected webRequestImpl + dnsLookupImpl + complete
  const webStub = makeOfflineWebsiteStub({
    '/': { body: '<html><body><a href="/v2">v2</a><a href="/v3">v3</a></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
    '/v2': { body: '<html><body>PUBLIC_V2_TEXT</body></html>' },
    '/v3': { body: '<html><body>PUBLIC_V3_TEXT</body></html>' },
  });
  for (const rel of [relV2, relV3]) {
    const res = await processNote({
      config: ws.config,
      stateRoot: ws.stateRoot,
      relativePath: rel,
      ...webStub,
      complete: async () => ({ value: VALID_CLASSIFICATION }),
    });
    assert.equal(res.status, 'classified', JSON.stringify(res));
    assert.equal(res.input_consumed, true);
    assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel }), null);
  }

  // Test worker downgrade-inputs-v2 --dry-run and --apply via CLI
  const relRoll = '00 수집함/rollback.md';
  const textRoll = `---\nsource: ${srcV3}\ncreated: 2026-12-01\n---\nRollback body\n`;
  await ws.writeNote(relRoll, textRoll);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relRoll, source: srcV3, text: textRoll });

  const outDry = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'worker', 'downgrade-inputs-v2', '--dry-run', '--json'], {
    home: ws.root,
    write: (s) => outDry.push(s),
    writeError: assert.fail,
  }), 0);
  const dryParsed = JSON.parse(outDry[0]);
  assert.equal(dryParsed.applied, false);
  assert.equal(dryParsed.count, 1);

  const outApply = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'worker', 'downgrade-inputs-v2', '--apply', '--json'], {
    home: ws.root,
    write: (s) => outApply.push(s),
    writeError: assert.fail,
  }), 0);
  const applied = JSON.parse(outApply[0]);
  assert.equal(applied.applied, true);
  assert.equal(applied.count, 1);
  assert.ok(applied.archive_dir);
  const rawAfter = JSON.parse(await readFile(await publicInputRecordPath(ws.vault, ws.stateRoot, relRoll), 'utf8'));
  assert.equal(rawAfter.version, 2);
  assert.equal(Object.hasOwn(rawAfter, 'publish_id'), false);
  assert.equal(Object.hasOwn(rawAfter, 'vault_id'), false);
  // Original v3 preserved in archive
  const archivedV3 = JSON.parse(await readFile(path.join(applied.archive_dir, applied.items[0].file_name), 'utf8'));
  assert.equal(archivedV3.version, 3);
  assert.equal(isUuidV4(archivedV3.publish_id), true);
  assert.equal((await downgradePublicInputsToV2({ config: ws.config, stateRoot: ws.stateRoot, apply: false })).count, 0);
});

// ---------------------------------------------------------------------------
// Scenario 6: note requeue journal vs R2 gate, --dry-run consistency, exit 0/1/2 (NEW-12, M10)
// ---------------------------------------------------------------------------
test('Scenario 6: note requeue enforces journal/R2 gate, dry-run consistency, batch mode, and exit codes 0/1/2', async (t) => {
  const ws = await makeWorkspace(t);
  const relPub = '00 수집함/published.md';
  const relUnverified = '00 수집함/unverified.md';
  const srcPub = 'https://public.example.com/pub';
  const srcUnv = 'https://public.example.com/unv';
  const textPub = `---\nsource: ${srcPub}\ncreated: 2026-12-01\n---\nPublished content\n`;
  const textUnv = `---\nsource: ${srcUnv}\ncreated: 2026-12-01\n---\nManual unverified content\n`;

  // Publish relPub through runNotePublish so a committed journal with classification_authorized is recorded.
  const pubRes = await runNotePublish({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: relPub,
    source: srcPub,
    replacementText: textPub,
    apply: ws.apply,
    activation: ws.activation,
  });
  assert.equal(pubRes.status, 'published');
  assert.equal(pubRes.classification_input, 'queued');
  assert.ok(isUuidV4(pubRes.publish_id));

  // Verify journal contains classification_authorized metadata
  const journal = JSON.parse(await readFile(path.join(ws.stateRoot, 'transactions', `${pubRes.transaction_id}.json`), 'utf8'));
  assert.equal(journal.metadata?.classification_authorized?.path, relPub);
  assert.equal(journal.metadata?.classification_authorized?.sha256, sha256(textPub));

  // Remove relPub's public-input and write unverified relUnverified
  await rm(await publicInputRecordPath(ws.vault, ws.stateRoot, relPub), { force: true });
  await ws.writeNote(relUnverified, textUnv);

  const run = async (args) => {
    const stdout = [];
    const stderr = [];
    const code = await runCli(['--config-root', ws.stateRoot, ...args], {
      home: ws.root,
      write: (s) => stdout.push(s),
      writeError: (s) => stderr.push(s),
      deps: {
        noteRequeue: (opts) => runNoteRequeue({ ...opts, lockRoot: ws.lockRoot }),
      },
    });
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  };

  // Exit code 2 for invalid flag combinations
  assert.equal((await run(['note', 'requeue', '--path', relPub, '--clear-quarantine'])).code, 2);
  assert.equal((await run(['note', 'requeue', '--path', relPub, '--all-missing-input'])).code, 2);
  assert.equal((await run(['note', 'requeue', '--path', relPub, '--recover-verified-journal', '--owner-approved'])).code, 2);

  // Unverified (no flags) -> exit 1, held, no queue file created
  const noFlag = await run(['note', 'requeue', '--path', relPub]);
  assert.equal(noFlag.code, 1);
  assert.equal(JSON.parse(noFlag.stdout).reason, 'publish_provenance_unverified_requires_owner_approval');
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPub }), null);

  // --recover-verified-journal --dry-run -> exit 0, would_queue, no disk write
  const dryJournal = await run(['note', 'requeue', '--path', relPub, '--recover-verified-journal', '--dry-run']);
  assert.equal(dryJournal.code, 0);
  assert.equal(JSON.parse(dryJournal.stdout).status, 'would_queue');
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPub }), null);

  // --all-missing-input --recover-verified-journal --dry-run vs real execution candidate parity
  const batchDry = await run(['note', 'requeue', '--all-missing-input', '--recover-verified-journal', '--dry-run']);
  assert.equal(batchDry.code, 1); // relUnverified is held
  const batchDryJson = JSON.parse(batchDry.stdout);
  assert.equal(batchDryJson.would_queue, 1);
  assert.equal(batchDryJson.held, 1);

  const batchRun = await run(['note', 'requeue', '--all-missing-input', '--recover-verified-journal']);
  assert.equal(batchRun.code, 1); // partial: 1 queued + 1 held
  const batchRunJson = JSON.parse(batchRun.stdout);
  assert.equal(batchRunJson.queued, 1);
  assert.equal(batchRunJson.held, 1);
  assert.deepEqual(
    batchDryJson.items.map((i) => i.path),
    batchRunJson.items.map((i) => i.path),
  );
  assert.ok(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPub }));
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relUnverified }), null);

  // Tamper 1 byte of relPub -> --recover-verified-journal now rejects!
  await ws.writeNote(relPub, `${textPub} `);
  const tampered = await run(['note', 'requeue', '--path', relPub, '--recover-verified-journal']);
  assert.equal(tampered.code, 1);
  assert.equal(JSON.parse(tampered.stdout).reason, 'publish_provenance_unverified_requires_owner_approval');

  // --owner-approved succeeds for relUnverified and writes requeue_owner_approved audit log
  const approved = await run(['note', 'requeue', '--path', relUnverified, '--owner-approved', '--approval-note', 'R2 verified']);
  assert.equal(approved.code, 0);
  const approvedJson = JSON.parse(approved.stdout);
  assert.equal(approvedJson.status, 'queued');
  assert.equal(approvedJson.authorization_mode, 'owner_approved');

  const logFiles = await readdir(path.join(ws.stateRoot, 'logs'));
  const logContent = await readFile(path.join(ws.stateRoot, 'logs', logFiles[0]), 'utf8');
  const logLines = logContent.trim().split('\n').map(JSON.parse);
  assert.ok(logLines.some((l) => l.event === 'requeue_owner_approved' && l.path === relUnverified && l.authorization_mode === 'owner_approved'));

  // 0 remaining missing-input batch candidates -> exit 0
  const emptyBatch = await run(['note', 'requeue', '--all-missing-input', '--recover-verified-journal']);
  assert.equal(emptyBatch.code, 0);
  assert.equal(JSON.parse(emptyBatch.stdout).scanned, 0);
});

// ---------------------------------------------------------------------------
// Scenario 7: SD-1 promotion manifest draft, unrelated edit refresh, tamper reject (NEW-15)
// ---------------------------------------------------------------------------
test('Scenario 7: SD-1 promotion draft refreshes link_snapshot_sha256 after unrelated edit and passes applySubjectManifest; candidate 1-byte edit fails with stale_promotion_draft', async (t) => {
  const ws = await makeWorkspace(t);
  const candidateRel = '00 수집함/promo.md';
  const backlinkRel = '10 노트/ref.md';
  const unrelatedRel = '10 노트/other.md';
  const candidateText = [
    '---',
    'title: 프로모션 후보',
    'source: https://public.example.com/promo',
    'primary_topic: 개발 워크플로',
    'secondary_topics: []',
    'resource_form: 도구',
    'taxonomy_version: subject-v2',
    '---',
    '본문 내용',
    '',
  ].join('\n');
  const backlinkText = '---\ntitle: 참조\n---\n[[00 수집함/promo|프로모션]]\n';
  const unrelatedText = '---\ntitle: 무관\n---\n초기 무관 본문\n';

  await ws.writeNote(candidateRel, candidateText);
  await ws.writeNote(backlinkRel, backlinkText);
  await ws.writeNote(unrelatedRel, unrelatedText);

  let currentSnapshot = [
    { source: candidateRel, refs: [], resolved: {} },
    {
      source: backlinkRel,
      refs: [{ kind: 'links', index: 0, key: null, link: '00 수집함/promo', original: '[[00 수집함/promo|프로모션]]', target: candidateRel }],
      resolved: { [candidateRel]: 1 },
    },
    { source: unrelatedRel, refs: [], resolved: {} },
  ];

  const draftPath = path.join(ws.root, 'promo-draft.json');
  const approvedPath = path.join(ws.root, 'promo-approved.json');

  const planned = await planInboxPromotion({
    config: ws.config,
    stateRoot: ws.stateRoot,
    outputPath: draftPath,
    capture: async () => currentSnapshot,
    canvas: async () => [],
  });
  assert.equal(planned.draft.approved, false);
  assert.equal(planned.draft.entries.length, 1);
  assert.equal(planned.draft.entries[0].destination, '10 노트/개발 워크플로/promo.md');
  assert.equal(planned.draft.entries[0].authorized_backlinks.length, 1);
  assert.equal(planned.draft.entries[0].authorized_backlinks[0].path, backlinkRel);
  const oldSnapshotHash = planned.draft.entries[0].link_snapshot_sha256;

  // Edit unrelated note so global link_snapshot_sha256 changes (while candidate & backlink bytes stay identical)
  const unrelatedExtra = '10 노트/extra.md';
  await ws.writeNote(unrelatedExtra, '# extra\n');
  currentSnapshot = [
    ...currentSnapshot,
    { source: unrelatedExtra, refs: [], resolved: {} },
  ].sort((a, b) => a.source.localeCompare(b.source));
  const newSnapshotHash = linkSnapshotHash(currentSnapshot);
  assert.notEqual(newSnapshotHash, oldSnapshotHash);

  // Approve draft -> must refresh link_snapshot_sha256 and emit 0600 approved manifest
  const approvedResult = await approveInboxPromotionDraft({
    config: ws.config,
    draftPath,
    outputPath: approvedPath,
    capture: async () => currentSnapshot,
    canvas: async () => [],
  });
  assert.equal(approvedResult.approved.approved, true);
  assert.equal(approvedResult.approved.entries[0].link_snapshot_sha256, newSnapshotHash);
  assert.equal((await lstat(approvedPath)).mode & 0o077, 0);

  // Verify approved manifest passes readApprovedManifest + applySubjectManifest!
  const loadedManifest = await readApprovedManifest(approvedPath, approvedResult.sha256);
  const fence = { install: async () => {}, arm: async () => {}, ready: async () => true, close: async () => {} };
  let moved = false;
  const destRel = '10 노트/개발 워크플로/promo.md';
  const inspectLinks = createLinkInspector({
    config: ws.config,
    stateRoot: ws.stateRoot,
    capture: async () => (moved
      ? [
        { source: destRel, refs: [], resolved: {} },
        {
          source: backlinkRel,
          refs: [{ kind: 'links', index: 0, key: null, link: '10 노트/개발 워크플로/promo', original: '[[10 노트/개발 워크플로/promo|프로모션]]', target: destRel }],
          resolved: { [destRel]: 1 },
        },
        { source: unrelatedExtra, refs: [], resolved: {} },
        { source: unrelatedRel, refs: [], resolved: {} },
      ].sort((a, b) => a.source.localeCompare(b.source))
      : currentSnapshot),
    canvas: async () => [],
    fence,
    wait: async () => {},
  });
  const applyRes = await applySubjectManifest({
    config: ws.config,
    stateRoot: ws.stateRoot,
    manifest: loadedManifest,
    manifestDigest: approvedResult.sha256,
    process: (opts) => processNote({
      ...opts,
      inspectLinks,
      moveFile: async (from, to) => {
        await rename(ws.notePath(from), ws.notePath(to));
        await ws.writeNote(backlinkRel, backlinkText.replace('00 수집함/promo', '10 노트/개발 워크플로/promo'));
        moved = true;
      },
    }),
  });
  assert.equal(applyRes.status, 'applied', JSON.stringify(applyRes));
  assert.equal(parseNote(await readFile(ws.notePath(destRel), 'utf8')).data.primary_topic, '개발 워크플로');

  // Now test 1-byte modification of a candidate -> approveInboxPromotionDraft MUST reject with stale_promotion_draft!
  const cand2Rel = '00 수집함/tamper-cand.md';
  await ws.writeNote(cand2Rel, candidateText);
  const snap2 = [{ source: cand2Rel, refs: [], resolved: {} }];
  const draft2Path = path.join(ws.root, 'draft2.json');
  await planInboxPromotion({
    config: ws.config,
    stateRoot: ws.stateRoot,
    paths: [cand2Rel],
    outputPath: draft2Path,
    capture: async () => snap2,
    canvas: async () => [],
  });
  await ws.writeNote(cand2Rel, `${candidateText} `); // 1-byte tamper
  await assert.rejects(
    approveInboxPromotionDraft({
      config: ws.config,
      draftPath: draft2Path,
      outputPath: path.join(ws.root, 'approved2.json'),
      capture: async () => snap2,
      canvas: async () => [],
    }),
    { code: 'stale_promotion_draft' },
  );
});

// ---------------------------------------------------------------------------
// Scenario 8: 8-state inbox audit, retry_ready, audit_errors P1, corrupt JSONL
// log aggregation, worker health lock thresholds & anomaly_set_hash stability,
// worker gc-inputs (--dry-run/--apply/--restore), conservative pruneRetention
// (M11, M12)
// ---------------------------------------------------------------------------
test('Scenario 8: 8-state audit, retry_ready, audit_errors P1, corrupt JSONL logs, lock thresholds, anomaly_set_hash stability, and gc-inputs', async (t) => {
  const ws = await makeWorkspace(t);
  const now = new Date('2026-12-06T12:00:00.000Z');
  const src = 'https://public.example.com/item';
  ws.config.local_only_folders = ['00 수집함/bucket-c.md', '00 수집함/local-cfg.md'];

  // 1. intentional_local_only (frontmatter)
  await ws.writeNote('00 수집함/1-local.md', '---\nlocal_only: true\n---\nlocal\n');
  // 2. classified_in_place + stale public-input (also tests P2 stale_public_inputs)
  const clsText = `---\nsource: ${src}\nprimary_topic: 개발 워크플로\nsecondary_topics: []\nresource_form: 도구\ntaxonomy_version: subject-v2\n---\nclassified\n`;
  await ws.writeNote('00 수집함/2-classified.md', clsText);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/2-classified.md', source: src, text: clsText, now: () => now });
  // 3. content_drift_orphan with excluded_by_local_only_config: true (Bucket C pattern!)
  const driftOrig = `---\nsource: ${src}\ncreated: 2026-12-01\n---\ndrift orig\n`;
  await ws.writeNote('00 수집함/bucket-c.md', driftOrig);
  // Queue while temporarily not excluded, then mutate bytes
  const savedLocalOnly = ws.config.local_only_folders;
  ws.config.local_only_folders = [];
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/bucket-c.md', source: src, text: driftOrig, now: () => now });
  ws.config.local_only_folders = savedLocalOnly;
  await ws.writeNote('00 수집함/bucket-c.md', `${driftOrig}edited`);
  // 4. intentional_local_only (config_local_only_folders, no drift)
  await ws.writeNote('00 수집함/local-cfg.md', `---\nsource: ${src}\n---\ncfg excluded\n`);
  // 5. quarantined_poison_pill
  const qText = `---\nsource: ${src}\n---\nquarantined\n`;
  await ws.writeNote('00 수집함/5-quarantined.md', qText);
  const qRec = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/5-quarantined.md', source: src, text: qText, now: () => now });
  await recordFailureAttempt({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/5-quarantined.md', sha256: qRec.sha256, publishId: qRec.publish_id, errorCode: 'public_source_unverifiable', now: () => now });
  await recordFailureAttempt({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/5-quarantined.md', sha256: qRec.sha256, publishId: qRec.publish_id, errorCode: 'public_source_unverifiable', now: () => now });
  // 6. retrying_backoff (future next_eligible_at)
  const rText = `---\nsource: ${src}\n---\nretrying\n`;
  await ws.writeNote('00 수집함/6-retrying.md', rText);
  const rRec = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/6-retrying.md', source: src, text: rText, now: () => now });
  await recordFailureAttempt({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/6-retrying.md', sha256: rRec.sha256, publishId: rRec.publish_id, errorCode: 'provider_http_503', now: () => now });
  // 7. mtime_drift_recoverable + expired backoff -> retry_ready: true
  const mText = `---\nsource: ${src}\n---\nmtime drift\n`;
  const mFull = await ws.writeNote('00 수집함/7-mtime.md', mText);
  const oldTime = new Date(now.getTime() - 200 * 60_000);
  const mRec = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/7-mtime.md', source: src, text: mText, now: () => oldTime });
  await recordFailureAttempt({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/7-mtime.md', sha256: mRec.sha256, publishId: mRec.publish_id, errorCode: 'provider_http_503', now: () => oldTime });
  await utimes(mFull, new Date(now.getTime() - 10_000), new Date(now.getTime() - 10_000));
  // 8a. queued_ready
  const readyText = `---\nsource: ${src}\n---\nready\n`;
  await ws.writeNote('00 수집함/8a-ready.md', readyText);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/8a-ready.md', source: src, text: readyText, now: () => now });
  // 8b. missing_public_input
  await ws.writeNote('00 수집함/8b-missing.md', `---\nsource: ${src}\n---\nmissing\n`);
  // Audit errors: invalid YAML + symlink + oversized
  await ws.writeNote('00 수집함/err-yaml.md', '---\nbroken: [unclosed\n---\nbody\n');
  await ws.writeNote('00 수집함/err-large.md', 'A'.repeat(ws.config.max_note_bytes + 50));
  await symlink(ws.notePath('10 노트'), ws.notePath('00 수집함/err-symlink'));

  const audit = await auditInbox({ config: ws.config, stateRoot: ws.stateRoot, now: () => now });
  assert.equal(audit.by_state.intentional_local_only, 2);
  assert.equal(audit.by_state.classified_in_place, 1);
  assert.equal(audit.by_state.content_drift_orphan, 1);
  assert.equal(audit.by_state.quarantined_poison_pill, 1);
  assert.equal(audit.by_state.retrying_backoff, 1);
  assert.equal(audit.by_state.mtime_drift_recoverable, 1);
  assert.equal(audit.by_state.queued_ready, 1);
  assert.equal(audit.by_state.missing_public_input, 1);
  assert.equal(audit.audit_error_count, 3);
  assert.equal(audit.stale_public_inputs_count, 1);
  assert.equal(audit.retry_ready_count, 1);

  const bucketCItem = audit.items.find((i) => i.path === '00 수집함/bucket-c.md');
  assert.equal(bucketCItem.state, 'content_drift_orphan');
  assert.equal(bucketCItem.excluded_by_local_only_config, true);

  const mtimeItem = audit.items.find((i) => i.path === '00 수집함/7-mtime.md');
  assert.equal(mtimeItem.state, 'mtime_drift_recoverable');
  assert.equal(mtimeItem.retry_ready, true);
  assert.equal(mtimeItem.prior_attempts, 1);

  // Inject logs: 2 classified (1 duplicate tx), 1 blocked, 1 rescheduled, 1 corrupt JSONL line
  const logFile = await writeLog(ws.stateRoot, 'processed', { path: '00 수집함/a.md', status: 'classified', transaction_id: 'tx-1' }, { now: () => new Date(now.getTime() - 10 * 60_000) });
  await writeLog(ws.stateRoot, 'processed', { path: '00 수집함/a.md', status: 'classified', transaction_id: 'tx-1' }, { now: () => new Date(now.getTime() - 5 * 60_000) });
  await writeLog(ws.stateRoot, 'processed', { path: '00 수집함/b.md', status: 'blocked', error: 'provider_http_503', error_class: 'transient', attempts: 1, quarantined: false }, { now: () => new Date(now.getTime() - 4 * 60_000) });
  await writeLog(ws.stateRoot, 'processed', { path: '00 수집함/c.md', status: 'rescheduled' }, { now: () => new Date(now.getTime() - 3 * 60_000) });
  // Append a corrupted JSONL line
  await writeFile(logFile, `${await readFile(logFile, 'utf8')}{broken_jsonl_line\n`);

  const h1 = await inspectWorkerHealth({
    config: ws.config,
    stateRoot: ws.stateRoot,
    lockRoot: ws.lockRoot,
    now: () => now,
    serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
  });
  assert.equal(h1.schema, 'obsidian-automation.worker-health.v1');
  assert.equal(h1.severity, 'p1');
  assert.equal(h1.logs_window.window_6h.classified, 2);
  assert.equal(h1.logs_window.window_6h.classified_unique, 1);
  assert.equal(h1.logs_window.window_6h.blocked, 1);
  assert.equal(h1.logs_window.window_6h.rescheduled, 1);
  assert.equal(h1.logs_window.window_24h.corrupt_lines, 1);
  assert.ok(h1.reasons.some((r) => r.code === 'log_jsonl_corrupt' && r.severity === 'p1'));
  assert.ok(h1.reasons.some((r) => r.code === 'inbox_audit_errors' && r.severity === 'p1'));
  assert.ok(h1.reasons.some((r) => r.code === 'queue_stalled' && r.severity === 'p1'));

  // anomaly_set_hash must be stable across different observed_at timestamps when anomaly set is unchanged
  const h2 = await inspectWorkerHealth({
    config: ws.config,
    stateRoot: ws.stateRoot,
    lockRoot: ws.lockRoot,
    now: () => new Date(now.getTime() + 60_000),
    serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
  });
  assert.equal(h2.anomaly_set_hash, h1.anomaly_set_hash);

  // Test vault_lock stale detection (dead PID -> p0; live PID > 900s -> p0)
  const vLockPath = await vaultLockPath(ws.vault, { lockRoot: ws.lockRoot });
  await mkdir(vLockPath, { recursive: true, mode: 0o700 });
  await writeFile(path.join(vLockPath, 'owner.json'), JSON.stringify({
    token: randomUUID(),
    pid: 999999,
    acquired_at: new Date(now.getTime() - 20_000).toISOString(),
  }));
  const hDeadLock = await inspectWorkerHealth({
    config: ws.config,
    stateRoot: ws.stateRoot,
    lockRoot: ws.lockRoot,
    now: () => now,
    serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
    pidAlive: () => false,
  });
  assert.equal(hDeadLock.vault_lock.stale, true);
  assert.equal(hDeadLock.vault_lock.stale_reason, 'dead_pid');
  assert.equal(hDeadLock.severity, 'p0');

  await writeFile(path.join(vLockPath, 'owner.json'), JSON.stringify({
    token: randomUUID(),
    pid: process.pid,
    acquired_at: new Date(now.getTime() - 950_000).toISOString(),
  }));
  const hOldLiveLock = await inspectWorkerHealth({
    config: ws.config,
    stateRoot: ws.stateRoot,
    lockRoot: ws.lockRoot,
    now: () => now,
    serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
    pidAlive: () => true,
  });
  assert.equal(hOldLiveLock.vault_lock.stale, true);
  assert.equal(hOldLiveLock.vault_lock.stale_reason, 'live_pid_over_900s');
  assert.equal(hOldLiveLock.severity, 'p0');
  await rm(vLockPath, { recursive: true, force: true });

  // Test worker gc-inputs (--dry-run, --apply with manifest, and --restore)
  const gcDry = await gcPublicInputs({ config: ws.config, stateRoot: ws.stateRoot, lockRoot: ws.lockRoot, now: () => now });
  assert.equal(gcDry.mode, 'dry-run');
  assert.ok(gcDry.candidates.some((c) => c.path === '00 수집함/2-classified.md' && c.reason === 'classified_in_place'));

  const gcManifestPath = path.join(ws.root, 'gc-manifest.json');
  const gcManifestBody = JSON.stringify(gcDry, null, 2);
  await writeFile(gcManifestPath, gcManifestBody, { mode: 0o600 });
  const gcManifestSha = sha256(gcManifestBody);

  const gcApply = await gcPublicInputs({
    config: ws.config,
    stateRoot: ws.stateRoot,
    apply: true,
    manifestPath: gcManifestPath,
    manifestSha256: gcManifestSha,
    lockRoot: ws.lockRoot,
    now: () => now,
  });
  assert.equal(gcApply.mode, 'apply');
  assert.ok(gcApply.archived.some((a) => a.path === '00 수집함/2-classified.md'));
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/2-classified.md' }), null);

  // Restore archived public-inputs
  const gcRestore = await gcPublicInputs({
    config: ws.config,
    stateRoot: ws.stateRoot,
    restoreRunId: gcApply.run_id,
    lockRoot: ws.lockRoot,
    now: () => now,
  });
  assert.equal(gcRestore.mode, 'restore');
  assert.ok(gcRestore.restored.length >= 1);
  assert.ok(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/2-classified.md' }));

  // Test runNoteClassify clears matching public-input atomically, and pruneRetention conservatively cleans committed classified inputs
  const relCls = '00 수집함/manual-cls.md';
  const rawCls = `---\nsource: ${src}\ncreated: 2026-12-01\n---\nManual classify body\n`;
  await ws.writeNote(relCls, rawCls);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relCls, source: src, text: rawCls, now: () => now });
  const clsRes = await runNoteClassify({
    config: ws.config,
    stateRoot: ws.stateRoot,
    relativePath: relCls,
    primaryTopic: '개발 워크플로',
    apply: ws.apply,
  });
  assert.equal(clsRes.status, 'classified');
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relCls }), null);

  // Simulate leftover public-input from a committed classification transaction -> pruneRetention cleans it conservatively
  const relPrune = '00 수집함/prune-me.md';
  const beforePrune = `---\nsource: ${src}\ncreated: 2026-12-01\n---\nBefore prune\n`;
  const afterPrune = `---\nsource: ${src}\ncreated: 2026-12-01\nprimary_topic: 개발 워크플로\nsecondary_topics: []\nresource_form: 도구\ntaxonomy_version: subject-v2\n---\nBefore prune\n`;
  await ws.writeNote(relPrune, beforePrune);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPrune, source: src, text: beforePrune, now: () => now });
  await ws.apply({
    vaultRoot: ws.vault,
    stateRoot: ws.stateRoot,
    writes: new Map([[relPrune, afterPrune]]),
    expected: new Map([[relPrune, beforePrune]]),
  });
  assert.ok(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPrune }));
  await pruneRetention(ws.stateRoot, { vaultRoot: ws.vault, lockRoot: ws.lockRoot, now: () => now });
  assert.equal(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: relPrune }), null);
  // Active queued_ready note must NOT be pruned
  assert.ok(await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: '00 수집함/8a-ready.md' }));
});

test('Scenario 9: CLI routing for worker health, inbox audit, gc-inputs newer-publish protection, promote-plan, worker --once logs, and empty-owner lock staleness', async (t) => {
  const ws = await makeWorkspace(t);
  const now = new Date('2026-12-06T12:00:00.000Z');
  const src = 'https://public.example.com/cli-test';
  const rel = '00 수집함/cli-note.md';
  const text = `---\nsource: ${src}\ncreated: 2026-12-01\n---\nCLI note body\n`;
  await ws.writeNote(rel, text);
  const rec1 = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: rel, source: src, text, now: () => now });

  // Empty owner.json lock >= 10s must trigger p0 vault_lock_stale (empty_owner_over_10s)
  const vLockPath = await vaultLockPath(ws.vault, { lockRoot: ws.lockRoot });
  await mkdir(vLockPath, { recursive: true, mode: 0o700 });
  const oldLockDate = new Date(now.getTime() - 15_000);
  await utimes(vLockPath, oldLockDate, oldLockDate);

  const healthOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'worker', 'health', '--json'], {
    home: ws.root,
    write: (s) => healthOut.push(s),
    writeError: assert.fail,
    deps: {
      inspectWorkerHealth: (opts) => inspectWorkerHealth({
        ...opts,
        lockRoot: ws.lockRoot,
        now: () => now,
        serviceCheck: async () => ({ active: true, pid: process.pid, proof: 'live' }),
      }),
    },
  }), 0);
  const healthJson = JSON.parse(healthOut[0]);
  assert.equal(healthJson.schema, 'obsidian-automation.worker-health.v1');
  assert.equal(healthJson.vault_lock.stale, true);
  assert.equal(healthJson.vault_lock.stale_reason, 'empty_owner_over_10s');
  assert.equal(healthJson.severity, 'p0');
  await rm(vLockPath, { recursive: true, force: true });

  // inbox audit --json via CLI
  const auditOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'inbox', 'audit', '--json'], {
    home: ws.root,
    write: (s) => auditOut.push(s),
    writeError: assert.fail,
  }), 0);
  assert.equal(JSON.parse(auditOut[0]).by_state.queued_ready, 1);

  // worker --once writes extended log fields (attempts, error_class, quarantined, next_eligible_at, publish_id)
  const onceOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'worker', '--once'], {
    home: ws.root,
    write: (s) => onceOut.push(s),
    writeError: assert.fail,
    deps: {
      loadRuntime: async () => ws.config,
      process: (opts) => processNote({
        ...opts,
        fetchPublicInput: async () => { throw Object.assign(new Error('down'), { code: 'provider_http_503' }); },
        now: () => now,
      }),
    },
  }), 0);
  const onceParsed = JSON.parse(onceOut[0]).processed[0];
  assert.equal(onceParsed.attempts, 1);
  assert.equal(onceParsed.error_class, 'transient');
  assert.equal(onceParsed.publish_id, rec1.publish_id);

  const logFiles = await readdir(path.join(ws.stateRoot, 'logs'));
  const logged = (await readFile(path.join(ws.stateRoot, 'logs', logFiles[0]), 'utf8'))
    .trim().split('\n').map(JSON.parse)
    .find((entry) => entry.event === 'processed' && entry.path === rel);
  assert.equal(logged.attempts, 1);
  assert.equal(logged.error_class, 'transient');
  assert.equal(logged.quarantined, false);
  assert.equal(logged.publish_id, rec1.publish_id);
  assert.ok(logged.next_eligible_at);

  // worker gc-inputs --apply skips any entry whose publish_id changed since manifest creation,
  // and --restore skips any entry where a newer publish_id now exists
  const staleRel = '00 수집함/gc-race.md';
  const staleCls = `---\nsource: ${src}\nprimary_topic: 개발 워크플로\nsecondary_topics: []\nresource_form: 도구\ntaxonomy_version: subject-v2\n---\nstale\n`;
  await ws.writeNote(staleRel, staleCls);
  await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: staleRel, source: src, text: staleCls, now: () => now });
  const dryOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'worker', 'gc-inputs', '--dry-run', '--json'], {
    home: ws.root,
    write: (s) => dryOut.push(s),
    writeError: assert.fail,
    deps: { gcPublicInputs: (opts) => gcPublicInputs({ ...opts, lockRoot: ws.lockRoot, now: () => now }) },
  }), 0);
  const gcDryJson = JSON.parse(dryOut[0]);
  assert.equal(gcDryJson.candidates.length, 1);
  const manifestPath = path.join(ws.root, 'gc-race-manifest.json');
  const manifestRaw = JSON.stringify(gcDryJson, null, 2);
  await writeFile(manifestPath, manifestRaw, { mode: 0o600 });
  const manifestSha = sha256(manifestRaw);

  // Republish same path with a fresh publish_id before --apply runs -> must preserve newer publish_id!
  const newerRec = await queuePublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: staleRel, source: src, text: staleCls, now: () => now });
  const applyOut = [];
  assert.equal(await runCli([
    '--config-root', ws.stateRoot, 'worker', 'gc-inputs',
    '--apply', '--manifest', manifestPath, '--sha256', manifestSha, '--json',
  ], {
    home: ws.root,
    write: (s) => applyOut.push(s),
    writeError: assert.fail,
    deps: { gcPublicInputs: (opts) => gcPublicInputs({ ...opts, lockRoot: ws.lockRoot, now: () => now }) },
  }), 0);
  const applyJson = JSON.parse(applyOut[0]);
  assert.equal(applyJson.archived.length, 0);
  assert.equal(applyJson.skipped[0].reason, 'preserved_newer_publish_id');
  assert.equal((await readPublicInput({ config: ws.config, stateRoot: ws.stateRoot, relativePath: staleRel }))?.publish_id, newerRec.publish_id);

  // inbox promote-plan CLI routing (--output and --approve-draft)
  const draftFile = path.join(ws.root, 'cli-draft.json');
  const approvedFile = path.join(ws.root, 'cli-approved.json');
  const snap = [{ source: staleRel, refs: [], resolved: {} }];
  const planOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'inbox', 'promote-plan', '--path', staleRel, '--output', draftFile, '--json'], {
    home: ws.root,
    write: (s) => planOut.push(s),
    writeError: assert.fail,
    deps: {
      planInboxPromotion: (opts) => planInboxPromotion({ ...opts, capture: async () => snap, canvas: async () => [] }),
    },
  }), 0);
  assert.equal(JSON.parse(planOut[0]).draft.approved, false);

  const approveOut = [];
  assert.equal(await runCli(['--config-root', ws.stateRoot, 'inbox', 'promote-plan', '--approve-draft', draftFile, '--output', approvedFile, '--json'], {
    home: ws.root,
    write: (s) => approveOut.push(s),
    writeError: assert.fail,
    deps: {
      approveInboxPromotionDraft: (opts) => approveInboxPromotionDraft({ ...opts, capture: async () => snap, canvas: async () => [] }),
    },
  }), 0);
  assert.equal(JSON.parse(approveOut[0]).approved.approved, true);
});
