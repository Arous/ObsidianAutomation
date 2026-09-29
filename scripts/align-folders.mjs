import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { loadConfig, stateRoot } from '../src/config.js';
import { verifyVaultBinding } from '../src/doctor.js';
import { parseNote } from '../src/note.js';
import { chooseMarkdownPath, resolveSafeVaultPath } from '../src/paths.js';
import { applyTransaction, moveWithObsidian } from '../src/vault.js';
import { loadTaxonomy } from '../src/taxonomy.js';

const apply = process.argv.includes('--apply');
const DEFAULT_SUBFOLDER = '개발 도구';

const config = await loadConfig();
const taxonomy = await loadTaxonomy();
const notesRoot = config.paths.notes;

function localDate(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth())}-${pad(now.getDate())}`;
}

const mismatches = [];
const rootPath = await resolveSafeVaultPath(config.vault_path, notesRoot);
const queue = [rootPath];
while (queue.length) {
  const directory = queue.pop();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      queue.push(absolute);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLocaleLowerCase().endsWith('.md')) continue;
    let note;
    try {
      note = parseNote(await readFile(absolute, 'utf8'));
    } catch {
      continue;
    }
    if (note.data.classification_locked === true) continue;
    const relativePath = path.relative(config.vault_path, absolute).split(path.sep).join('/');
    const segments = relativePath.slice(`${notesRoot}/`.length).split('/').slice(0, -1);
    const folderDomain = segments[0];
    const declared = note.data.primary_domain;
    if (typeof declared !== 'string' || !taxonomy.primaryDomains.has(declared) || declared === folderDomain) continue;
    mismatches.push({
      relativePath,
      declared,
      folderDomain,
      title: note.data.title ?? path.basename(absolute, '.md'),
    });
  }
}

console.log(`folder/domain mismatches: ${mismatches.length}`);
for (const mismatch of mismatches) {
  console.log(`  ${mismatch.folderDomain} -> ${mismatch.declared} | ${mismatch.relativePath.slice(0, 84)}`);
}
if (mismatches.length === 0) process.exit(0);

const now = new Date();
const moves = [];
for (const mismatch of mismatches) {
  const destinationDirectory = `${notesRoot}/${mismatch.declared}/${DEFAULT_SUBFOLDER}`;
  await mkdir(await resolveSafeVaultPath(config.vault_path, destinationDirectory), { recursive: true });
  const destinationAbsolute = await chooseMarkdownPath(
    await resolveSafeVaultPath(config.vault_path, destinationDirectory),
    mismatch.title,
    { date: localDate(now) },
  );
  const destination = path.relative(config.vault_path, destinationAbsolute).split(path.sep).join('/');
  moves.push({ from: mismatch.relativePath, to: destination });
}
for (const move of moves) console.log(`  move: ${move.from}\n    -> ${move.to}`);

if (!apply) {
  console.log('dry-run: no files moved. Run again with --apply to commit.');
  process.exit(0);
}

const moveFile = async (from, to) => {
  await verifyVaultBinding(config);
  await moveWithObsidian({ vaultName: config.vault_name, from, to });
};
const applied = [];
for (const move of moves) {
  const transactionId = await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot: stateRoot(),
    writes: new Map(),
    expected: new Map(),
    move,
    moveFile,
  });
  applied.push(transactionId);
  console.log(`applied: ${transactionId} (${move.from} -> ${move.to})`);
}
console.log(`transactions: ${applied.length}`);
