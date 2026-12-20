import { createHash } from 'node:crypto';
import YAML from 'yaml';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const BOM = '\uFEFF';

export class NoteError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export function parseNote(text) {
  const bom = text.startsWith(BOM) ? BOM : '';
  const source = bom ? text.slice(1) : text;
  const match = source.match(FRONTMATTER);
  if (!match && /^---\r?\n/u.test(source)) throw new NoteError('invalid_yaml', 'unterminated frontmatter');
  const document = YAML.parseDocument(match?.[1] ?? '{}');
  if (document.errors.length) throw new NoteError('invalid_yaml', document.errors[0].message);
  const data = document.toJS() ?? {};
  if (Array.isArray(data) || typeof data !== 'object') {
    throw new NoteError('invalid_yaml', 'frontmatter must be a mapping');
  }
  return { data, body: match ? source.slice(match[0].length) : source, document, bom };
}

export function validateNote(text, { maxBytes = 102_400 } = {}) {
  if (Buffer.byteLength(text) > maxBytes) throw new NoteError('note_too_large');
  const note = parseNote(text);
  if (!note.body.trim()) throw new NoteError('empty_body');
  return note;
}

export function updateFrontmatter(text, patch) {
  const note = parseNote(text);
  for (const [key, value] of Object.entries(patch)) note.document.set(key, value);
  return `${note.bom}---\n${note.document.toString({ lineWidth: 0 }).trimEnd()}\n---\n${note.body}`;
}

export function contentHash(text) {
  return createHash('sha256').update(parseNote(text).body).digest('hex');
}
