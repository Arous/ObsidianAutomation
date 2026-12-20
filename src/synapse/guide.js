import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { defaultConfig } from '../config.js';
import { computeFusionFreshness } from './fusion-decay.js';
import { loadPaperAxes, paperAxesFilePath } from './paper-axes.js';
import { DEFAULT_DENY_PATHS, isDenyPath } from './policy.js';
import { openSynapseDb } from './schema.js';

export const SYNAPSE_GUIDE_SCHEMA = 'synapse-guide/v1';

const SECRET_TOKEN_PATTERNS = [
  /[^\s/]+:[^\s/]+@/u,
  /sk-[A-Za-z0-9_-]{16,}/u,
  /github_pat_[A-Za-z0-9_]{20,}/u,
  /gh[pousr]_[A-Za-z0-9]{20,}/u,
  /xox[abp]-[A-Za-z0-9-]{10,}/u,
  /wh_[A-Za-z0-9]{10,}/u,
  /AKIA[A-Z0-9]{16}/u,
];

const MANAGE_COMMANDS = Object.freeze({
  list: 'obsidian-automation synapse papers axis list --json',
  add: 'obsidian-automation synapse papers axis add <slug> --label "..." --queries "q1,q2" --keywords "k1,k2" --apply',
  pause: 'obsidian-automation synapse papers axis pause <slug> --apply',
  resume: 'obsidian-automation synapse papers axis resume <slug> --apply',
  exclude: 'obsidian-automation synapse papers axis exclude <slug> --apply',
  mute: 'obsidian-automation synapse papers axis mute <slug> --exclude "kw1,kw2" --apply',
});

function resolveNowDate(now) {
  const raw = typeof now === 'function' ? now() : now;
  const date = raw instanceof Date ? raw : new Date(raw ?? Date.now());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function mergePlain(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override ?? {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v)
      ? mergePlain(base[k] && typeof base[k] === 'object' ? base[k] : {}, v)
      : v;
  }
  return out;
}

function loadEffectiveConfig(config, stateRoot) {
  const defaults = defaultConfig();
  if (config && typeof config === 'object') {
    return mergePlain(defaults, config);
  }
  if (typeof stateRoot === 'string' && stateRoot.trim()) {
    const cfgFile = path.join(stateRoot, 'config.json');
    if (existsSync(cfgFile)) {
      try {
        const parsed = JSON.parse(readFileSync(cfgFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          return mergePlain(defaults, parsed);
        }
      } catch {
        // Gracefully fall back to defaults if config.json is unreadable or corrupt.
      }
    }
  }
  return defaults;
}

function hasSecretToken(text) {
  if (typeof text !== 'string' || !text) return false;
  return SECRET_TOKEN_PATTERNS.some((re) => re.test(text));
}

function collectForbiddenPathRoots(effectiveConfig) {
  const roots = [...DEFAULT_DENY_PATHS];
  if (Array.isArray(effectiveConfig?.synapse?.external_judge?.deny_paths)) {
    for (const p of effectiveConfig.synapse.external_judge.deny_paths) {
      if (typeof p === 'string' && p.trim()) roots.push(p.trim());
    }
  }
  if (Array.isArray(effectiveConfig?.local_only_folders)) {
    for (const p of effectiveConfig.local_only_folders) {
      if (typeof p === 'string' && p.trim()) roots.push(p.trim());
    }
  }
  return roots;
}

function collapseHomeDir(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return rawPath;
  const home = homedir();
  let normalized = rawPath.trim();
  if (home && (normalized === home || normalized.startsWith(`${home}/`))) {
    normalized = `~${normalized.slice(home.length)}`;
  }
  normalized = normalized.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, '~');
  return normalized;
}

