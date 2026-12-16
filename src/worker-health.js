import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';

import { captureCanvasPaths, captureLinkSnapshot, linkSnapshotHash } from './link-audit.js';
import { parseNote, validateNote } from './note.js';
import { checkWorkerActivation } from './note-update.js';
import { resolveSafeVaultPath } from './paths.js';
import {
  canonicalVaultRoot,
  entryKeyFor,
  isQueueablePublicSource,
  listVaultPublicInputs,
  parsePublicInputRecord,
  readPublicInput,
  vaultIdFor,
} from './public-input.js';
import { loadTaxonomy, validateSubjectFields } from './taxonomy.js';
import { vaultLockPath, withQueueLedgerLock, withVaultLock } from './vault-lock.js';
import { isEligibleNow, listVaultLedgerSummary } from './worker-ledger.js';

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const RUN_ID_PATTERN = /^[a-z0-9-]+$/iu;
const WINDOW_6H_MS = 6 * 60 * 60_000;
const WINDOW_24H_MS = 24 * 60 * 60_000;
const STALLED_THRESHOLD_MS = 120 * 60_000;
const EMPTY_LOCK_STALE_MS = 10_000;
const LIVE_PID_LOCK_STALE_MS = 900_000;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const fold = (value) => (typeof value === 'string' ? value.normalize('NFC').toLowerCase() : '');
const within = (value, root) => typeof root === 'string' && (value === root || value.startsWith(`${root}/`));

async function atomicWritePrivateJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function isClassifiedInPlace(data, taxonomy) {
  if (!data || typeof data !== 'object') return false;
  if (!['primary_topic', 'secondary_topics', 'resource_form', 'taxonomy_version'].every((key) => Object.hasOwn(data, key))) {
    return false;
  }
  try {
    validateSubjectFields({
      ...data,
      summary: typeof data.summary === 'string' && data.summary.trim() && !/[\r\n]/u.test(data.summary) ? data.summary : 'ok',
    }, taxonomy);
    return true;
  } catch {
    return false;
  }
}

