import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { loadConfig, stateRoot } from '../src/config.js';
import { applyTransaction } from '../src/vault.js';
import { resolveSafeVaultPath } from '../src/paths.js';
import { loadTaxonomy } from '../src/taxonomy.js';
import YAML from 'yaml';

const apply = process.argv.includes('--apply');

const config = await loadConfig();
const taxonomy = await loadTaxonomy();
const basesRoot = await resolveSafeVaultPath(config.vault_path, config.paths.bases);
const obsolete = new Set(taxonomy.migration?.obsolete_bases ?? []);

const writes = new Map();
const expected = new Map();
for (const entry of await readdir(basesRoot, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.base')) continue;
  if (obsolete.has(entry.name)) continue;
  const relativePath = `${config.paths.bases}/${entry.name}`;
  const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
  const text = await readFile(filePath, 'utf8');
  let doc;
  try {
    doc = YAML.parseDocument(text);
  } catch {
    console.log(`  skip (unparseable): ${relativePath}`);
    continue;
  }
  const properties = doc.get('properties');
  if (properties?.has?.('note.verdict')) continue;
  doc.setIn(['properties', 'note.verdict'], { displayName: '판정' });
  const next = `${String(doc).trimEnd()}\n`;
  writes.set(relativePath, next);
  expected.set(relativePath, text);
}

console.log(`bases to update: ${writes.size}`);
for (const relativePath of writes.keys()) console.log(`  ${relativePath}`);
if (!apply) {
  console.log('dry-run: no files written. Run with --apply to commit.');
  process.exit(0);
}
if (writes.size === 0) process.exit(0);
const transactionId = await applyTransaction({ vaultRoot: config.vault_path, stateRoot: stateRoot(), writes, expected });
console.log(`applied: ${transactionId}`);
