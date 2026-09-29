import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { resolveSafeVaultPath } from '../src/paths.js';
import { loadTaxonomy, taxonomyKey } from '../src/taxonomy.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function slug(value) {
  return taxonomyKey(value);
}

async function collect(config) {
  const groups = new Map();
  for (const rootName of ['notes', 'review']) {
    const rootPath = await resolveSafeVaultPath(config.vault_path, config.paths[rootName]);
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
        for (const field of ['tags', 'topics']) {
          for (const raw of Array.isArray(note.data[field]) ? note.data[field] : []) {
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const key = `${field}\u0000${slug(raw)}`;
            const record = groups.get(key) ?? { field, slug: slug(raw), values: new Map(), samples: [] };
            record.values.set(raw.trim(), (record.values.get(raw.trim()) ?? 0) + 1);
            if (record.samples.length < 3) record.samples.push(relativePath);
            groups.set(key, record);
          }
        }
      }
    }
  }
  return [...groups.values()].map((record) => ({
    field: record.field,
    slug: record.slug,
    count: [...record.values.values()].reduce((a, b) => a + b, 0),
    values: [...record.values.entries()].map(([value, count]) => ({ value, count })),
    samples: record.samples,
  }));
}

const config = await loadConfig();
const taxonomy = await loadTaxonomy();
const clusters = await collect(config);

const oneOffs = clusters.filter((cluster) => cluster.count === 1 && !taxonomy.routes.get(taxonomyKey(cluster.values[0].value)));
const payload = oneOffs.map((cluster) => ({
  field: cluster.field,
  value: cluster.values[0].value,
  samples: cluster.samples,
}));

const outPath = path.join(PROJECT_ROOT, 'reports', 'tag-consolidation', 'one-offs.json');
await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify({ generated_at: new Date().toISOString(), items: payload }, null, 2)}\n`, 'utf8');

const sorted = [...payload].sort((a, b) => a.value.localeCompare(b.value, 'ko'));
const lines = [
  '# 1회성 태그/토픽 드롭 후보 전수 검토',
  '',
  `생성: ${new Date().toISOString()} · 후보 ${payload.length}건 (v2 택소노미 기준)`,
  '',
  '아래 목록에서 **유지할 값만 채팅으로 지정**하면 나머지는 자동 드롭됩니다.',
  '예: `keep: prefers-reduced-motion, semantic-tokens`',
  '',
  '## 태그(tags) 후보',
  '',
  ...sorted.filter(({ field }) => field === 'tags').map(({ value, samples }) => `- \`${value}\` — ${samples[0]}`),
  '',
  '## 토픽(topics) 후보',
  '',
  ...sorted.filter(({ field }) => field === 'topics').map(({ value, samples }) => `- \`${value}\` — ${samples[0]}`),
];
const reviewPath = path.join(PROJECT_ROOT, 'reports', 'tag-consolidation', 'drop-review-latest.md');
await writeFile(reviewPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`one-offs: ${payload.length} (tags ${payload.filter(({ field }) => field === 'tags').length}, topics ${payload.filter(({ field }) => field === 'topics').length}) -> ${outPath}`);
console.log(`review file -> ${reviewPath}`);