function isExcludedByLocalOnlyConfig(config, relativePath) {
  const folded = fold(relativePath);
  return (config.local_only_folders ?? []).some((root) => within(folded, fold(root)));
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function auditInbox({
  config,
  stateRoot,
  taxonomy: suppliedTaxonomy,
  now = () => new Date(),
}) {
  const canonicalVault = await canonicalVaultRoot(config.vault_path);
  const vaultId = sha256(canonicalVault);
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const maxBytes = config.max_note_bytes ?? 102_400;

  const ledgerSummary = await listVaultLedgerSummary({ config, stateRoot, now: () => nowDate });
  const corruptEntries = ledgerSummary.corrupt_entries ?? {};
  const corruptStoreError = ledgerSummary.corrupt_quarantine_store_error === true;

  const auditErrors = [];
  const discoveredFiles = [];

  async function walkInbox(relativeDir, depth) {
    if (depth > 8) return;
    let absoluteDir;
    try {
      absoluteDir = await resolveSafeVaultPath(config.vault_path, relativeDir);
    } catch (error) {
      auditErrors.push({ path: relativeDir, code: error?.code ?? 'unsafe_path' });
      return;
    }
    let dirStat;
    try {
      dirStat = await lstat(absoluteDir);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      auditErrors.push({ path: relativeDir, code: error?.code ?? 'read_error' });
      return;
    }
    if (dirStat.isSymbolicLink()) {
      auditErrors.push({ path: relativeDir, code: 'symlink_not_supported' });
      return;
    }
    if (!dirStat.isDirectory()) return;

    let entries;
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true });
    } catch (error) {
      auditErrors.push({ path: relativeDir, code: error?.code ?? 'read_error' });
      return;
    }

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const childRelative = `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        auditErrors.push({ path: childRelative, code: 'symlink_not_supported' });
        continue;
      }
      if (entry.isDirectory()) {
        await walkInbox(childRelative, depth + 1);
        continue;
      }
      if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
        discoveredFiles.push({ relativePath: childRelative, absolutePath: path.join(absoluteDir, entry.name) });
      }
    }
  }

  await walkInbox(config.paths.inbox, 0);

  const byState = {
    intentional_local_only: 0,
    classified_in_place: 0,
    content_drift_orphan: 0,
    quarantined_poison_pill: 0,
    retrying_backoff: 0,
    mtime_drift_recoverable: 0,
    queued_ready: 0,
    missing_public_input: 0,
  };

  const items = [];
  for (const file of discoveredFiles) {
    const relativePath = file.relativePath;
    let info;
    try {
      info = await lstat(file.absolutePath);
    } catch (error) {
      auditErrors.push({ path: relativePath, code: error?.code ?? 'read_error' });
      continue;
    }
    if (info.isSymbolicLink()) {
      auditErrors.push({ path: relativePath, code: 'symlink_not_supported' });
      continue;
    }
    if (!info.isFile()) continue;
    if (info.size > maxBytes) {
      auditErrors.push({ path: relativePath, code: 'note_too_large' });
      continue;
    }

    let rawBytes;
    try {
      rawBytes = await readFile(file.absolutePath);
    } catch (error) {
      auditErrors.push({ path: relativePath, code: error?.code ?? 'read_error' });
      continue;
    }
    const text = rawBytes.toString('utf8');
    let note;
    try {
      note = parseNote(text);
    } catch (error) {
      auditErrors.push({ path: relativePath, code: error?.code ?? 'invalid_yaml' });
      continue;
    }

    const diskSha256 = sha256(rawBytes);
    const diskSize = info.size;
    const diskMtimeMs = info.mtimeMs;
    const excludedByLocalOnlyConfig = isExcludedByLocalOnlyConfig(config, relativePath);
    const record = await readPublicInput({ config, stateRoot, relativePath });
    const entryKey = await entryKeyFor(config.vault_path, relativePath);
    const inCorruptStore = Object.hasOwn(corruptEntries, entryKey);

    let eligibility = null;
    if (!corruptStoreError) {
      try {
        eligibility = await isEligibleNow({
          config,
          stateRoot,
          relativePath,
          sha256: diskSha256,
          publishId: record?.publish_id ?? null,
          now: () => nowDate,
          readOnly: true,
        });
      } catch (error) {
        if (error?.code !== 'ledger_quarantine_store_corrupt') throw error;
      }
    }
    const ledger = eligibility?.entry ?? null;
    const isRetryExpired = eligibility?.eligible === true && eligibility?.retry_ready === true;

    let state;
    const extra = {};

    // Mutually exclusive 8-state priority table (Pillar 4.6)
    if (note.data.local_only === true || note.data.classification_locked === true) {
      state = 'intentional_local_only';
      extra.reason = note.data.local_only === true ? 'local_only' : 'classification_locked';
    } else if (isClassifiedInPlace(note.data, taxonomy)) {
      state = 'classified_in_place';
      extra.has_stale_public_input = Boolean(record);
    } else if (record !== null && (diskSize !== record.size || diskSha256 !== record.sha256)) {
      state = 'content_drift_orphan';
    } else if (excludedByLocalOnlyConfig) {
      state = 'intentional_local_only';
      extra.reason = 'config_local_only_folders';
    } else if (
      inCorruptStore
      || eligibility?.reason === 'ledger_corrupt'
      || eligibility?.reason === 'quarantined'
    ) {
      state = 'quarantined_poison_pill';
      if (inCorruptStore || eligibility?.reason === 'ledger_corrupt') {
        extra.subreason = 'ledger_corrupt';
      }
    } else if (eligibility?.reason === 'retrying_backoff') {
      state = 'retrying_backoff';
    } else if (record !== null && diskSize === record.size && diskSha256 === record.sha256 && diskMtimeMs !== record.mtime_ms) {
      state = 'mtime_drift_recoverable';
      if (isRetryExpired) {
        extra.retry_ready = true;
        extra.prior_attempts = eligibility.prior_attempts;
      }
    } else if (record !== null && diskSize === record.size && diskSha256 === record.sha256 && diskMtimeMs === record.mtime_ms) {
      state = 'queued_ready';
      if (isRetryExpired) {
        extra.retry_ready = true;
        extra.prior_attempts = eligibility.prior_attempts;
      }
    } else {
      state = 'missing_public_input';
    }

    byState[state] += 1;
    items.push({
      path: relativePath,
      state,
      excluded_by_local_only_config: excludedByLocalOnlyConfig,
      sha256: diskSha256,
      size: diskSize,
      source: typeof note.data.source === 'string' ? note.data.source : null,
      publish_id: record?.publish_id ?? null,
      queued_at: record?.queued_at ?? null,
      ledger_status: ledger?.status ?? null,
      next_eligible_at: ledger?.next_eligible_at ?? null,
      attempts: ledger?.attempts ?? null,
      error_class: ledger?.error_class ?? null,
      last_error: ledger?.last_error ?? null,
      ...extra,
    });
  }

  return {
    observed_at: nowDate.toISOString(),
    vault_id: vaultId,
    inbox_root: config.paths.inbox,
    scanned: items.length + auditErrors.length,
    valid_notes: items.length,
    by_state: byState,
    stale_public_inputs_count: items.filter((item) => item.has_stale_public_input === true).length,
    retry_ready_count: items.filter((item) => item.retry_ready === true).length,
    audit_error_count: auditErrors.length,
    audit_errors: auditErrors,
    corrupt_quarantine_store_error: corruptStoreError,
    items,
  };
}

async function inspectVaultLock(vaultRoot, { lockRoot, nowMs, pidAlive }) {
  const lockPath = await vaultLockPath(vaultRoot, { lockRoot });
  let lockStat;
  try {
    lockStat = await stat(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { present: false, stale: false, stale_reason: null, pid: null, pid_alive: null, age_ms: null };
    }
    throw error;
  }

  let owner = null;
  try {
    const parsed = JSON.parse(await readFile(path.join(lockPath, 'owner.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) owner = parsed;
  } catch {
    owner = null;
  }

  const acquiredMs = owner?.acquired_at && Number.isFinite(Date.parse(owner.acquired_at))
    ? Date.parse(owner.acquired_at)
    : lockStat.mtimeMs;
  const ageMs = Math.max(0, nowMs - acquiredMs);

  if (!owner || !Number.isInteger(owner.pid)) {
    const stale = ageMs >= EMPTY_LOCK_STALE_MS;
    return {
      present: true,
      stale,
      stale_reason: stale ? 'empty_owner_over_10s' : null,
      pid: null,
      pid_alive: null,
      age_ms: ageMs,
    };
  }

  const alive = Boolean(pidAlive(owner.pid));
  if (!alive) {
    return {
      present: true,
      stale: true,
      stale_reason: 'dead_pid',
      pid: owner.pid,
      pid_alive: false,
      age_ms: ageMs,
    };
  }
  if (ageMs > LIVE_PID_LOCK_STALE_MS) {
    return {
      present: true,
      stale: true,
      stale_reason: 'live_pid_over_900s',
      pid: owner.pid,
      pid_alive: true,
      age_ms: ageMs,
    };
  }
  return {
    present: true,
    stale: false,
    stale_reason: null,
    pid: owner.pid,
    pid_alive: true,
    age_ms: ageMs,
  };
}

async function aggregateLogsWindow(stateRoot, nowMs) {
  const emptyWindow = () => ({
    classified: 0,
    classified_unique: 0,
    blocked: 0,
    rescheduled: 0,
    worker_error: 0,
    corrupt_lines: 0,
  });
  const win6 = emptyWindow();
  const win24 = emptyWindow();
  const unique6 = new Set();
  const unique24 = new Set();

  const start6 = nowMs - WINDOW_6H_MS;
  const start24 = nowMs - WINDOW_24H_MS;

  const dates = new Set([
    new Date(start24).toISOString().slice(0, 10),
    new Date(nowMs).toISOString().slice(0, 10),
  ]);
  const logsDir = path.join(stateRoot, 'logs');

  for (const dateStr of [...dates].sort()) {
    const filePath = path.join(logsDir, `${dateStr}.jsonl`);
    let raw;
    let fileStat;
    try {
      [raw, fileStat] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      win24.corrupt_lines += 1;
      continue;
    }

    const lines = raw.split(/\r?\n/u);
    const fileIn6h = fileStat.mtimeMs > start6 && fileStat.mtimeMs <= nowMs + 60_000;
    for (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        win24.corrupt_lines += 1;
        if (fileIn6h) win6.corrupt_lines += 1;
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        win24.corrupt_lines += 1;
        if (fileIn6h) win6.corrupt_lines += 1;
        continue;
      }
      const ts = Date.parse(record.timestamp);
      if (!Number.isFinite(ts)) {
        win24.corrupt_lines += 1;
        if (fileIn6h) win6.corrupt_lines += 1;
        continue;
      }
      if (ts <= start24 || ts > nowMs) continue;

      const applyTo = (win, uniq) => {
        if (record.event === 'worker_error') {
          win.worker_error += 1;
        } else if (record.event === 'processed') {
          if (record.status === 'classified') {
            win.classified += 1;
            uniq.add(`${record.path ?? ''}\0${record.transaction_id ?? ''}`);
          } else if (record.status === 'blocked') {
            win.blocked += 1;
          } else if (record.status === 'rescheduled') {
            win.rescheduled += 1;
          }
        }
      };

      applyTo(win24, unique24);
      if (ts > start6 && ts <= nowMs) {
        applyTo(win6, unique6);
      }
    }
  }

  win6.classified_unique = unique6.size;
  win24.classified_unique = unique24.size;
  return { window_6h: win6, window_24h: win24 };
}

export async function inspectWorkerHealth({
  config,
  stateRoot,
  home,
  lockRoot,
  now = () => new Date(),
  serviceCheck = checkWorkerActivation,
  pidAlive = defaultPidAlive,
  taxonomy: suppliedTaxonomy,
}) {
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const canonicalVault = await canonicalVaultRoot(config.vault_path);
  const vaultId = sha256(canonicalVault);

  const activationApproved = Boolean(config.activation_approved_at);
  let service;
  try {
    const activation = await serviceCheck({ vaultRoot: config.vault_path, config, stateRoot, home, now: nowMs });
    if (activation?.active) {
      service = {
        activation_approved: activationApproved,
        loaded: true,
        participant_state: activation.proof ?? 'live',
        pid: activation.pid ?? null,
      };
    } else {
      service = {
        activation_approved: activationApproved,
        loaded: false,
        participant_state: 'not_loaded',
        pid: null,
      };
    }
  } catch (error) {
    const code = error?.code;
    if (code === 'unprotected_writer') {
      service = {
        activation_approved: activationApproved,
        loaded: true,
        participant_state: 'unprotected_writer',
        pid: null,
      };
    } else {
      service = {
        activation_approved: activationApproved,
        loaded: null,
        participant_state: 'worker_state_unknown',
        pid: null,
      };
    }
  }

  const [vaultLock, audit, ledgerSummary, publicInputs, logsWindow] = await Promise.all([
    inspectVaultLock(config.vault_path, { lockRoot, nowMs, pidAlive }),
    auditInbox({ config, stateRoot, taxonomy: suppliedTaxonomy, now: () => nowDate }),
    listVaultLedgerSummary({ config, stateRoot, now: () => nowDate }),
    listVaultPublicInputs({ config, stateRoot }),
    aggregateLogsWindow(stateRoot, nowMs),
  ]);

  const inputByPath = new Map(publicInputs.map((item) => [item.record.path, item]));
  const auditByPath = new Map(audit.items.map((item) => [item.path, item]));

  let oldestQueuedMs = null;
  let orphanPublicInputsCount = 0;
  for (const item of publicInputs) {
    const queuedMs = item.record.queued_at && Number.isFinite(Date.parse(item.record.queued_at))
      ? Date.parse(item.record.queued_at)
      : item.mtimeMs;
    if (oldestQueuedMs === null || queuedMs < oldestQueuedMs) oldestQueuedMs = queuedMs;

    const audited = auditByPath.get(item.record.path);
    if (audited) {
      if (audited.state === 'classified_in_place' || audited.state === 'content_drift_orphan') {
        orphanPublicInputsCount += 1;
      }
    } else {
      try {
        const target = await resolveSafeVaultPath(config.vault_path, item.record.path);
        const info = await stat(target);
        if (!info.isFile()) orphanPublicInputsCount += 1;
      } catch {
        orphanPublicInputsCount += 1;
      }
    }
  }

  const readyItems = audit.items.filter((item) => (
    item.state === 'queued_ready' || item.state === 'mtime_drift_recoverable'
  ));
  const stalledItems = readyItems.filter((item) => {
    let readySinceMs = null;
    if (item.retry_ready && item.next_eligible_at && Number.isFinite(Date.parse(item.next_eligible_at))) {
      readySinceMs = Date.parse(item.next_eligible_at);
    } else if (item.queued_at && Number.isFinite(Date.parse(item.queued_at))) {
      readySinceMs = Date.parse(item.queued_at);
    } else {
      const inputEntry = inputByPath.get(item.path);
      if (inputEntry) readySinceMs = inputEntry.mtimeMs;
    }
    return readySinceMs !== null && (nowMs - readySinceMs) > STALLED_THRESHOLD_MS;
  });

  const queue = {
    total_public_inputs: publicInputs.length,
    ready_count: readyItems.length,
    retry_ready_count: audit.retry_ready_count,
    stalled_over_120m_count: stalledItems.length,
    oldest_queued_at: oldestQueuedMs !== null ? new Date(oldestQueuedMs).toISOString() : null,
    orphan_public_inputs_count: orphanPublicInputsCount,
  };

  const ledger = {
    retrying_backoff_count: ledgerSummary.retrying_backoff_count,
    quarantined_count: ledgerSummary.quarantined_count,
    corrupt_quarantine_count: ledgerSummary.corrupt_quarantine_count,
  };

  const reasons = [];
  const p0p1Tuples = [];
  const addReason = (severity, code, targets, revisionForTarget = () => '') => {
    const sortedTargets = [...targets].sort();
    reasons.push({ severity, code, count: sortedTargets.length, targets: sortedTargets });
    if (severity === 'p0' || severity === 'p1') {
      for (const target of sortedTargets) {
        p0p1Tuples.push([severity, code, target, revisionForTarget(target) ?? '']);
      }
    }
  };

  // P0 checks
  if (activationApproved && service.loaded === false) {
    addReason('p0', 'service_down', [vaultId]);
  }
  if (service.participant_state === 'worker_state_unknown') {
    addReason('p0', 'worker_state_unknown', [vaultId]);
  }
  if (service.participant_state === 'unprotected_writer') {
    addReason('p0', 'unprotected_writer', [vaultId]);
  }
  if (vaultLock.stale) {
    addReason('p0', 'vault_lock_stale', [vaultLock.stale_reason ?? 'stale'], () => String(vaultLock.pid ?? 'none'));
  }
  if (audit.corrupt_quarantine_store_error || ledgerSummary.corrupt_quarantine_store_error) {
    addReason('p0', 'ledger_quarantine_store_corrupt', [vaultId]);
  }
  if (logsWindow.window_6h.worker_error >= 1) {
    addReason('p0', 'worker_error', ['logs_window_6h'], () => String(logsWindow.window_6h.worker_error));
  }

  // P1 checks
  if (audit.audit_error_count > 0) {
    const errByPath = new Map(audit.audit_errors.map((e) => [e.path, e.code]));
    addReason('p1', 'inbox_audit_errors', audit.audit_errors.map((e) => e.path), (p) => errByPath.get(p) ?? '');
  }
  if (ledger.corrupt_quarantine_count > 0) {
    const corruptTargets = Object.values(ledgerSummary.corrupt_entries ?? {}).map((e) => e.path);
    const fallbackTargets = corruptTargets.length
      ? corruptTargets
      : audit.items.filter((i) => i.subreason === 'ledger_corrupt').map((i) => i.path);
    addReason('p1', 'corrupt_quarantine', fallbackTargets.length ? fallbackTargets : [vaultId], () => 'ledger_corrupt');
  }
  if (logsWindow.window_24h.corrupt_lines > 0) {
    addReason('p1', 'log_jsonl_corrupt', ['logs_window_24h'], () => String(logsWindow.window_24h.corrupt_lines));
  }
  if (stalledItems.length > 0) {
    addReason('p1', 'queue_stalled', stalledItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }
  const quarantinedItems = audit.items.filter((i) => i.state === 'quarantined_poison_pill' && i.subreason !== 'ledger_corrupt');
  if (quarantinedItems.length > 0) {
    addReason('p1', 'quarantined_poison_pill', quarantinedItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }
  const driftItems = audit.items.filter((i) => i.state === 'content_drift_orphan');
  if (driftItems.length > 0) {
    addReason('p1', 'content_drift_orphan', driftItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }
  const missingItems = audit.items.filter((i) => i.state === 'missing_public_input');
  if (missingItems.length > 0) {
    addReason('p1', 'missing_public_input', missingItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }

  // P2 checks
  const staleInputItems = audit.items.filter((i) => i.has_stale_public_input === true);
  if (staleInputItems.length > 0) {
    addReason('p2', 'stale_public_inputs', staleInputItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }
  const mtimeDriftItems = audit.items.filter((i) => i.state === 'mtime_drift_recoverable');
  if (mtimeDriftItems.length > 0) {
    addReason('p2', 'mtime_drift_recoverable', mtimeDriftItems.map((i) => i.path), (p) => auditByPath.get(p)?.sha256 ?? '');
  }

  const rank = { healthy: 0, p2: 1, p1: 2, p0: 3 };
  let severity = 'healthy';
  for (const reason of reasons) {
    if (rank[reason.severity] > rank[severity]) severity = reason.severity;
  }

  p0p1Tuples.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const anomalySetHash = sha256(JSON.stringify(p0p1Tuples));

  return {
    schema: 'obsidian-automation.worker-health.v1',
    observed_at: nowDate.toISOString(),
    vault: {
      name: config.vault_name,
      path: canonicalVault,
      vault_id: vaultId,
    },
    severity,
    reasons,
    anomaly_set_hash: anomalySetHash,
    service,
    vault_lock: vaultLock,
    queue,
    ledger,
    inbox_summary: {
      scanned: audit.scanned,
      by_state: audit.by_state,
      audit_error_count: audit.audit_error_count,
    },
    logs_window: logsWindow,
  };
}

async function readVerifiedGcManifest(manifestPath, expectedSha256) {
  if (!SHA256_HEX.test(expectedSha256 ?? '')) throw fail('manifest_hash_required');
  const info = await lstat(manifestPath);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw fail('manifest_permissions');
  const bytes = await readFile(manifestPath);
  if (sha256(bytes) !== expectedSha256) throw fail('manifest_stale');
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw fail('manifest_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.candidates)) {
    throw fail('manifest_invalid');
  }
  return parsed;
}

async function classifyGcStaleReason({ config, record, taxonomy }) {
  let targetPath;
  try {
    targetPath = await resolveSafeVaultPath(config.vault_path, record.path);
  } catch {
    return 'invalid_path';
  }
  let text = null;
  try {
    text = await readFile(targetPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing_file';
    return null;
  }
  try {
    const note = parseNote(text);
    if (
      note.data.local_only === true
      || note.data.classification_locked === true
      || isExcludedByLocalOnlyConfig(config, record.path)
    ) {
      return 'intentional_local_only';
    }
    if (isClassifiedInPlace(note.data, taxonomy)) {
      return 'classified_in_place';
    }
  } catch {
    // Conservative: do not GC unreadable/invalid YAML notes automatically.
    return null;
  }
  return null;
}

async function linkOrCopyFileNoOverwrite(src, dst, { linkImpl = link, openImpl = open, unlinkImpl = unlink } = {}) {
  try {
    await linkImpl(src, dst);
    return 'linked';
  } catch (error) {
    if (error.code === 'EEXIST') return 'exists';
    if (error.code === 'EXDEV') {
      const bytes = await readFile(src);
      const tempDst = path.join(path.dirname(dst), `.${path.basename(dst)}.${randomUUID()}.restore.tmp`);
      let handle = null;
      try {
        handle = await openImpl(tempDst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        await handle.writeFile(bytes);
        await handle.sync();
        await handle.close();
        handle = null;
        try {
          await linkImpl(tempDst, dst);
          return 'copied';
        } catch (linkError) {
          if (linkError.code === 'EEXIST') return 'exists';
          throw linkError;
        }
      } finally {
        if (handle) await handle.close().catch(() => {});
        await unlinkImpl(tempDst).catch(() => {});
      }
    }
    throw error;
  }
}

async function isInterruptedSameRestore({ src, dst, vaultId, canonicalRoot, fileName, knownEntry }) {
  if (!knownEntry) return false;
  try {
    const [srcInfo, dstInfo] = await Promise.all([lstat(src), lstat(dst)]);
    if (dstInfo.isSymbolicLink() || !dstInfo.isFile()) return false;
    if (!srcInfo.isSymbolicLink() && srcInfo.isFile() && srcInfo.dev === dstInfo.dev && srcInfo.ino === dstInfo.ino) {
      return true;
    }
    const raw = JSON.parse(await readFile(dst, 'utf8'));
    const parsed = parsePublicInputRecord(raw, {
      canonicalRoot,
      vaultId,
      fileName,
      relativePath: knownEntry.path,
    });
    return Boolean(
      parsed
      && parsed.vault_id === vaultId
      && parsed.publish_id === knownEntry.publish_id
      && (knownEntry.sha256 == null || parsed.sha256 === knownEntry.sha256),
    );
  } catch {
    return false;
  }
}

async function validateManifestEntryList({ config, entries }) {
  const byFileName = new Map();
  for (const entry of entries) {
    if (
      !entry
      || typeof entry !== 'object'
      || Array.isArray(entry)
      || typeof entry.file_name !== 'string'
      || !/^[a-f0-9]{64}\.json$/u.test(entry.file_name)
      || typeof entry.path !== 'string'
      || !entry.path
      || typeof entry.publish_id !== 'string'
      || !entry.publish_id
      || byFileName.has(entry.file_name)
    ) {
      throw fail('archive_manifest_invalid');
    }
    const expectedFileName = `${await entryKeyFor(config.vault_path, entry.path)}.json`;
    if (entry.file_name !== expectedFileName) {
      throw fail('archive_manifest_invalid');
    }
    byFileName.set(entry.file_name, entry);
  }
  return byFileName;
}

async function readAndValidateRestoreArchive({ config, archiveDir, canonicalRoot, vaultId }) {
  let names;
  try {
    names = await readdir(archiveDir);
  } catch (error) {
    if (error.code === 'ENOENT') throw fail('archive_not_found');
    throw error;
  }

  const manifestFile = path.join(archiveDir, 'gc-manifest.json');
  let archiveManifest;
  try {
    const info = await lstat(manifestFile);
    if (!info.isFile() || info.isSymbolicLink()) throw fail('archive_manifest_invalid');
    archiveManifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch (error) {
    if (error?.code === 'archive_manifest_invalid') throw error;
    throw fail('archive_manifest_invalid');
  }

  if (
    !archiveManifest
    || typeof archiveManifest !== 'object'
    || Array.isArray(archiveManifest)
    || typeof archiveManifest.vault_id !== 'string'
    || !SHA256_HEX.test(archiveManifest.vault_id)
    || !Array.isArray(archiveManifest.archived)
  ) {
    throw fail('archive_manifest_invalid');
  }
  if (archiveManifest.vault_id !== vaultId) {
    throw fail('archive_vault_mismatch');
  }

  const isV1 = archiveManifest.version === undefined || archiveManifest.version === 1;
  const isV2 = archiveManifest.version === 2;
  if (!isV1 && !isV2) {
    throw fail('archive_manifest_invalid');
  }

  let knownEntries;
  if (isV2) {
    if (
      !['in_progress', 'completed'].includes(archiveManifest.status)
      || !Array.isArray(archiveManifest.planned)
      || !Array.isArray(archiveManifest.restored)
    ) {
      throw fail('archive_manifest_invalid');
    }
    knownEntries = archiveManifest.planned;
  } else {
    if (archiveManifest.restored !== undefined && !Array.isArray(archiveManifest.restored)) {
      throw fail('archive_manifest_invalid');
    }
    knownEntries = archiveManifest.archived;
  }

  const knownByFileName = await validateManifestEntryList({ config, entries: knownEntries });

  const archivedFileSet = new Set();
  if (isV2) {
    const archivedByFileName = await validateManifestEntryList({ config, entries: archiveManifest.archived });
    for (const [fileName, entry] of archivedByFileName) {
      const planned = knownByFileName.get(fileName);
      if (
        !planned
        || planned.path !== entry.path
        || planned.publish_id !== entry.publish_id
        || (planned.sha256 != null && entry.sha256 !== planned.sha256)
      ) {
        throw fail('archive_manifest_invalid');
      }
      archivedFileSet.add(fileName);
    }
  } else {
    for (const fileName of knownByFileName.keys()) {
      archivedFileSet.add(fileName);
    }
  }

  const restoredSet = new Set();
  for (const fileName of archiveManifest.restored ?? []) {
    if (
      typeof fileName !== 'string'
      || !/^[a-f0-9]{64}\.json$/u.test(fileName)
      || !knownByFileName.has(fileName)
      || restoredSet.has(fileName)
    ) {
      throw fail('archive_manifest_invalid');
    }
    restoredSet.add(fileName);
  }

  const actualJsonFiles = names
    .filter((name) => name.endsWith('.json') && name !== 'gc-manifest.json')
    .sort();
  const actualJsonFileSet = new Set(actualJsonFiles);

  // Inspect every JSON file in archiveDir (including orphans) before moving anything.
  for (const fileName of actualJsonFiles) {
    const src = path.join(archiveDir, fileName);
    let raw;
    try {
      const info = await lstat(src);
      if (!info.isFile() || info.isSymbolicLink()) throw fail('archive_manifest_invalid');
      raw = JSON.parse(await readFile(src, 'utf8'));
    } catch (error) {
      if (error?.code === 'archive_manifest_invalid') throw error;
      throw fail('archive_manifest_invalid');
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.vault_id != null && raw.vault_id !== vaultId) {
      throw fail('archive_vault_mismatch');
    }
    const manifestEntry = knownByFileName.get(fileName);
    if (!manifestEntry) {
      throw fail('archive_manifest_invalid');
    }
    const parsed = parsePublicInputRecord(raw, {
      canonicalRoot,
      vaultId,
      fileName,
      relativePath: manifestEntry.path,
    });
    if (!parsed) {
      throw fail('archive_manifest_invalid');
    }
    if (parsed.vault_id !== vaultId) {
      throw fail('archive_vault_mismatch');
    }
    if (parsed.publish_id !== manifestEntry.publish_id) {
      throw fail('archive_manifest_invalid');
    }
    if (manifestEntry.sha256 != null && parsed.sha256 !== manifestEntry.sha256) {
      throw fail('archive_manifest_invalid');
    }
  }

  // Reverse integrity check: every planned/archived entry absent from archiveDir
  // must either be already recorded as restored or an unmoved item from an in_progress v2 GC run.
  for (const fileName of knownByFileName.keys()) {
    if (actualJsonFileSet.has(fileName)) continue;
    if (restoredSet.has(fileName)) continue;
    if (isV2 && archiveManifest.status === 'in_progress' && !archivedFileSet.has(fileName)) continue;
    throw fail('archive_manifest_invalid');
  }

  return { actualJsonFiles, archiveManifest, manifestFile, restoredSet, knownByFileName };
}

export async function gcPublicInputs({
  config,
  stateRoot,
  apply = false,
  manifestPath = null,
  manifestSha256 = null,
  restoreRunId = null,
  lockRoot,
  now = () => new Date(),
  taxonomy: suppliedTaxonomy,
  renameImpl = rename,
  writeArchiveManifestImpl = atomicWritePrivateJson,
  linkImpl = link,
  openImpl = open,
}) {
  const canonicalRoot = await canonicalVaultRoot(config.vault_path);
  const vaultId = sha256(canonicalRoot);

  // Read-only --dry-run runs without creating vault or queue-ledger locks.
  if (!apply && restoreRunId === null) {
    const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
    const inputs = await listVaultPublicInputs({ config, stateRoot });
    const candidates = [];
    for (const item of inputs) {
      const rec = item.record;
      const reason = await classifyGcStaleReason({ config, record: rec, taxonomy });
      if (reason) {
        candidates.push({
          file_name: item.fileName,
          path: rec.path,
          publish_id: rec.publish_id,
          sha256: rec.sha256,
          reason,
        });
      }
    }
    return {
      mode: 'dry-run',
      snapshot: true,
      vault_id: vaultId,
      scanned: inputs.length,
      count: candidates.length,
      candidates,
    };
  }

  return withVaultLock(config.vault_path, { lockRoot, purpose: 'worker-gc-inputs' }, () => (
    withQueueLedgerLock(stateRoot, config.vault_path, { purpose: 'worker-gc-inputs' }, async () => {
      if (restoreRunId !== null) {
        if (typeof restoreRunId !== 'string' || !RUN_ID_PATTERN.test(restoreRunId)) {
          throw fail('invalid_run_id');
        }
        const archiveDir = path.join(stateRoot, 'public-inputs-archive', restoreRunId);
        const {
          actualJsonFiles,
          archiveManifest,
          manifestFile,
          restoredSet,
          knownByFileName,
        } = await readAndValidateRestoreArchive({
          config,
          archiveDir,
          canonicalRoot,
          vaultId,
        });
        const inputsDir = path.join(stateRoot, 'public-inputs');
        await mkdir(inputsDir, { recursive: true, mode: 0o700 });
        const restored = [];
        const skipped = [];
        for (const name of actualJsonFiles) {
          const src = path.join(archiveDir, name);
          if (restoredSet.has(name)) {
            await unlink(src).catch((error) => {
              if (error.code !== 'ENOENT') throw error;
            });
            continue;
          }
          const dst = path.join(inputsDir, name);
          const placement = await linkOrCopyFileNoOverwrite(src, dst, { linkImpl, openImpl });
          if (placement === 'exists') {
            const sameRestore = await isInterruptedSameRestore({
              src,
              dst,
              vaultId,
              canonicalRoot,
              fileName: name,
              knownEntry: knownByFileName.get(name),
            });
            if (!sameRestore) {
              skipped.push({ file_name: name, reason: 'existing_publish_id_present' });
              continue;
            }
          }
          restoredSet.add(name);
          archiveManifest.restored = Array.from(restoredSet);
          await writeArchiveManifestImpl(manifestFile, archiveManifest);
          await unlink(src);
          restored.push({ file_name: name });
        }
        return { mode: 'restore', vault_id: vaultId, run_id: restoreRunId, restored, skipped };
      }

      if (!manifestPath || !manifestSha256) throw fail('manifest_required');
      const manifest = await readVerifiedGcManifest(manifestPath, manifestSha256);
      if (manifest.vault_id !== vaultId) throw fail('manifest_vault_mismatch');
      const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();

      const runId = `${now().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`;
      const archiveDir = path.join(stateRoot, 'public-inputs-archive', runId);
      const inputsDir = path.join(stateRoot, 'public-inputs');
      const eligibleToArchive = [];
      const seenFileNames = new Set();
      const archived = [];
      const skipped = [];

      for (const candidate of manifest.candidates) {
        if (
          !candidate
          || typeof candidate.file_name !== 'string'
          || !/^[a-f0-9]{64}\.json$/u.test(candidate.file_name)
          || typeof candidate.path !== 'string'
          || !candidate.path
          || typeof candidate.publish_id !== 'string'
          || !candidate.publish_id
          || typeof candidate.reason !== 'string'
          || !candidate.reason
        ) {
          skipped.push({ file_name: candidate?.file_name ?? null, reason: 'invalid_candidate' });
          continue;
        }
        const expectedFileName = `${await entryKeyFor(config.vault_path, candidate.path)}.json`;
        if (candidate.file_name !== expectedFileName) {
          skipped.push({
            file_name: candidate.file_name,
            path: candidate.path,
            reason: 'manifest_file_name_mismatch',
          });
          continue;
        }
        if (seenFileNames.has(expectedFileName)) {
          skipped.push({
            file_name: expectedFileName,
            path: candidate.path,
            reason: 'duplicate_candidate',
          });
          continue;
        }
        const current = await readPublicInput({ config, stateRoot, relativePath: candidate.path });
        if (!current) {
          skipped.push({ file_name: expectedFileName, path: candidate.path, reason: 'already_absent' });
          continue;
        }
        if (current.publish_id !== candidate.publish_id || current.sha256 !== candidate.sha256) {
          skipped.push({
            file_name: expectedFileName,
            path: candidate.path,
            reason: 'preserved_newer_publish_id',
            current_publish_id: current.publish_id,
          });
          continue;
        }
        const currentReason = await classifyGcStaleReason({ config, record: current, taxonomy });
        if (currentReason === null) {
          skipped.push({
            file_name: expectedFileName,
            path: candidate.path,
            reason: 'no_longer_stale',
          });
          continue;
        }
        if (currentReason !== candidate.reason) {
          skipped.push({
            file_name: expectedFileName,
            path: candidate.path,
            reason: 'stale_reason_changed',
            current_reason: currentReason,
          });
          continue;
        }
        seenFileNames.add(expectedFileName);
        eligibleToArchive.push({
          file_name: expectedFileName,
          path: candidate.path,
          publish_id: candidate.publish_id,
          sha256: candidate.sha256,
          reason: currentReason,
        });
      }

      if (eligibleToArchive.length > 0) {
        await mkdir(archiveDir, { recursive: true, mode: 0o700 });
        const manifestFile = path.join(archiveDir, 'gc-manifest.json');
        const archivedAt = now().toISOString();
        const writeArchiveManifest = async (status) => {
          await writeArchiveManifestImpl(manifestFile, {
            version: 2,
            run_id: runId,
            vault_id: vaultId,
            status,
            archived_at: archivedAt,
            manifest_sha256: manifestSha256,
            planned: eligibleToArchive,
            archived: [...archived],
            restored: [],
          });
        };
        try {
          // Write-Ahead intent manifest BEFORE moving any queue file.
          await writeArchiveManifest('in_progress');
          for (const item of eligibleToArchive) {
            await renameImpl(
              path.join(inputsDir, item.file_name),
              path.join(archiveDir, item.file_name),
            );
            archived.push(item);
            await writeArchiveManifest('in_progress');
          }
          await writeArchiveManifest('completed');
        } catch (error) {
          if (error && typeof error === 'object') {
            error.run_id = runId;
            error.archive_dir = archiveDir;
          }
          throw error;
        }
      }

      return {
        mode: 'apply',
        vault_id: vaultId,
        run_id: archived.length > 0 ? runId : null,
        archive_dir: archived.length > 0 ? archiveDir : null,
        archived,
        skipped,
      };
    })
  ));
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

async function loadCanvases(config, canvasPaths) {
  const canvases = [];
  for (const canvasPath of canvasPaths) {
    const bytes = await readFile(await resolveSafeVaultPath(config.vault_path, canvasPath));
    let data;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw fail('canvas_audit_ambiguous');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('canvas_audit_ambiguous');
    const nodes = data.nodes ?? [];
    const edges = data.edges ?? [];
    if (!Array.isArray(nodes) || !Array.isArray(edges)) throw fail('canvas_audit_ambiguous');
    canvases.push({ path: canvasPath, data });
  }
  return canvases;
}

function noteCanvasNeedles(relativePath, noteData) {
  const aliases = noteData.aliases ?? [];
  if (!Array.isArray(aliases) && typeof aliases !== 'string') throw fail('canvas_audit_ambiguous');
  const names = [path.posix.basename(relativePath, '.md'), ...(Array.isArray(aliases) ? aliases : [aliases])];
  if (names.some((name) => typeof name !== 'string' || !name.trim())) throw fail('canvas_audit_ambiguous');
  return names.map((name) => name.normalize('NFC').toUpperCase());
}

function isProtectedBacklinkPath(config, sourcePath) {
  const folded = fold(sourcePath);
  return (
    !sourcePath.startsWith(`${config.paths.notes}/`)
    || within(folded, fold(config.paths.review))
    || (config.local_only_folders ?? []).some((root) => within(folded, fold(root)))
  );
}

async function destinationExistsCaseInsensitive(config, destination) {
  const target = await resolveSafeVaultPath(config.vault_path, destination);
  const directory = path.dirname(target);
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  const base = path.basename(target).normalize('NFC');
  return entries.some((name) => collator.compare(name.normalize('NFC'), base) === 0);
}

function makePromotionId(relativePath, index) {
  const digest = sha256(relativePath).slice(0, 12);
  return `promote_${index + 1}_${digest}`;
}

export async function planInboxPromotion({
  config,
  stateRoot,
  paths = null,
  outputPath = null,
  capture = captureLinkSnapshot,
  canvas = captureCanvasPaths,
  taxonomy: suppliedTaxonomy,
  now = () => new Date(),
}) {
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  const snapshot = await capture({ vaultName: config.vault_name });
  const linkSnapshotSha256 = linkSnapshotHash(snapshot);
  const canvasPaths = await canvas({ vaultName: config.vault_name });
  const canvases = await loadCanvases(config, canvasPaths);

  let candidatePaths;
  if (Array.isArray(paths) && paths.length > 0) {
    candidatePaths = [...new Set(paths)].sort();
  } else {
    const audit = await auditInbox({ config, stateRoot, taxonomy, now });
    candidatePaths = audit.items
      .filter((item) => item.state === 'classified_in_place' && !item.excluded_by_local_only_config)
      .map((item) => item.path)
      .sort();
  }

  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  const plannedDestinations = [];
  const entries = [];
  const skipped = [];

  for (const relativePath of candidatePaths) {
    if (!within(relativePath, config.paths.inbox) || isExcludedByLocalOnlyConfig(config, relativePath)) {
      skipped.push({ path: relativePath, reason: 'excluded_scope' });
      continue;
    }
    let rawBytes;
    try {
      rawBytes = await readFile(await resolveSafeVaultPath(config.vault_path, relativePath));
    } catch {
      skipped.push({ path: relativePath, reason: 'unreadable_note' });
      continue;
    }
    const text = rawBytes.toString('utf8');
    let note;
    try {
      note = validateNote(text, { maxBytes: config.max_note_bytes });
    } catch (error) {
      skipped.push({ path: relativePath, reason: error?.code ?? 'invalid_note' });
      continue;
    }
    if (
      (Object.hasOwn(note.data, 'classification_locked') && note.data.classification_locked !== false)
      || (Object.hasOwn(note.data, 'local_only') && note.data.local_only !== false)
    ) {
      skipped.push({ path: relativePath, reason: 'protected_note' });
      continue;
    }
    if (!isClassifiedInPlace(note.data, taxonomy)) {
      skipped.push({ path: relativePath, reason: 'not_classified_in_place' });
      continue;
    }

    const summary = (typeof note.data.summary === 'string' && note.data.summary.trim() && !/[\r\n]/u.test(note.data.summary.trim()))
      ? note.data.summary.trim()
      : (typeof note.data.title === 'string' && note.data.title.trim() && !/[\r\n]/u.test(note.data.title.trim()))
        ? note.data.title.trim()
        : path.posix.basename(relativePath, '.md');

    const destination = `${config.paths.notes}/${note.data.primary_topic}/${path.posix.basename(relativePath)}`;
    if (
      plannedDestinations.some((other) => collator.compare(other, destination.normalize('NFC')) === 0)
      || await destinationExistsCaseInsensitive(config, destination)
    ) {
      skipped.push({ path: relativePath, destination, reason: 'destination_exists' });
      continue;
    }

    const needles = noteCanvasNeedles(relativePath, note.data);
    if (canvases.some(({ data }) => canvasMayReference(data, needles))) {
      skipped.push({ path: relativePath, destination, reason: 'canvas_reference_blocked' });
      continue;
    }

    const affected = snapshot.filter((row) => row.source !== relativePath && row.refs.some((ref) => ref.target === relativePath));
    const authorizedBacklinks = [];
    let backlinkBlocked = false;
    for (const row of affected) {
      if (isProtectedBacklinkPath(config, row.source)) {
        backlinkBlocked = true;
        break;
      }
      const backlinkBytes = await readFile(await resolveSafeVaultPath(config.vault_path, row.source));
      const backlinkNote = parseNote(backlinkBytes.toString('utf8'));
      if (
        (Object.hasOwn(backlinkNote.data, 'classification_locked') && backlinkNote.data.classification_locked !== false)
        || (Object.hasOwn(backlinkNote.data, 'local_only') && backlinkNote.data.local_only !== false)
      ) {
        backlinkBlocked = true;
        break;
      }
      authorizedBacklinks.push({
        path: row.source,
        sha256: sha256(backlinkBytes),
        scope: 'managed',
        locked: false,
        local_only: false,
      });
    }
    if (backlinkBlocked) {
      skipped.push({ path: relativePath, destination, reason: 'unauthorized_backlink' });
      continue;
    }

    const sourceSha256 = sha256(rawBytes);
    const hasPublicSource = typeof note.data.source === 'string' && isQueueablePublicSource(note.data.source);
    const authorization = {
      policy: hasPublicSource ? 'public_source_only' : 'approved_guarded_note',
      sha256: sourceSha256,
      ...(typeof note.data.source === 'string' ? { source: note.data.source } : {}),
      locked: false,
      local_only: false,
      scope: 'managed',
    };

    plannedDestinations.push(destination.normalize('NFC'));
    entries.push({
      id: makePromotionId(relativePath, entries.length),
      decision: 'apply',
      path: relativePath,
      destination,
      taxonomy_revision: taxonomy.taxonomy_revision,
      source_sha256: sourceSha256,
      link_snapshot_sha256: linkSnapshotSha256,
      classification: {
        primary_topic: note.data.primary_topic,
        secondary_topics: note.data.secondary_topics,
        resource_form: note.data.resource_form ?? null,
        summary,
      },
      authorization,
      authorized_backlinks: authorizedBacklinks,
    });
  }

  const draft = {
    approved: false,
    taxonomy_revision: taxonomy.taxonomy_revision,
    entries,
  };
  const serialized = `${JSON.stringify(draft, null, 2)}\n`;
  const draftSha256 = sha256(serialized);
  if (outputPath) {
    await atomicWritePrivateJson(outputPath, draft);
  }
  return {
    draft,
    draft_sha256: draftSha256,
    ...(outputPath ? { output_path: outputPath } : {}),
    skipped,
  };
}

export async function approveInboxPromotionDraft({
  config,
  draftPath,
  outputPath = null,
  capture = captureLinkSnapshot,
  canvas = captureCanvasPaths,
  taxonomy: suppliedTaxonomy,
}) {
  const info = await lstat(draftPath);
  if (!info.isFile() || info.isSymbolicLink()) throw fail('invalid_promotion_draft');
  let draft;
  try {
    draft = JSON.parse(await readFile(draftPath, 'utf8'));
  } catch {
    throw fail('invalid_promotion_draft');
  }
  const taxonomy = suppliedTaxonomy ?? await loadTaxonomy();
  if (
    !draft
    || typeof draft !== 'object'
    || Array.isArray(draft)
    || draft.approved !== false
    || draft.taxonomy_revision !== taxonomy.taxonomy_revision
    || !Array.isArray(draft.entries)
    || draft.entries.length === 0
  ) {
    throw fail('invalid_promotion_draft');
  }

  const snapshot = await capture({ vaultName: config.vault_name });
  const freshLinkSnapshotSha256 = linkSnapshotHash(snapshot);
  const canvasPaths = await canvas({ vaultName: config.vault_name });
  const canvases = await loadCanvases(config, canvasPaths);
  const collator = new Intl.Collator('und', { usage: 'search', sensitivity: 'base' });
  const seenDestinations = [];
  const refreshedEntries = [];

  for (const entry of draft.entries) {
    if (
      !entry
      || typeof entry !== 'object'
      || entry.decision !== 'apply'
      || entry.taxonomy_revision !== taxonomy.taxonomy_revision
      || typeof entry.path !== 'string'
      || typeof entry.destination !== 'string'
      || !SHA256_HEX.test(entry.source_sha256 ?? '')
      || entry.authorization?.sha256 !== entry.source_sha256
    ) {
      throw fail('invalid_promotion_draft');
    }

    let rawBytes;
    try {
      rawBytes = await readFile(await resolveSafeVaultPath(config.vault_path, entry.path));
    } catch {
      throw fail('stale_promotion_draft', `candidate missing or unreadable: ${entry.path}`);
    }
    const freshSha256 = sha256(rawBytes);
    if (freshSha256 !== entry.source_sha256) {
      throw fail('stale_promotion_draft', `candidate bytes changed: ${entry.path}`);
    }

    const note = validateNote(rawBytes.toString('utf8'), { maxBytes: config.max_note_bytes });
    const normDest = entry.destination.normalize('NFC');
    if (
      seenDestinations.some((other) => collator.compare(other, normDest) === 0)
      || await destinationExistsCaseInsensitive(config, entry.destination)
    ) {
      throw fail('stale_promotion_draft', `destination collision: ${entry.destination}`);
    }
    seenDestinations.push(normDest);

    const needles = noteCanvasNeedles(entry.path, note.data);
    if (canvases.some(({ data }) => canvasMayReference(data, needles))) {
      throw fail('stale_promotion_draft', `canvas reference detected: ${entry.path}`);
    }

    const authorizedList = Array.isArray(entry.authorized_backlinks) ? entry.authorized_backlinks : [];
    const authorizedByPath = new Map(authorizedList.map((item) => [item.path, item]));
    const affected = snapshot.filter((row) => row.source !== entry.path && row.refs.some((ref) => ref.target === entry.path));

    // Reject if any new unauthorized backlink appeared.
    for (const row of affected) {
      if (!authorizedByPath.has(row.source)) {
        throw fail('stale_promotion_draft', `new unauthorized backlink: ${row.source}`);
      }
    }
    // Verify every authorized backlink still exists with identical sha256 and unlocked managed status.
    for (const backlink of authorizedList) {
      if (isProtectedBacklinkPath(config, backlink.path)) {
        throw fail('stale_promotion_draft', `protected backlink: ${backlink.path}`);
      }
      let backlinkBytes;
      try {
        backlinkBytes = await readFile(await resolveSafeVaultPath(config.vault_path, backlink.path));
      } catch {
        throw fail('stale_promotion_draft', `missing backlink: ${backlink.path}`);
      }
      if (sha256(backlinkBytes) !== backlink.sha256) {
        throw fail('stale_promotion_draft', `backlink bytes changed: ${backlink.path}`);
      }
      const backlinkNote = parseNote(backlinkBytes.toString('utf8'));
      if (
        (Object.hasOwn(backlinkNote.data, 'classification_locked') && backlinkNote.data.classification_locked !== false)
        || (Object.hasOwn(backlinkNote.data, 'local_only') && backlinkNote.data.local_only !== false)
      ) {
        throw fail('stale_promotion_draft', `backlink became protected: ${backlink.path}`);
      }
    }

    refreshedEntries.push({
      ...entry,
      link_snapshot_sha256: freshLinkSnapshotSha256,
    });
  }

  const approved = {
    approved: true,
    taxonomy_revision: taxonomy.taxonomy_revision,
    entries: refreshedEntries,
  };
  const serialized = `${JSON.stringify(approved, null, 2)}\n`;
  const approvedSha256 = sha256(serialized);
  if (outputPath) {
    await atomicWritePrivateJson(outputPath, approved);
  }
  return {
    approved,
    sha256: approvedSha256,
    ...(outputPath ? { output_path: outputPath } : {}),
  };
}
