const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/u;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const ARXIV_ID_CORE = '(\\d{4}\\.\\d{4,5})(v\\d+)?';
const ARXIV_ABS_HTML_RE = new RegExp(`^\\/(?:abs|html)\\/${ARXIV_ID_CORE}\\/?$`, 'u');
const ARXIV_PDF_RE = new RegExp(`^\\/pdf\\/${ARXIV_ID_CORE}(?:\\.pdf)?\\/?$`, 'u');
const HF_PAPERS_RE = new RegExp(`^\\/papers\\/${ARXIV_ID_CORE}\\/?$`, 'u');

const GITHUB_OWNER_RE = /^[A-Za-z0-9-]{1,39}$/u;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/u;
const TRACKING_PARAM_RE = /^(?:utm_.*|si|fbclid|gclid)$/iu;

function parseUrl(source) {
  try {
    return new URL(source);
  } catch {
    return null;
  }
}

function hasDisallowedAuthorityOrFragment(url) {
  return Boolean(url.username || url.password || url.port || url.hash);
}

function decodeSegment(segment) {
  let decoded;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
    return null;
  }
  return decoded;
}

function validateSafeSegment(segment, { forbidLeadingDash = false } = {}) {
  const decoded = decodeSegment(segment);
  if (!decoded) return null;
  if (forbidLeadingDash && (segment.startsWith('-') || decoded.startsWith('-'))) return null;
  return decoded;
}

function validateSafePath(rawPath) {
  const segments = rawPath.split('/');
  const decodedSegments = [];
  for (const segment of segments) {
    const decoded = decodeSegment(segment);
    if (!decoded) return null;
    decodedSegments.push(decoded);
  }
  return decodedSegments.join('/');
}

/**
 * Extract an 11-character YouTube video ID from supported HTTPS YouTube URLs.
 */
export function extractYoutubeVideoId(source) {
  const url = parseUrl(source);
  if (!url || url.protocol !== 'https:' || hasDisallowedAuthorityOrFragment(url)) return null;

  const host = url.hostname.toLowerCase();
  let videoId = null;

  if (host === 'youtu.be') {
    const match = /^\/([A-Za-z0-9_-]{11})\/?$/u.exec(url.pathname);
    if (match) videoId = match[1];
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (/^\/watch\/?$/u.test(url.pathname)) {
      const candidates = url.searchParams.getAll('v');
      if (candidates.length === 1 && YOUTUBE_ID_RE.test(candidates[0])) {
        videoId = candidates[0];
      }
    } else {
      const match = /^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})\/?$/u.exec(url.pathname);
      if (match) videoId = match[1];
    }
  }

  if (!videoId) return null;
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/**
 * Extract a modern arXiv paper identifier from arXiv or Hugging Face Papers URLs.
 */
export function extractArxivId(source) {
  const url = parseUrl(source);
  if (!url || url.protocol !== 'https:' || hasDisallowedAuthorityOrFragment(url) || url.search) return null;

  const host = url.hostname.toLowerCase();
  let match = null;
  if (host === 'arxiv.org') {
    match = ARXIV_ABS_HTML_RE.exec(url.pathname) ?? ARXIV_PDF_RE.exec(url.pathname);
  } else if (host === 'huggingface.co') {
    match = HF_PAPERS_RE.exec(url.pathname);
  }

  if (!match) return null;
  const baseId = match[1];
  const version = match[2] ?? '';
  const id = `${baseId}${version}`;
  return {
    id,
    baseId,
    canonicalUrl: `https://arxiv.org/abs/${id}`,
  };
}

/**
 * Parse supported public GitHub repository, blob, tree, or release URLs.
 */
