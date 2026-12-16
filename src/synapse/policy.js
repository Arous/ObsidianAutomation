/**
 * L0/L1 external-judge outbound privacy policy for local_only notes.
 * Matches Obsidian Bot's finite secret grammar before allowing L1 title+summary transfer.
 */

const CREDENTIAL_PATTERN = /[^\s/]+:[^\s/]+@/u;
const TOKEN_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/u,
  /github_pat_[A-Za-z0-9_]{20,}/u,
  /gh[pousr]_[A-Za-z0-9]{20,}/u,
  /xox[abp]-[A-Za-z0-9-]{10,}/u,
  /wh_[A-Za-z0-9]{10,}/u,
  /AKIA[A-Z0-9]{16}/u,
];
const PERSONAL_PATH_PATTERN = /(?:^|[\s"'(\[=])(?:\/Users\/|\/home\/|\/Volumes\/|~\/)/u;

export const DEFAULT_DENY_PATHS = Object.freeze(['LORE/', '90 검토/', 'Second Brain/']);
export const DEFAULT_MAX_SUMMARY_CHARS = 420;

export function hasSensitiveText(text) {
  if (typeof text !== 'string' || !text) return false;
  if (CREDENTIAL_PATTERN.test(text)) return true;
  if (PERSONAL_PATH_PATTERN.test(text)) return true;
  return TOKEN_PATTERNS.some((pattern) => pattern.test(text));
}

function foldPath(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replaceAll('\\', '/')
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .toLowerCase();
}

export function isDenyPath(relativePath, denyPaths = DEFAULT_DENY_PATHS) {
  const foldedPath = foldPath(relativePath);
  if (!foldedPath) return false;
  for (const rawRoot of denyPaths ?? []) {
    const foldedRoot = foldPath(rawRoot);
    if (!foldedRoot) continue;
    if (foldedPath === foldedRoot || foldedPath.startsWith(`${foldedRoot}/`)) return true;
  }
  return false;
}

function noteLocalOnly(note) {
  return Boolean(note?.localOnly ?? note?.local_only);
}

function noteExternalSetting(note) {
  const value = note?.synapseExternal ?? note?.synapse_external ?? null;
  return typeof value === 'string' ? value.trim().toLowerCase() : null;
}

export function buildL1Payload(note, maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS) {
  const title = String(note?.title ?? '').trim();
  const summary = String(note?.summary ?? '').trim().slice(0, maxSummaryChars);
  return { title, summary, text: `${title}\n${summary}`.trim() };
}

export function evaluateExternalPolicy(noteA, noteB, config = null) {
  const extCfg = config?.synapse?.external_judge ?? {};
  const tier = extCfg.local_only_tier ?? 'L0';
  const denyPaths = Array.isArray(extCfg.deny_paths) ? extCfg.deny_paths : DEFAULT_DENY_PATHS;
  const maxSummaryChars = Number.isInteger(extCfg.max_summary_chars) && extCfg.max_summary_chars > 0
    ? extCfg.max_summary_chars
    : DEFAULT_MAX_SUMMARY_CHARS;

  if (!noteLocalOnly(noteA) && !noteLocalOnly(noteB)) {
    return { allowed: true, tier: 'public', reason: 'both_public' };
  }
  if (tier !== 'L1') {
    return { allowed: false, tier: 'L0', reason: 'local_only_disabled' };
  }
  if (noteExternalSetting(noteA) === 'never' || noteExternalSetting(noteB) === 'never') {
    return { allowed: false, tier: 'L1', reason: 'note_opt_out' };
  }
  if (isDenyPath(noteA?.path, denyPaths) || isDenyPath(noteB?.path, denyPaths)) {
    return { allowed: false, tier: 'L1', reason: 'deny_path' };
  }

  const payloadA = buildL1Payload(noteA, maxSummaryChars);
  const payloadB = buildL1Payload(noteB, maxSummaryChars);
  if (hasSensitiveText(payloadA.text) || hasSensitiveText(payloadB.text)) {
    return { allowed: false, tier: 'L1', reason: 'secret_detected' };
  }
  return { allowed: true, tier: 'L1', reason: 'l1_title_summary_only', maxSummaryChars };
}
