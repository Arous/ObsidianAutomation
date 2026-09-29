import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { loadTaxonomy, taxonomyKey } from '../src/taxonomy.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 ? process.argv[index + 1] : fallback;
}

const mapPath = argValue('--map', path.join(PROJECT_ROOT, 'config', 'consolidation-map.yaml'));
const sourcePath = argValue('--source', path.join(PROJECT_ROOT, 'config', 'taxonomy.yaml'));
const outPath = argValue('--out', sourcePath);

const CATEGORY_HINTS = [
  [/(security|privacy|sandbox|guardrail|benchmark|observability|performance|cost|access|qa|test)/iu, 'quality'],
  [/(proxy|streaming|hook|oauth|protocol|api$)/iu, 'interface'],
  [/(memory|context|rag|graph|harness|agent|knowledge)/iu, 'architecture'],
];

function tagCategory(target) {
  for (const [pattern, category] of CATEGORY_HINTS) {
    if (pattern.test(target)) return category;
  }
  return 'workflow';
}

const map = YAML.parse(await readFile(mapPath, 'utf8'));
const raw = YAML.parse(await readFile(sourcePath, 'utf8'));

const tagGroups = new Map();
const topicGroups = new Map();
const entityEntries = [];
const dropEntries = [];

for (const action of map.actions) {
  const sources = action.values.filter((value) => taxonomyKey(value) !== taxonomyKey(action.target));
  if (action.action === 'merge' && action.role === 'tags') {
    const group = tagGroups.get(action.target) ?? { name: action.target, aliases: new Set() };
    for (const value of sources) group.aliases.add(value);
    tagGroups.set(action.target, group);
  } else if (action.action === 'merge' && action.role === 'topics') {
    const group = topicGroups.get(action.target) ?? { name: action.target, aliases: new Set() };
    for (const value of sources) group.aliases.add(value);
    topicGroups.set(action.target, group);
  } else if (action.action === 'to-entity') {
    entityEntries.push({ name: action.target, aliases: sources });
  } else if (action.action === 'drop') {
    dropEntries.push({ value: action.target, aliases: sources });
  }
}

const existingTagNames = new Set(raw.tags.entries.map(({ name }) => taxonomyKey(name)));
const existingTopicNames = new Set(raw.topics.entries.map(({ name }) => taxonomyKey(name)));
const existingEntityNames = new Set(raw.entities.entries.map(({ name }) => taxonomyKey(name)));
const existingDropNames = new Set(raw.drop.map(({ value }) => taxonomyKey(value)));

let added = { tags: 0, topics: 0, entities: 0, drop: 0 };
for (const [name, group] of tagGroups) {
  if (existingTagNames.has(taxonomyKey(name))) continue;
  raw.tags.entries.push({ name, category: tagCategory(name), status: 'active', priority: 40, aliases: [...group.aliases] });
  added.tags += 1;
}
for (const [name, group] of topicGroups) {
  if (existingTopicNames.has(taxonomyKey(name))) continue;
  raw.topics.entries.push({ name, domain: 'shared', status: 'active', priority: 40, aliases: [...group.aliases] });
  added.topics += 1;
}
for (const entry of entityEntries) {
  if (existingEntityNames.has(taxonomyKey(entry.name))) continue;
  raw.entities.entries.push({ name: entry.name, aliases: entry.aliases });
  added.entities += 1;
}
for (const entry of dropEntries) {
  if (existingDropNames.has(taxonomyKey(entry.value))) continue;
  raw.drop.push(entry);
  added.drop += 1;
}

const sourceText = await readFile(sourcePath, 'utf8');
const header = sourceText.match(/^(#[^\n]*\n)+/u)?.[0] ?? '';
const serialized = `${header}${YAML.stringify(raw, { lineWidth: 200 })}`;
await writeFile(outPath, serialized, 'utf8');

const compiled = await loadTaxonomy(outPath);
console.log(`baked into ${outPath}: +tags ${added.tags}, +topics ${added.topics}, +entities ${added.entities}, +drop ${added.drop}`);
console.log(`compiled routes: ${compiled.routes.size}, verdict: ${compiled.verdict?.values?.join('|')}`);
