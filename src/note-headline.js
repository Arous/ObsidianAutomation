import { parseNote, updateFrontmatter } from './note.js';

// Shorter text is a label rather than a summary; longer text is a whole paragraph.
const SUMMARY_MIN = 25;
const SUMMARY_MAX = 330;

const FENCE = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|$(?![\s\S]))/gmu;
const HEADING = /^# (.+)$/mu;
const ABSTRACT = /^> ?\[!(?:abstract|summary|tldr)\][+-]?([^\n]*)\n((?:>[^\n]*\n?)*)/imu;
const LABELLED = /\*\*\s*(?:핵심|주장|한 줄 요약|요약)\s*[:：]?\s*\*\*\s*[:：·—–-]*\s*([\s\S]*?)(?=\n\s*(?:-\s*)?\*\*(?:주의|판정|판단|핵심)|\*\*(?:주의|판정)|\n\s*\n|$(?![\s\S]))/u;
// Matches a box title written as a full sentence rather than a label such as "한눈에 보기".
const SENTENCE_END = /[.]\s*(?:\[\^[^\]]+\]\s*)*$/u;
const SENTENCE_BREAK = /(?<=[다요음임함됨]\.)\s+|(?<=\.\)) +/u;

function plain(text) {
  return text
    .replace(/\[\^[^\]]+\]/gu, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/\[\[(?:[^\]|]+\|)?([^\]]+)\]\]/gu, '$1')
    .replace(/[*`]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Copies what the note already says. A note without a heading or an abstract box gets
// nothing, because a guessed summary would look the same as a stated one.
export function deriveHeadline(body) {
  const text = body.normalize('NFC').replace(/\r\n/gu, '\n').replace(FENCE, '');
  const title = plain(text.match(HEADING)?.[1] ?? '');
  const [, lead = '', rest = ''] = text.match(ABSTRACT) ?? [];
  const abstract = rest.replace(/^> ?/gmu, '');
  const labelled = abstract.match(LABELLED)?.[1] ?? '';
  const summary = [SENTENCE_END.test(lead) ? lead : '', labelled, abstract]
    .map((part) => plain(part).split(SENTENCE_BREAK).find(Boolean) ?? '')
    .find(Boolean) ?? '';
  const usable = summary.length >= SUMMARY_MIN && summary.length <= SUMMARY_MAX && !/^[-|#]/u.test(summary);
  return { ...(title ? { title } : {}), ...(usable ? { summary } : {}) };
}

export function addHeadline(text, { maxBytes }) {
  const { data, body } = parseNote(text);
  const missing = Object.entries(deriveHeadline(body)).filter(([key]) => !Object.hasOwn(data, key));
  if (!missing.length) return text;
  const next = updateFrontmatter(text, Object.fromEntries(missing));
  return Buffer.byteLength(next) > maxBytes ? text : next;
}
