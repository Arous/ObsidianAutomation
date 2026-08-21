import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export class UnsafePathError extends Error {
  constructor(message = 'unsafe path') {
    super(message);
    this.code = 'unsafe_path';
  }
}

function validateSegment(value) {
  if (typeof value !== 'string') throw new UnsafePathError();
  const segment = value.trim();
  if (!segment || segment.startsWith('.') || /[\\\/:#\^\[\]\|\0-\x1f\x7f]/u.test(segment)) {
    throw new UnsafePathError();
  }
  if (Buffer.byteLength(segment) > 255) throw new UnsafePathError('path component exceeds 255 bytes');
  return segment;
}

export function validateFolderPath(value, { maxDepth = 4 } = {}) {
  const segments = Array.isArray(value) ? value : typeof value === 'string' ? value.split('/') : [];
  if (!segments.length || segments.length > maxDepth) throw new UnsafePathError();
  return segments.map(validateSegment).join('/');
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function resolveSafeVaultPath(vaultRoot, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) throw new UnsafePathError();
  const segments = relativePath.split('/');
  if (!segments.length) throw new UnsafePathError();
  if (segments.some((segment) => Buffer.byteLength(segment) > 255)) throw new UnsafePathError();
  segments.forEach(validateSegment);

  const displayRoot = path.resolve(vaultRoot);
  const displayCandidate = path.resolve(displayRoot, ...segments);
  if (!inside(displayRoot, displayCandidate)) throw new UnsafePathError();
  const root = await realpath(displayRoot);
  const candidate = path.resolve(root, ...segments);
  if (!inside(root, candidate) || Buffer.byteLength(candidate) > 1024) throw new UnsafePathError();

  let existing = candidate;
  while (existing !== root) {
    try {
      await lstat(existing);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      existing = path.dirname(existing);
    }
  }
  const existingReal = await realpath(existing);
  if (!inside(root, existingReal)) throw new UnsafePathError('symlink escapes vault');
  return displayCandidate;
}

function filename(title, suffix = '') {
  const stem = validateSegment(title.replace(/\.md$/iu, '').trim());
  const value = `${stem}${suffix}.md`;
  if (Buffer.byteLength(value) > 255) throw new UnsafePathError('filename exceeds 255 bytes');
  return value;
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function chooseMarkdownPath(directory, title, { date = new Date().toISOString().slice(0, 10) } = {}) {
  let candidate = path.join(directory, filename(title));
  if (!(await exists(candidate))) return candidate;

  candidate = path.join(directory, filename(title, ` - ${date}`));
  if (!(await exists(candidate))) return candidate;

  for (let number = 2; ; number += 1) {
    candidate = path.join(directory, filename(title, ` - ${date} (${number})`));
    if (!(await exists(candidate))) return candidate;
  }
}
