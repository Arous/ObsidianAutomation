import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { completeJson } from '../src/provider.js';
import { loadConfig, configWithSecrets, stateRoot } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { resolveSafeVaultPath } from '../src/paths.js';
import { applyTransaction } from '../src/vault.js';

const apply = process.argv.includes('--apply');
const fromPlan = process.argv.includes('--from-plan');
const VERDICTS = ['adopted', 'trial', 'hold', 'avoid'];
const BATCH = 20;

const config = await configWithSecrets(await loadConfig());
const notesRoot = await resolveSafeVaultPath(config.vault_path, config.paths.notes);

const candidates = [];
const queue = [notesRoot];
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
    if (note.data.local_only === true) continue;
    const tags = Array.isArray(note.data.tags) ? note.data.tags : [];
    const judged = tags.includes('도입-평가') || tags.includes('도입-실험');
    if (!judged) continue;
    candidates.push({
      path: path.relative(config.vault_path, absolute).split(path.sep).join('/'),
      title: note.data.title ?? path.basename(absolute, '.md'),
      summary: note.data.summary ?? '',
      reason: note.data.classification_reason ?? '',
      existing: tags.includes('도입-실험') ? '도입-실험' : '도입-평가',
    });
  }
}

console.log(`verdict candidates: ${candidates.length}`);

if (candidates.length === 0 && !fromPlan) process.exit(0);

const providers = fromPlan ? null : {
  ...config.providers,
  primary: 'openai',
  fallback: null,
  openai: { ...config.providers?.openai },
};

const verdicts = new Map();
if (fromPlan) {
  const planPath = path.join(stateRoot(), 'verdict-plan.json');
  const saved = JSON.parse(await readFile(planPath, 'utf8'));
  for (const item of saved.items) verdicts.set(item.path, item.verdict);
  console.log(`loaded saved plan: ${saved.items.length} items (${saved.generated_at})`);
}
for (let index = 0; !fromPlan && index < candidates.length; index += BATCH) {
  const batch = candidates.slice(index, index + BATCH);
  const { value } = await completeJson({
    providers,
    messages: [
      {
        role: 'system',
        content: [
          '기술 노트의 도입 판정을 매기는 평가자다. 입력은 노트별 제목·요약·분류 근거뿐이다.',
          '판정 정의: adopted(이미 도입해 운영 중인 표준), trial(제한적으로 실험할 가치), hold(관망·근거 부족), avoid(채택하지 말 것).',
          '노트 내용이 도구·기술의 도입 판단을 다루지 않으면 hold를 제안한다. 불확실하면 hold다.',
          'JSON만 반환한다: {"verdicts":[{"path":"입력 path","verdict":"adopted|trial|hold|avoid"}]}',
        ].join('\n'),
      },
      { role: 'user', content: JSON.stringify(batch.map(({ path: notePath, title, summary, reason }) => ({ path: notePath, title, summary, reason }))) },
    ],
    timeoutMs: 120_000,
    validate: (value) => {
      if (!Array.isArray(value?.verdicts)) throw new Error('missing verdicts');
      for (const item of value.verdicts) {
        if (typeof item?.path !== 'string' || !VERDICTS.includes(item?.verdict)) throw new Error('invalid verdict entry');
      }
    },
  });
  for (const item of value.verdicts) verdicts.set(item.path, item.verdict);
}

const planned = [];
const unjudged = [];
if (fromPlan) {
  const savedItems = [...verdicts.entries()].map(([notePath, verdict]) => ({ path: notePath, verdict }));
  for (const { path: notePath, verdict } of savedItems) {
    let title = '';
    try {
      const note = parseNote(await readFile(await resolveSafeVaultPath(config.vault_path, notePath), 'utf8'));
      title = note.data.title ?? path.basename(notePath, '.md');
    } catch {
      unjudged.push(notePath);
      continue;
    }
    planned.push({ path: notePath, title, verdict });
  }
} else {
  for (const candidate of candidates) {
    const verdict = verdicts.get(candidate.path);
    if (!verdict) {
      unjudged.push(candidate.path);
      continue;
    }
    planned.push({ ...candidate, verdict });
  }
}

console.log(`judged: ${planned.length}, unjudged: ${unjudged.length}`);
const counts = {};
for (const { verdict } of planned) counts[verdict] = (counts[verdict] ?? 0) + 1;
console.log('distribution:', counts);
for (const item of planned) console.log(`  ${item.existing ?? '(plan)'} -> ${item.verdict.padEnd(7)} ${item.path.slice(0, 80)}`);
if (unjudged.length) for (const notePath of unjudged) console.log(`  UNJUDGED ${notePath}`);

const planPath = path.join(stateRoot(), 'verdict-plan.json');
await (await import('node:fs/promises')).writeFile(planPath, `${JSON.stringify({ generated_at: new Date().toISOString(), items: planned }, null, 2)}\n`, 'utf8');
console.log(`plan: ${planPath}`);

if (!apply) {
  console.log('dry-run: no files written. Run again with --apply to commit.');
  process.exit(0);
}

const writes = new Map();
const expected = new Map();
for (const { path: relativePath, verdict } of planned) {
  const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
  const text = await readFile(filePath, 'utf8');
  const note = parseNote(text);
  if (note.data.verdict === verdict) continue;
  note.document.set('verdict', verdict);
  const next = `---\n${String(note.document).trimEnd()}\n---\n${note.body}`;
  writes.set(relativePath, next);
  expected.set(relativePath, text);
}
if (writes.size === 0) {
  console.log('nothing to write: all verdicts already current');
  process.exit(0);
}
const transactionId = await applyTransaction({ vaultRoot: config.vault_path, stateRoot: stateRoot(), writes, expected });
console.log(`applied: ${transactionId}`);