export function parseGithubUrl(source) {
  if (typeof source === 'string') {
    const rawPath = source.split(/[?#]/u, 1)[0].replace(/^https?:\/\/[^/]*/iu, '');
    if (rawPath.split('/').some((seg) => /^(?:\.|%2e){1,2}$/iu.test(seg))) return null;
  }
  const url = parseUrl(source);
  if (!url || url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com'
    || hasDisallowedAuthorityOrFragment(url) || url.search) {
    return null;
  }

  const trimmedPath = url.pathname.replace(/\/+$/u, '');
  const parts = trimmedPath ? trimmedPath.slice(1).split('/') : [];
  if (parts.length < 2) return null;

  const [owner, rawRepo, ...rest] = parts;
  if (!GITHUB_OWNER_RE.test(owner) || owner.startsWith('-')) return null;
  if (!GITHUB_REPO_RE.test(rawRepo) || rawRepo === '.' || rawRepo === '..') return null;

  if (rest.length === 0) {
    const repo = rawRepo.replace(/\.git$/u, '');
    if (!repo || repo === '.' || repo === '..') return null;
    return { owner, repo, kind: 'repo' };
  }

  const repo = rawRepo;
  if (rest[0] === 'blob' && rest.length >= 3) {
    const ref = validateSafeSegment(rest[1], { forbidLeadingDash: true });
    const filePath = validateSafePath(rest.slice(2).join('/'));
    if (!ref || !filePath) return null;
    return { owner, repo, kind: 'blob', ref, filePath };
  }

  if (rest[0] === 'tree' && rest.length >= 2) {
    const ref = validateSafeSegment(rest[1], { forbidLeadingDash: true });
    if (!ref) return null;
    if (rest.length === 2) return { owner, repo, kind: 'tree', ref };
    const filePath = validateSafePath(rest.slice(2).join('/'));
    if (!filePath) return null;
    return { owner, repo, kind: 'tree', ref, filePath };
  }

  if (rest[0] === 'releases' && rest[1] === 'tag' && rest.length === 3) {
    let tag;
    try {
      tag = decodeURIComponent(rest[2]);
    } catch {
      return null;
    }
    if (!tag || tag === '.' || tag === '..' || rest[2].startsWith('-') || tag.startsWith('-')
      || tag.includes('/') || tag.includes('\\')) {
      return null;
    }
    return { owner, repo, kind: 'release', tag };
  }

  return null;
}

function cleanQuery(searchParams) {
  const kept = new URLSearchParams();
  for (const [key, value] of searchParams.entries()) {
    if (!TRACKING_PARAM_RE.test(key)) kept.append(key, value);
  }
  const serialized = kept.toString();
  return serialized ? `?${serialized}` : '';
}

/**
 * Compute a unified canonical identity key for duplicate source detection.
 */
export function canonicalSourceIdentity(source) {
  const youtube = extractYoutubeVideoId(source);
  if (youtube) return youtube.canonicalUrl;

  const arxiv = extractArxivId(source);
  if (arxiv) return `https://arxiv.org/abs/${arxiv.baseId}`;

  const url = parseUrl(source);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;

  const host = url.hostname.toLowerCase();
  if (host === 'github.com') {
    const parts = url.pathname.replace(/\/+$/u, '').split('/').filter(Boolean);
    if (parts.length >= 2 && GITHUB_OWNER_RE.test(parts[0]) && !parts[0].startsWith('-')
      && GITHUB_REPO_RE.test(parts[1]) && parts[1] !== '.' && parts[1] !== '..') {
      const owner = parts[0].toLowerCase();
      const rest = parts.slice(2);
      const repo = (rest.length === 0 ? parts[1].replace(/\.git$/iu, '') : parts[1]).toLowerCase();
      if (repo && repo !== '.' && repo !== '..') {
        const restPath = rest.length > 0 ? `/${rest.join('/')}` : '';
        return `https://github.com/${owner}/${repo}${restPath}${cleanQuery(url.searchParams)}`;
      }
    }
  }

  const normalized = new URL(url.href);
  normalized.hash = '';
  normalized.search = cleanQuery(normalized.searchParams);
  return normalized.toString();
}
