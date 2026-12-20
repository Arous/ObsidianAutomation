import { NoteError, parseNote, validateNote } from './note.js';

export function planFrontmatterRepair(text, { field, maxBytes = 102_400 } = {}) {
  if (field !== 'source_title') throw new NoteError('invalid_repair_field');
  if (Buffer.byteLength(text) > maxBytes) throw new NoteError('note_too_large');
  let invalid = false;
  try {
    parseNote(text);
  } catch (error) {
    if (error.code !== 'invalid_yaml') throw new NoteError('repair_not_applicable');
    invalid = true;
  }
  if (!invalid) throw new NoteError('repair_not_applicable');

  const frontmatter = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/u.exec(text);
  if (!frontmatter) throw new NoteError('repair_not_applicable');
  const lines = [...frontmatter[2].matchAll(/^source_title:([ \t]+)([^\r\n]*)/gmu)];
  if (lines.length !== 1) throw new NoteError('repair_not_applicable');
  const line = lines[0];
  const value = line[2].trimEnd();
  if (!/:[ \t]/u.test(value) || /^[\s'"!&*\[\]{}|>@`%#]/u.test(value)
    || /^[-?:](?:\s|$)/u.test(value) || /(?:^|\s)#/u.test(value)
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new NoteError('repair_not_applicable');
  }

  const start = frontmatter[1].length + line.index + 'source_title:'.length + line[1].length;
  const repaired = text.slice(0, start) + JSON.stringify(value) + text.slice(start + value.length);
  try {
    validateNote(repaired, { maxBytes });
  } catch (error) {
    if (error.code === 'note_too_large' || error.code === 'empty_body') throw new NoteError(error.code);
    throw new NoteError('repair_not_applicable');
  }
  return repaired;
}
