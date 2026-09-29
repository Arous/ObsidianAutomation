import { validateFolderPath } from './paths.js';
import { normalizeTaxonomyFields } from './taxonomy.js';

export class ClassificationError extends Error {
  constructor(message = 'malformed AI response') {
    super(message);
    this.code = 'malformed_ai_response';
  }
}

function requiredString(value) {
  if (typeof value !== 'string' || !value.trim()) throw new ClassificationError();
  return value.trim();
}

function stringArray(value) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new ClassificationError();
  }
  return [...new Set(value.map((item) => item.trim()))];
}

export function normalizeClassification(value, {
  candidateLinks = new Set(),
  maxDepth = 2,
  taxonomy,
  sourceText = '',
} = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClassificationError();
  const title = requiredString(value.title);
  const primaryDomain = requiredString(value.primary_domain);
  const domains = stringArray(value.domains);
  const relatedNotes = stringArray(value.related_notes ?? []);
  if (!domains.includes(primaryDomain) || relatedNotes.length > 5) throw new ClassificationError();
  if (taxonomy && (
    !taxonomy.primaryDomains.has(primaryDomain)
    || domains[0] !== primaryDomain
    || domains.length > 2
    || domains.some((domain) => !taxonomy.primaryDomains.has(domain))
  )) throw new ClassificationError('uncontrolled domain');
  if (relatedNotes.some((link) => !candidateLinks.has(link))) throw new ClassificationError();
  try {
    validateFolderPath([title], { maxDepth: 1 });
    domains.forEach((domain) => {
      validateFolderPath([domain], { maxDepth: 1 });
      validateFolderPath([`${domain}.base`], { maxDepth: 1 });
    });
  } catch (error) {
    throw new ClassificationError(error.message);
  }
  if (typeof value.confidence !== 'number' || value.confidence < 0 || value.confidence > 1) {
    throw new ClassificationError();
  }

  let folderPath;
  try {
    folderPath = validateFolderPath(value.folder_segments, { maxDepth });
  } catch (error) {
    throw new ClassificationError(error.message);
  }
  if (folderPath.split('/')[0] !== primaryDomain) throw new ClassificationError();

  const verdict = value.verdict == null ? null : requiredString(value.verdict);
  if (verdict != null && taxonomy && !taxonomy.verdict?.values?.includes(verdict)) {
    throw new ClassificationError('invalid verdict');
  }
  let metadata;
  try {
    metadata = taxonomy
      ? normalizeTaxonomyFields({
        tags: stringArray(value.tags),
        topics: stringArray(value.topics),
        entities: stringArray(value.entities ?? []),
        platforms: stringArray(value.platforms ?? []),
        deployment: stringArray(value.deployment ?? []),
        license: value.license,
        maturity: value.maturity,
      }, {
        taxonomy,
        mode: 'generated',
        primaryDomain,
        evidence: sourceText,
        domains,
        folderSegments: folderPath.split('/'),
      })
      : {
        fields: {
          tags: stringArray(value.tags),
          topics: stringArray(value.topics),
          entities: stringArray(value.entities ?? []),
          platforms: stringArray(value.platforms ?? []),
          deployment: stringArray(value.deployment ?? []),
          ...(value.license == null ? {} : { license: requiredString(value.license) }),
          ...(value.maturity == null ? {} : { maturity: requiredString(value.maturity) }),
        },
        candidates: [],
        changes: [],
      };
  } catch (error) {
    throw new ClassificationError(error.message);
  }

  return {
    title,
    ...(verdict ? { verdict } : {}),
    summary: requiredString(value.summary),
    note_type: requiredString(value.note_type),
    primary_domain: primaryDomain,
    domains,
    ...metadata.fields,
    folder_segments: folderPath.split('/'),
    folder_path: folderPath,
    related_notes: relatedNotes,
    confidence: value.confidence,
    reason: requiredString(value.reason),
    taxonomy_candidates: metadata.candidates,
    taxonomy_changes: metadata.changes,
  };
}

export function decideClassification(value, {
  existingDomains,
  folderExists = true,
  existingThreshold = 0.60,
  newCategoryThreshold = 0.80,
}) {
  const isNewCategory = !existingDomains.has(value.primary_domain) || !folderExists;
  const threshold = isNewCategory ? newCategoryThreshold : existingThreshold;
  return { action: value.confidence >= threshold ? 'apply' : 'review', threshold, isNewCategory };
}

function wordCounts(text) {
  const counts = new Map();
  for (const word of String(text).toLocaleLowerCase().match(/[\p{L}\p{N}+#.-]{2,}/gu) ?? []) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

export function selectCandidates(body, notes, limit = 20) {
  const sourceWords = new Set(wordCounts(body).keys());
  return notes
    .map((note) => ({
      note,
      score: [...wordCounts(`${note.text ?? ''} ${note.title ?? ''} ${note.summary ?? ''}`)]
        .reduce((total, [word, count]) => total + (sourceWords.has(word) ? count : 0), 0),
    }))
    .sort((a, b) => b.score - a.score || a.note.path.localeCompare(b.note.path, 'ko'))
    .slice(0, limit)
    .map(({ note }) => note);
}

export function isLocalOnly(relativePath, data, folders) {
  if (data.local_only === true) return true;
  const normalizePath = (value) => value.replaceAll('\\', '/').replace(/^\.\//u, '')
    .normalize('NFC').toLowerCase();
  const normalized = normalizePath(relativePath);
  return folders.some((folder) => {
    const base = normalizePath(folder).replace(/\/$/u, '');
    return normalized === base || normalized.startsWith(`${base}/`);
  });
}

export function nextFailure(previousAttempts) {
  const attempts = Math.max(0, Number(previousAttempts) || 0) + 1;
  return { attempts, action: attempts >= 3 ? 'review' : 'retry' };
}