function containsForbiddenFragment(text, forbiddenRoots) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const nfc = text.normalize('NFC');
  if (isDenyPath(nfc, forbiddenRoots)) return true;
  const foldedText = nfc.replaceAll('\\', '/').toLowerCase();
  for (const root of forbiddenRoots) {
    const cleanRoot = String(root ?? '')
      .normalize('NFC')
      .replaceAll('\\', '/')
      .replace(/^\/+/u, '')
      .replace(/\/+$/u, '')
      .toLowerCase();
    if (!cleanRoot) continue;
    if (
      foldedText === cleanRoot
      || foldedText.includes(`${cleanRoot}/`)
      || foldedText.includes(`/${cleanRoot}`)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizePublicLabel(value, forbiddenRoots, fallback = '[REDACTED]') {
  if (typeof value !== 'string') return fallback;
  const collapsed = collapseHomeDir(value.trim());
  if (!collapsed) return fallback;
  if (hasSecretToken(collapsed) || containsForbiddenFragment(collapsed, forbiddenRoots)) {
    return fallback;
  }
  if (/(?:^|[\s"'(\[=])(?:\/Users\/|\/home\/)/u.test(collapsed)) {
    return fallback;
  }
  return collapsed;
}

function sanitizeDisplayFilePath(rawPath, forbiddenRoots, fallback) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return fallback;
  const collapsed = collapseHomeDir(rawPath);
  if (hasSecretToken(collapsed) || containsForbiddenFragment(collapsed, forbiddenRoots)) {
    return fallback;
  }
  return collapsed;
}

function projectGuideAxis(ax, forbiddenRoots) {
  const safeExclude = [];
  for (const kw of ax.excludeKeywords ?? []) {
    const cleaned = sanitizePublicLabel(kw, forbiddenRoots, '');
    if (cleaned) safeExclude.push(cleaned);
  }
  return {
    id: ax.id,
    label: sanitizePublicLabel(ax.label, forbiddenRoots, ax.id),
    handoff_policy: ax.handoff_policy,
    handoff_threshold: ax.handoff_threshold,
    daily_quota: ax.daily_quota,
    exclude_keywords: safeExclude,
  };
}

function resolveFusionFolder(effectiveConfig, forbiddenRoots) {
  const explicitFusion = effectiveConfig?.synapse?.fusion?.folder;
  if (typeof explicitFusion === 'string' && explicitFusion.trim()) {
    const clean = explicitFusion.trim().replace(/\/+$/u, '');
    if (!hasSecretToken(clean) && !containsForbiddenFragment(clean, forbiddenRoots) && !clean.startsWith('/')) {
      return clean;
    }
  }
  const ideasFolder = effectiveConfig?.synapse?.ideas?.folder;
  if (typeof ideasFolder === 'string' && ideasFolder.trim() && ideasFolder.trim() !== '30 아이디어') {
    const cleanIdeas = ideasFolder.trim().replace(/\/+$/u, '');
    const candidate = `${cleanIdeas}/융합`;
    if (!hasSecretToken(candidate) && !containsForbiddenFragment(candidate, forbiddenRoots) && !candidate.startsWith('/')) {
      return candidate;
    }
  }
  return '30 아이디어/융합';
}

function toBoundedPositiveInt(value, fallback) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 1 ? num : fallback;
}

function renderGuideMarkdown(guide) {
  const activeLines = guide.axes.active.length > 0
    ? guide.axes.active.map((ax) => {
      const policyLabel = ax.handoff_policy === 'threshold'
        ? `threshold>=${ax.handoff_threshold}`
        : ax.handoff_policy;
      const muted = ax.exclude_keywords.length > 0
        ? ` (제외: ${ax.exclude_keywords.join(', ')})`
        : '';
      return `- **${ax.id}** — ${ax.label} · 정책: \`${policyLabel}\` · 일일 쿼터: \`${ax.daily_quota}\`${muted}`;
    })
    : ['- (활성 축 없음)'];

  const pausedIds = guide.axes.paused.map((a) => `\`${a.id}\``).join(', ') || '없음';
  const excludedIds = guide.axes.excluded.map((a) => `\`${a.id}\``).join(', ') || '없음';

  return [
    `# ${guide.bot_name} — 운영 치트시트 & 현재 설정`,
    '',
    '## 1. 동적 Radar 축 현황',
    ...activeLines,
    `- 일시중지(paused): ${pausedIds} · 제외(excluded): ${excludedIds}`,
    '',
    '## 2. 주제(축) 관리 명령',
    `- 목록 조회: \`${guide.axes.manage_commands.list}\``,
    `- 축 추가: \`${guide.axes.manage_commands.add}\``,
    `- 일시중지 / 재개 / 제외: \`${guide.axes.manage_commands.pause}\` / \`resume\` / \`exclude\``,
    `- 노이즈 키워드 뮤트: \`${guide.axes.manage_commands.mute}\``,
    '',
    '## 3. 저장소 & 일일 상한 · 스케줄',
    `- 융합 노트 폴더: \`${guide.storage.fusion_folder}/\` (역링크 필드: \`${guide.storage.source_backlink_field}\`)`,
    `- Lab 연구 상태: \`${guide.storage.lab_state_dir}\``,
    `- 스케줄(KST): 배치 \`${guide.limits_and_schedule.daily_batch_kst}\` · 다이제스트 \`${guide.limits_and_schedule.daily_digest_kst}\` · 주간 리포트 \`${guide.limits_and_schedule.weekly_report_kst}\``,
    `- 일일 상한: 링크 \`${guide.limits_and_schedule.link_daily_cap}\` · 논문 \`${guide.limits_and_schedule.papers_daily_limit}\` · 융합 \`${guide.limits_and_schedule.fusion_daily_cap}\``,
    '',
    '## 4. 융합 합성 엔진 & 프라이버시 격리',
    `- 공개 노트 합성기: \`${guide.fusion_engine.public_synthesizer}\` (타임아웃 ${guide.fusion_engine.timeout_sec}초)`,
    `- 쿼터 폴백: ${guide.fusion_engine.quota_fallback}`,
    `- 비공개(local_only) 정책: ${guide.fusion_engine.local_only_policy}`,
    `- 유사도 대역 / 클러스터: \`${guide.fusion_engine.similarity_band}\` · \`${guide.fusion_engine.cluster_size}\``,
    '',
    '## 5. 지식 부패 방지 (Anti-Decay)',
    `- 반감기: 코드 레포 \`${guide.anti_decay.repo_half_life_days}일\` · 논문 \`${guide.anti_decay.paper_half_life_days}일\` (evergreen 면제: \`${guide.anti_decay.evergreen_exempt}\`)`,
    `- 노후 임계치: \`freshness < ${guide.anti_decay.stale_threshold}\` · 아카이브 제안 \`${guide.anti_decay.archive_proposal_days}일\` · 자동 삭제: \`${guide.anti_decay.auto_delete}\``,
    `- arXiv 개정 페널티: \`${guide.anti_decay.arxiv_revision_penalty}\` · Human Zone 보호: \`${guide.anti_decay.human_zone_sentinel}\``,
  ].join('\n');
}

const GUIDE_DECAY_ELIGIBLE = new Set(['active', 'aging', 'evergreen', 'needs_review', 'stale']);

function readFusionCounts(targetDbPath, nowDate, effectiveConfig) {
  if (!targetDbPath || targetDbPath === ':memory:' || !existsSync(targetDbPath)) return null;
  let db;
  try {
    db = openSynapseDb(targetDbPath, { readOnly: true });
    const hasTable = (name) => Boolean(
      db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name),
    );
    if (!hasTable('fusion')) return null;
    const rows = db.prepare(`
      SELECT id, status, freshness_score, half_life_days, created_at, last_verified_at
      FROM fusion
    `).all();
    if (rows.length === 0) return null;

    const membersByFusion = new Map();
    if (hasTable('fusion_member') && hasTable('note')) {
      for (const m of db.prepare(`
        SELECT fm.fusion_id, n.kind
        FROM fusion_member fm
        JOIN note n ON n.id = fm.note_id
      `).all()) {
        let list = membersByFusion.get(m.fusion_id);
        if (!list) { list = []; membersByFusion.set(m.fusion_id, list); }
        list.push(m);
      }
    }

    const eventsByFusion = new Map();
    if (hasTable('fusion_event')) {
      for (const ev of db.prepare(`
        SELECT fusion_id, ts, kind, detail_json
        FROM fusion_event
        WHERE kind IN ('arxiv_revision', 'archive_proposed')
      `).all()) {
        let list = eventsByFusion.get(ev.fusion_id);
        if (!list) { list = []; eventsByFusion.set(ev.fusion_id, list); }
        list.push(ev);
      }
    }

    const counts = {
      total: rows.length,
      active: 0,
      pending_synthesis: 0,
      fresh: 0,
      aging: 0,
      stale: 0,
      needs_review: 0,
      evergreen: 0,
      archived: 0,
      archive_proposed: 0,
    };
    for (const row of rows) {
      if (row.status === 'active') counts.active += 1;
      else if (row.status === 'pending_synthesis') counts.pending_synthesis += 1;

      const events = eventsByFusion.get(row.id) ?? [];
      const decay = computeFusionFreshness(row, {
        members: membersByFusion.get(row.id) ?? [],
        events,
        now: nowDate,
        config: effectiveConfig,
      });
      const verifiedMs = Date.parse(row.last_verified_at ?? '');
      const hasArchiveProposalEvent = row.status !== 'archived'
        && row.status !== 'evergreen'
        && events.some((ev) => {
          if (ev.kind !== 'archive_proposed') return false;
          const evMs = Date.parse(ev.ts ?? '');
          return !Number.isFinite(verifiedMs) || !Number.isFinite(evMs) || evMs >= verifiedMs;
        });
      if (decay.archive_proposed || hasArchiveProposalEvent) {
        counts.archive_proposed += 1;
      }

      if (row.status === 'archived') counts.archived += 1;
      else if (row.status === 'evergreen') counts.evergreen += 1;
      else if (row.status === 'needs_review') counts.needs_review += 1;
      else if (row.status === 'stale' || (GUIDE_DECAY_ELIGIBLE.has(row.status) && decay.tier === 'stale')) counts.stale += 1;
      else if (GUIDE_DECAY_ELIGIBLE.has(row.status) && decay.tier === 'aging') counts.aging += 1;
      else if (GUIDE_DECAY_ELIGIBLE.has(row.status) && decay.tier === 'fresh') counts.fresh += 1;
    }
    return counts;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function buildSynapseGuide({
  config = null,
  stateRoot = null,
  dbPath = null,
  now = () => new Date(),
} = {}) {
  const nowDate = resolveNowDate(now);
  const effectiveConfig = loadEffectiveConfig(config, stateRoot);
  const forbiddenRoots = collectForbiddenPathRoots(effectiveConfig);

  let loadedAxes;
  try {
    loadedAxes = loadPaperAxes({ stateRoot, config: effectiveConfig });
  } catch {
    loadedAxes = loadPaperAxes({ stateRoot: null, config: effectiveConfig });
  }

  const active = [];
  const paused = [];
  const excluded = [];
  for (const ax of loadedAxes.axes) {
    const projected = projectGuideAxis(ax, forbiddenRoots);
    if (ax.status === 'active') active.push(projected);
    else if (ax.status === 'paused') paused.push(projected);
    else if (ax.status === 'excluded') excluded.push(projected);
  }

  const rawDbPath = dbPath
    ?? effectiveConfig?.synapse?.db_path
    ?? (typeof stateRoot === 'string' && stateRoot.trim() ? path.join(stateRoot, 'synapse.db') : null);
  const rawAxesPath = typeof stateRoot === 'string' && stateRoot.trim()
    ? paperAxesFilePath(stateRoot)
    : null;

  const fusionCounts = readFusionCounts(rawDbPath, nowDate, effectiveConfig);
  const guide = {
    schema: SYNAPSE_GUIDE_SCHEMA,
    generated_at: nowDate.toISOString(),
    bot_name: 'Paper & Fusion Lab Bot',
    ...(fusionCounts ? { fusion_counts: fusionCounts } : {}),
    axes: {
      active,
      paused,
      excluded,
      manage_commands: { ...MANAGE_COMMANDS },
    },
    storage: {
      fusion_folder: resolveFusionFolder(effectiveConfig, forbiddenRoots),
      source_backlink_field: 'synapse_fusions',
      synapse_db: sanitizeDisplayFilePath(rawDbPath, forbiddenRoots, '<stateRoot>/synapse.db'),
      axes_file: sanitizeDisplayFilePath(rawAxesPath, forbiddenRoots, '<stateRoot>/paper-axes.json'),
      lab_state_dir: '~/.orca/bots/paper-fusion-lab-bot/state/research',
    },
    limits_and_schedule: {
      daily_batch_kst: '08:30',
      daily_digest_kst: '09:05',
      weekly_report_kst: '월 09:15',
      link_daily_cap: toBoundedPositiveInt(effectiveConfig?.synapse?.links?.daily_write_cap, 50),
      papers_daily_limit: toBoundedPositiveInt(effectiveConfig?.synapse?.papers?.daily_candidates, 5),
      fusion_daily_cap: toBoundedPositiveInt(effectiveConfig?.synapse?.fusion?.daily_cap, 3),
    },
    fusion_engine: {
      public_synthesizer: 'agy --print --model gemini-4-neon-high --effort high --output-format json --json-schema ...',
      timeout_sec: 180,
      quota_fallback: 'pending_synthesis (배치 실패·무단 재시도 없음)',
      local_only_policy: '클라우드 전송 전면 차단 → 로컬 Qwen3.8-27B 또는 오프라인 구조화 합성',
      similarity_band: '0.58 <= cos <= 0.86 (동일 제품 Jaccard >= 0.45 컷)',
      cluster_size: '2~5 노트 (N-Way)',
    },
    anti_decay: {
      repo_half_life_days: 60,
      paper_half_life_days: 180,
      evergreen_exempt: true,
      stale_threshold: 0.4,
      archive_proposal_days: 90,
      auto_delete: false,
      arxiv_revision_penalty: -0.2,
      human_zone_sentinel: '<!-- synapse:provenance:start/end -->',
    },
    markdown: '',
  };

  guide.markdown = renderGuideMarkdown(guide);
  return guide;
}
