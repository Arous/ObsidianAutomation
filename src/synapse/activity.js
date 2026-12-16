import { kstDateString } from '../jev-shadow.js';
import { hasSensitiveText } from './policy.js';

const UNSAFE_SUMMARY_KEYS = new Set([
  'title',
  'titles',
  'summary',
  'summaries',
  'prose',
  'body',
  'text',
  'content',
  'raw',
  'raw_text',
  'rawtext',
  'snippet',
  'snippets',
  'path',
  'paths',
  'note_path',
  'notepath',
  'file_path',
  'filepath',
  'vault_path',
  'vaultpath',
  'abs_path',
  'abspath',
  'relative_path',
  'relativepath',
  'changes',
  'thesis',
  'evidence',
  'evidence_json',
  'excerpt',
  'excerpts',
  'abstract',
  'authors',
  'a_title',
  'b_title',
]);

const PRIVATE_VAULT_PATH_RE = /^(?:LORE|90 검토|Second Brain)\/.+/iu;

function codedError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

function toNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function toNonNegFloat(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function roundCostUsd(value) {
  return Number(toNonNegFloat(value).toFixed(12));
}

function hasTable(db, tableName) {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return Boolean(row);
}

function sanitizeSummaryString(str) {
  const nfc = str.normalize('NFC');
  if (hasSensitiveText(nfc) || PRIVATE_VAULT_PATH_RE.test(nfc.trim())) {
    return '[REDACTED]';
  }
  return str;
}

function sanitizeSummaryValue(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return sanitizeSummaryString(value);
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSummaryValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_SUMMARY_KEYS.has(key.toLowerCase())) continue;
      if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
      out[key] = sanitizeSummaryValue(child, depth + 1);
    }
    return out;
  }
  return null;
}

function serializeSummaryJson(rawSummary) {
  if (rawSummary === null || rawSummary === undefined) return null;
  let parsed = rawSummary;
  if (typeof rawSummary === 'string') {
    const trimmed = rawSummary.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  try {
    return JSON.stringify(sanitizeSummaryValue(parsed));
  } catch {
    return null;
  }
}

function parseSanitizedSummary(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object') return null;
    return sanitizeSummaryValue(parsed);
  } catch {
    return null;
  }
}

function resolveRunTimestamp(entry) {
  const candidate = entry.ts ? new Date(entry.ts) : new Date();
  const validDate = Number.isFinite(candidate.getTime()) ? candidate : new Date();
  const ts = validDate.toISOString();
  const kstDate = typeof entry.kst_date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(entry.kst_date.trim())
    ? entry.kst_date.trim()
    : kstDateString(validDate);
  return { ts, kstDate };
}

function shiftKstDate(kstDateStr, deltaDays) {
  const [year, month, day] = kstDateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return utc.toISOString().slice(0, 10);
}

function kstDayStartUtcIso(kstDateStr) {
  const [year, month, day] = kstDateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day) - 9 * 3_600_000).toISOString();
}

function emptyTotals() {
  return {
    runs: 0,
    runs_ok: 0,
    runs_failed: 0,
    notes_scanned: 0,
    notes_changed: 0,
    notes_skipped: 0,
    chunks_embedded: 0,
    links_written: 0,
    links_added: 0,
    links_removed: 0,
    links_kept: 0,
    jev_calls: 0,
    jev_cache_hits: 0,
    jev_fallbacks: 0,
    jev_input_tokens: 0,
    jev_cost_usd: 0,
    errors_count: 0,
    duration_ms: 0,
  };
}

function accumulateTotals(totals, row) {
  totals.runs += 1;
  if (row.ok) totals.runs_ok += 1;
  else totals.runs_failed += 1;
  totals.notes_scanned += toNonNegInt(row.notes_scanned);
  totals.notes_changed += toNonNegInt(row.notes_changed);
  totals.notes_skipped += toNonNegInt(row.notes_skipped);
  totals.chunks_embedded += toNonNegInt(row.chunks_embedded);
  totals.links_written += toNonNegInt(row.links_written);
  totals.links_added += toNonNegInt(row.links_added);
  totals.links_removed += toNonNegInt(row.links_removed);
  totals.links_kept += toNonNegInt(row.links_kept);
  totals.jev_calls += toNonNegInt(row.jev_calls);
  totals.jev_cache_hits += toNonNegInt(row.jev_cache_hits);
  totals.jev_fallbacks += toNonNegInt(row.jev_fallbacks);
  totals.jev_input_tokens += toNonNegInt(row.jev_input_tokens);
  totals.jev_cost_usd = roundCostUsd(totals.jev_cost_usd + toNonNegFloat(row.jev_cost_usd));
  totals.errors_count += toNonNegInt(row.errors_count);
  totals.duration_ms += toNonNegInt(row.duration_ms);
}

