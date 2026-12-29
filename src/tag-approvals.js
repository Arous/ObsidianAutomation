import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { parseNote, updateFrontmatter } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { readPublicInput } from './public-input.js';
import { assertTaggable, parseSuggestions, readOptional, suggestionPath } from './tag-suggestions.js';
import { applyTransaction } from './vault.js';

const COMPARISON = /^(?:비교|특성|생태계)\//u;
const REASONS = {
  note_not_found: '노트를 찾지 못했습니다',
  unsafe_path: '볼트 밖을 가리키는 링크입니다',
  protected_note: '로컬 전용이거나 잠긴 노트입니다',
  no_tags: '붙일 태그가 없습니다',
  note_too_large: '노트가 크기 한도를 넘습니다',
};
const fail = (code) => Object.assign(new Error(code), { code });

// Obsidian may shorten the link when a note moves, so fall back to a unique file name.
async function locate(config, target) {
  const wanted = target.toLowerCase().endsWith('.md') ? target : `${target}.md`;
  if (wanted.includes('/') && await readOptional(config, wanted) !== null) return wanted;
  const name = path.posix.basename(wanted).normalize('NFC');
  const found = [];
  for (const root of [config.paths.inbox, config.paths.notes]) {
    const entries = await readdir(await resolveSafeVaultPath(config.vault_path, root), { recursive: true }).catch(() => []);
    found.push(...entries.filter((entry) => path.basename(entry).normalize('NFC') === name).map((entry) => `${root}/${entry.split(path.sep).join('/')}`));
  }
  if (found.length !== 1) throw fail('note_not_found');
  return found[0];
}

function addTags(text, tags, maxBytes) {
  const { tags: existing } = parseNote(text).data;
  const current = typeof existing === 'string' ? existing.split(/[,\s]+/u).filter(Boolean) : [existing ?? []].flat();
  if (tags.every((tag) => current.includes(tag))) return text;
  const merged = [...new Set([...current.filter((tag) => COMPARISON.test(tag)), ...tags, ...current])];
  const next = updateFrontmatter(text, { tags: merged });
  if (Buffer.byteLength(next) > maxBytes) throw fail('note_too_large');
  return next;
}

async function plan({ config, stateRoot }) {
  const file = suggestionPath(config);
  const review = await readOptional(config, file);
  const { lines, items } = parseSuggestions(review ?? '');
  const writes = new Map();
  const expected = new Map();
  const outcome = { applied: [], rejected: [], deferred: [] };
  for (const item of items.filter(({ checked }) => checked).reverse()) {
    try {
      const notePath = await locate(config, item.target);
      const text = writes.get(notePath) ?? await readOptional(config, notePath);
      assertTaggable(config, notePath, parseNote(text).data);
      if (!item.tags.length) throw fail('no_tags');
      // A queued note is classified only while its bytes still match, so wait for that first.
      if (await readPublicInput({ config, stateRoot, relativePath: notePath })) { outcome.deferred.push(notePath); continue; }
      const next = addTags(text, item.tags, config.max_note_bytes);
      if (!expected.has(notePath)) expected.set(notePath, text);
      if (next !== text) writes.set(notePath, next);
      lines.splice(item.start, item.end - item.start);
      outcome.applied.push(notePath);
    } catch (error) {
      if (!REASONS[error.code] && error.code !== 'invalid_yaml') throw error;
      const kept = lines.slice(item.start + 1, item.end).filter((line) => !/^\s+- ⚠️/u.test(line));
      lines.splice(item.start, item.end - item.start, lines[item.start].replace(/^- \[[xX]\]/u, '- [ ]'), ...kept, `    - ⚠️ 적용하지 못했습니다: ${REASONS[error.code] ?? '노트 속성을 읽지 못했습니다'}`);
      outcome.rejected.push({ target: item.target, error: error.code });
    }
  }
  if (outcome.applied.length || outcome.rejected.length) {
    writes.set(file, lines.join('\n'));
    expected.set(file, review);
  }
  return { writes, expected, outcome };
}

// Moves the tags of every ticked item into its note and drops the item, in one transaction.
export async function applyApprovedTags({ config, stateRoot }) {
  for (let attempt = 0; ; attempt += 1) {
    const { writes, expected, outcome } = await plan({ config, stateRoot });
    if (!writes.size) return { status: outcome.deferred.length ? 'deferred' : 'idle', ...outcome };
    try {
      const transactionId = await applyTransaction({ vaultRoot: config.vault_path, stateRoot, writes, expected });
      return { status: outcome.applied.length ? 'applied' : 'rejected', ...outcome, transaction_id: transactionId };
    } catch (error) {
      if (error.code !== 'stale_transaction' || attempt === 2) throw error;
    }
  }
}
