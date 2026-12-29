import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

import { parseNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';
import { completeJson } from './provider.js';
import { publicTagSuggestionMessages } from './public-input.js';
import { applyTransaction } from './vault.js';

export const SUGGESTION_FILE = '태그 제안.md';
const GROUP_TAG = /^비교\/[^\s`,#[\]|]+$/u;
const FEATURE_TAG = /^(?:특성|생태계)\/[^\s`,#[\]|]+$/u;
const MAX_GROUPS = 2;
const MAX_FEATURES = 8;
const MIN_QUOTE = 6;
const ITEM = /^- \[([ xX])\] \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/u;
const HEADER = `---
title: 태그 제안
---

# 태그 제안

새 노트에 어울릴 것으로 보이는 비교 태그입니다. 체크하면 잠시 뒤 노트에 태그가 붙고 목록에서 사라집니다.

- 일부만 원하면 빼고 싶은 태그 줄을 지운 다음 체크합니다.
- 제안이 맞지 않으면 항목을 통째로 지웁니다.

## 확인할 제안

`;

const fail = (code) => Object.assign(new Error(code), { code });
const fold = (value) => value.normalize('NFC').toLowerCase();
const inside = (value, root) => value === root || value.startsWith(`${root}/`);

export const suggestionPath = (config) => `${config.paths.review}/${SUGGESTION_FILE}`;

export function compileTagVocabulary(raw) {
  if (raw?.version !== 1 || !Array.isArray(raw.groups) || raw.groups.length === 0) throw fail('invalid_tag_vocabulary');
  const groups = new Map();
  for (const entry of raw.groups) {
    const features = entry?.features ?? [];
    if (!GROUP_TAG.test(entry?.name ?? '') || groups.has(entry.name)
      || !Array.isArray(features) || features.some((tag) => typeof tag !== 'string' || !FEATURE_TAG.test(tag))) throw fail('invalid_tag_vocabulary');
    groups.set(entry.name, new Set(features));
  }
  return groups;
}

// The vocabulary lives beside config.json: it follows the owner's tables, not this repository.
export async function loadTagVocabulary(stateRoot) {
  let raw;
  try { raw = YAML.parse(await readFile(path.join(stateRoot, 'comparison-tags.yaml'), 'utf8')); } catch (cause) {
    throw Object.assign(fail(cause.code === 'ENOENT' ? 'tag_vocabulary_missing' : 'invalid_tag_vocabulary'), { cause });
  }
  return compileTagVocabulary(raw);
}

const comparable = (value) => value.normalize('NFKC').toLowerCase().replace(/[\s*_`"'“”‘’\\]+/gu, '');

// Keeps only tags the vocabulary defines and only when the quoted words are really in the source.
export function normalizeTagSuggestion(value, { vocabulary, evidenceText }) {
  if (!Array.isArray(value?.groups)) throw fail('malformed_ai_response');
  const source = comparable(evidenceText);
  const quoted = (item) => typeof item?.quote === 'string' && comparable(item.quote).length >= MIN_QUOTE && source.includes(comparable(item.quote));
  const used = new Set();
  const result = [];
  for (const group of value.groups) {
    const allowed = vocabulary.get(group?.tag);
    if (!allowed || used.has(group.tag) || result.length === MAX_GROUPS) continue;
    used.add(group.tag);
    const features = [];
    for (const item of Array.isArray(group.features) ? group.features : []) {
      if (!allowed.has(item?.tag) || used.has(item.tag) || !quoted(item) || features.length === MAX_FEATURES) continue;
      used.add(item.tag);
      features.push({ tag: item.tag, quote: item.quote });
    }
    if (quoted(group) || features.length) result.push({ tag: group.tag, quote: quoted(group) ? group.quote : null, features });
  }
  return result;
}

// Source text is untrusted: drop anything Obsidian could render as a link, embed or markup.
const plain = (value, limit) => {
  const text = value.normalize('NFC').replace(/[[\]<>`*_|#$%~\\]/gu, '').replace(/\s+/gu, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

function renderItem(relativePath, title, groups) {
  const target = relativePath.replace(/\.md$/iu, '');
  const lines = [`- [ ] [[${target}|${plain(title, 120) || path.posix.basename(target)}]]`];
  for (const { tag, quote } of groups.flatMap((group) => [group, ...group.features])) {
    lines.push(`    - \`${tag}\`${quote ? ` — ${plain(quote, 100)}` : ''}`);
  }
  return lines;
}

// An item is its checkbox line plus the indented lines below it.
export function parseSuggestions(text) {
  const lines = text.split('\n');
  const items = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(ITEM);
    if (!match) continue;
    let end = index + 1;
    while (end < lines.length && /^\s+\S/u.test(lines[end])) end += 1;
    const tags = lines.slice(index + 1, end)
      .map((line) => line.match(/^\s+[-*] `([^`]+)`/u)?.[1])
      .filter((tag) => tag && (GROUP_TAG.test(tag) || FEATURE_TAG.test(tag)));
    items.push({ start: index, end, checked: match[1] !== ' ', target: match[2].trim(), tags: [...new Set(tags)] });
    index = end - 1;
  }
  return { lines, items };
}

export async function readOptional(config, relativePath) {
  try { return await readFile(await resolveSafeVaultPath(config.vault_path, relativePath), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function assertTaggable(config, relativePath, data) {
  const folded = fold(relativePath);
  const blocked = [config.paths.review, ...(config.local_only_folders ?? [])].some((root) => inside(folded, fold(root)));
  if (blocked || ![config.paths.inbox, config.paths.notes].some((root) => inside(relativePath, root))
    || ['local_only', 'classification_locked'].some((key) => Object.hasOwn(data, key) && data[key] !== false)) throw fail('protected_note');
}

async function recordSuggestion({ config, stateRoot, relativePath, title, groups }) {
  const file = suggestionPath(config);
  for (let attempt = 0; ; attempt += 1) {
    const current = await readOptional(config, file);
    const { lines, items } = parseSuggestions(current ?? HEADER);
    const target = relativePath.replace(/\.md$/iu, '');
    const existing = items.find((item) => item.target === target);
    if (existing?.checked) return 'already_approved';
    const at = existing?.start ?? items[0]?.start ?? lines.length - 1;
    lines.splice(at, existing ? existing.end - existing.start : 0, ...renderItem(relativePath, title, groups));
    try {
      await applyTransaction({ vaultRoot: config.vault_path, stateRoot, writes: new Map([[file, lines.join('\n')]]), expected: new Map([[file, current]]) });
      return 'suggested';
    } catch (error) {
      if (error.code !== 'stale_transaction' || attempt === 2) throw error;
    }
  }
}

export async function suggestTags({ config, stateRoot, relativePath, publicEvidence, complete = completeJson, dryRun = false }) {
  if (/[[\]|#^]/u.test(relativePath)) return { status: 'unlinkable_path' };
  const text = await readOptional(config, relativePath);
  if (text === null) return { status: 'note_missing' };
  const { data } = parseNote(text);
  assertTaggable(config, relativePath, data);
  if ([data.tags].flat().some((tag) => String(tag).startsWith('비교/'))) return { status: 'already_tagged' };
  const vocabulary = await loadTagVocabulary(stateRoot);
  const normalize = (value) => normalizeTagSuggestion(value, { vocabulary, evidenceText: publicEvidence.text });
  const completion = await complete({
    providers: config.providers,
    inputPolicy: 'verified_public_source',
    messages: publicTagSuggestionMessages(publicEvidence, [...vocabulary].map(([tag, features]) => ({ tag, features: [...features] }))),
    timeoutMs: 600_000,
    validate: normalize,
  });
  const groups = normalize(completion.value);
  if (!groups.length) return { status: 'no_match' };
  if (dryRun) return { status: 'dry-run', groups };
  const title = typeof data.title === 'string' ? data.title : path.posix.basename(relativePath, '.md');
  return { status: await recordSuggestion({ config, stateRoot, relativePath, title, groups }), groups };
}