function validateDays(days) {
  if (days === undefined) return 7;
  const isIntInput = typeof days === 'number' || (typeof days === 'string' && /^\d+$/u.test(days.trim()));
  const parsed = isIntInput ? Number(days) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
    throw codedError('invalid_days', 'days must be an integer between 1 and 90');
  }
  return parsed;
}

export function recordSynapseRun(db, entry = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  const { ts, kstDate } = resolveRunTimestamp(entry);
  const command = String(entry.command ?? 'unknown').trim() || 'unknown';
  const mode = String(entry.mode ?? 'default').trim() || 'default';
  const ok = entry.ok === undefined ? 1 : (entry.ok ? 1 : 0);
  const summaryJson = serializeSummaryJson(entry.summary_json ?? entry.summary ?? null);

  const row = db.prepare(`
    INSERT INTO synapse_run_log (
      ts, kst_date, command, mode, ok, duration_ms,
      notes_scanned, notes_changed, notes_skipped, chunks_embedded,
      links_written, links_added, links_removed, links_kept,
      jev_calls, jev_cache_hits, jev_fallbacks, jev_input_tokens, jev_cost_usd,
      l1_allowed, l1_blocked_disabled, l1_blocked_opt_out, l1_blocked_deny_path, l1_blocked_secret,
      errors_count, summary_json
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?
    )
    RETURNING id
  `).get(
    ts,
    kstDate,
    command,
    mode,
    ok,
    toNonNegInt(entry.duration_ms),
    toNonNegInt(entry.notes_scanned),
    toNonNegInt(entry.notes_changed),
    toNonNegInt(entry.notes_skipped),
    toNonNegInt(entry.chunks_embedded),
    toNonNegInt(entry.links_written),
    toNonNegInt(entry.links_added),
    toNonNegInt(entry.links_removed),
    toNonNegInt(entry.links_kept),
    toNonNegInt(entry.jev_calls),
    toNonNegInt(entry.jev_cache_hits),
    toNonNegInt(entry.jev_fallbacks),
    toNonNegInt(entry.jev_input_tokens),
    toNonNegFloat(entry.jev_cost_usd),
    toNonNegInt(entry.l1_allowed),
    toNonNegInt(entry.l1_blocked_disabled),
    toNonNegInt(entry.l1_blocked_opt_out),
    toNonNegInt(entry.l1_blocked_deny_path),
    toNonNegInt(entry.l1_blocked_secret),
    toNonNegInt(entry.errors_count),
    summaryJson,
  );

  return { id: row.id, ts, kst_date: kstDate };
}

export function getDailyAppliedNoteCount(db, kstDate) {
  if (!db || !hasTable(db, 'synapse_run_log')) return 0;
  const dateStr = kstDate ? String(kstDate).trim() : kstDateString(new Date());
  const row = db.prepare(`
    SELECT COALESCE(SUM(notes_changed), 0) AS total
    FROM synapse_run_log
    WHERE command = 'link' AND mode = 'apply' AND kst_date = ?
  `).get(dateStr);
  return toNonNegInt(row?.total);
}

export function getSynapseActivity({ db, days = 7, now = new Date() } = {}) {
  if (!db) throw codedError('synapse_db_missing', 'db handle required');
  const periodDays = validateDays(days);
  const rawNow = typeof now === 'function' ? now() : now;
  const nowDate = rawNow instanceof Date ? rawNow : new Date(rawNow);
  const validNow = Number.isFinite(nowDate.getTime()) ? nowDate : new Date();

  const toDate = kstDateString(validNow);
  const fromDate = shiftKstDate(toDate, -(periodDays - 1));
  const nextAfterToDate = shiftKstDate(toDate, 1);
  const windowStartUtc = kstDayStartUtcIso(fromDate);
  const windowEndExclusiveUtc = kstDayStartUtcIso(nextAfterToDate);

  let schemaVersion = null;
  if (hasTable(db, 'schema_meta')) {
    const rawVer = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get()?.value ?? null;
    if (rawVer != null && Number.isFinite(Number(rawVer))) schemaVersion = Number(rawVer);
  }

  const totals = emptyTotals();
  const byCommand = {
    index: 0,
    link_dry_run: 0,
    link_apply: 0,
    ideas: 0,
    papers: 0,
  };
  const l1Breakdown = {
    allowed: 0,
    blocked_disabled: 0,
    blocked_opt_out: 0,
    blocked_deny_path: 0,
    blocked_secret: 0,
  };

  const dailyMap = new Map();
  for (let offset = 0; offset < periodDays; offset += 1) {
    const dateStr = shiftKstDate(fromDate, offset);
    dailyMap.set(dateStr, {
      kst_date: dateStr,
      runs: 0,
      index_notes_changed: 0,
      link_apply_notes: 0,
      links_added: 0,
      jev_calls: 0,
      jev_cost_usd: 0,
      errors_count: 0,
    });
  }

  const recentRuns = [];
  if (hasTable(db, 'synapse_run_log')) {
    const rows = db.prepare(`
      SELECT *
      FROM synapse_run_log
      WHERE kst_date >= ? AND kst_date <= ?
      ORDER BY ts DESC, id DESC
    `).all(fromDate, toDate);

    for (const row of rows) {
      accumulateTotals(totals, row);
      if (row.command === 'index') {
        byCommand.index += 1;
      } else if (row.command === 'link' && row.mode === 'dry_run') {
        byCommand.link_dry_run += 1;
      } else if (row.command === 'link' && row.mode === 'apply') {
        byCommand.link_apply += 1;
      } else if (row.command === 'ideas') {
        byCommand.ideas += 1;
      } else if (row.command === 'papers') {
        byCommand.papers += 1;
      }

      l1Breakdown.allowed += toNonNegInt(row.l1_allowed);
      l1Breakdown.blocked_disabled += toNonNegInt(row.l1_blocked_disabled);
      l1Breakdown.blocked_opt_out += toNonNegInt(row.l1_blocked_opt_out);
      l1Breakdown.blocked_deny_path += toNonNegInt(row.l1_blocked_deny_path);
      l1Breakdown.blocked_secret += toNonNegInt(row.l1_blocked_secret);

      const day = dailyMap.get(row.kst_date);
      if (day) {
        day.runs += 1;
        if (row.command === 'index') day.index_notes_changed += toNonNegInt(row.notes_changed);
        if (row.command === 'link' && row.mode === 'apply') day.link_apply_notes += toNonNegInt(row.notes_changed);
        day.links_added += toNonNegInt(row.links_added);
        day.jev_calls += toNonNegInt(row.jev_calls);
        day.jev_cost_usd = roundCostUsd(day.jev_cost_usd + toNonNegFloat(row.jev_cost_usd));
        day.errors_count += toNonNegInt(row.errors_count);
      }

      if (recentRuns.length < 15) {
        recentRuns.push({
          id: row.id,
          ts: row.ts,
          kst_date: row.kst_date,
          command: row.command,
          mode: row.mode,
          ok: Boolean(row.ok),
          duration_ms: toNonNegInt(row.duration_ms),
          notes_scanned: toNonNegInt(row.notes_scanned),
          notes_changed: toNonNegInt(row.notes_changed),
          notes_skipped: toNonNegInt(row.notes_skipped),
          chunks_embedded: toNonNegInt(row.chunks_embedded),
          links_written: toNonNegInt(row.links_written),
          links_added: toNonNegInt(row.links_added),
          links_removed: toNonNegInt(row.links_removed),
          links_kept: toNonNegInt(row.links_kept),
          jev_calls: toNonNegInt(row.jev_calls),
          jev_cache_hits: toNonNegInt(row.jev_cache_hits),
          jev_fallbacks: toNonNegInt(row.jev_fallbacks),
          jev_input_tokens: toNonNegInt(row.jev_input_tokens),
          jev_cost_usd: roundCostUsd(row.jev_cost_usd),
          l1_allowed: toNonNegInt(row.l1_allowed),
          l1_blocked_disabled: toNonNegInt(row.l1_blocked_disabled),
          l1_blocked_opt_out: toNonNegInt(row.l1_blocked_opt_out),
          l1_blocked_deny_path: toNonNegInt(row.l1_blocked_deny_path),
          l1_blocked_secret: toNonNegInt(row.l1_blocked_secret),
          errors_count: toNonNegInt(row.errors_count),
          summary: parseSanitizedSummary(row.summary_json),
        });
      }
    }
  }

  const auditSummary = {
    total_records: 0,
    total_bytes: 0,
    by_tier: {},
    by_provider: {},
  };
  if (hasTable(db, 'external_audit')) {
    const auditAgg = db.prepare(`
      SELECT COUNT(*) AS total_records, COALESCE(SUM(bytes), 0) AS total_bytes
      FROM external_audit
      WHERE ts >= ? AND ts < ?
    `).get(windowStartUtc, windowEndExclusiveUtc);
    auditSummary.total_records = toNonNegInt(auditAgg?.total_records);
    auditSummary.total_bytes = toNonNegInt(auditAgg?.total_bytes);

    for (const row of db.prepare(`
      SELECT tier, COUNT(*) AS count
      FROM external_audit
      WHERE ts >= ? AND ts < ?
      GROUP BY tier
    `).all(windowStartUtc, windowEndExclusiveUtc)) {
      auditSummary.by_tier[row.tier] = toNonNegInt(row.count);
    }
    for (const row of db.prepare(`
      SELECT provider, COUNT(*) AS count
      FROM external_audit
      WHERE ts >= ? AND ts < ?
      GROUP BY provider
    `).all(windowStartUtc, windowEndExclusiveUtc)) {
      auditSummary.by_provider[row.provider] = toNonNegInt(row.count);
    }
  }

  const vaultSnapshot = {
    notes_total: 0,
    notes_local_only: 0,
    notes_linked: 0,
    synapse_links_total: 0,
    jev_cached_pairs: 0,
    ideas_total: 0,
    ideas_new: 0,
    papers_candidate: 0,
    papers_triaged: 0,
  };
  if (hasTable(db, 'note')) {
    vaultSnapshot.notes_total = toNonNegInt(db.prepare('SELECT COUNT(*) AS c FROM note').get()?.c);
    vaultSnapshot.notes_local_only = toNonNegInt(db.prepare('SELECT COUNT(*) AS c FROM note WHERE local_only = 1').get()?.c);
  }
  if (hasTable(db, 'edge')) {
    vaultSnapshot.notes_linked = toNonNegInt(
      db.prepare(`SELECT COUNT(DISTINCT src_id) AS c FROM edge WHERE kind = 'synapse_link'`).get()?.c,
    );
    vaultSnapshot.synapse_links_total = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM edge WHERE kind = 'synapse_link'`).get()?.c,
    );
    vaultSnapshot.jev_cached_pairs = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM edge WHERE kind = 'jev_judge'`).get()?.c,
    );
  }
  if (hasTable(db, 'idea')) {
    vaultSnapshot.ideas_total = toNonNegInt(db.prepare('SELECT COUNT(*) AS c FROM idea').get()?.c);
    vaultSnapshot.ideas_new = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM idea WHERE status = 'new'`).get()?.c,
    );
  }
  if (hasTable(db, 'paper_watch')) {
    vaultSnapshot.papers_candidate = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM paper_watch WHERE status = 'candidate'`).get()?.c,
    );
    vaultSnapshot.papers_triaged = toNonNegInt(
      db.prepare(`SELECT COUNT(*) AS c FROM paper_watch WHERE status = 'triaged'`).get()?.c,
    );
  }

  return {
    schema_version: schemaVersion,
    generated_at: validNow.toISOString(),
    period_days: periodDays,
    kst_range: { from: fromDate, to: toDate },
    totals,
    by_command: byCommand,
    l1_breakdown: l1Breakdown,
    daily: [...dailyMap.values()],
    audit_summary: auditSummary,
    recent_runs: recentRuns,
    vault_snapshot: vaultSnapshot,
  };
}
