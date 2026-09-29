import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

import { loadConfig, configWithSecrets } from '../src/config.js';
import { parseNote } from '../src/note.js';
import { resolveSafeVaultPath } from '../src/paths.js';
import { completeJson } from '../src/provider.js';
import { loadTaxonomy, taxonomyKey } from '../src/taxonomy.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOTS = ['notes', 'review'];
const SAMPLE_LIMIT = 3;

function slug(value) {
  return taxonomyKey(value);
}

function isEntityLike(value) {
  return /^[\p{Lu}][\p{L}\p{N}.\-+#]*$/u.test(value);
}

function tokens(value) {
  return new Set(slug(value).split('-').filter(Boolean));
}

function jaccard(a, b) {
  const [ta, tb] = [tokens(a), tokens(b)];
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = new Set([...ta, ...tb]).size || 1;
  return inter / union;
}

async function collectValues(config) {
  const counts = new Map();
  const stats = { scanned: 0, parsed: 0, locked: 0, unparseable: 0, values: 0 };
  for (const rootName of ROOTS) {
    const rootPath = await resolveSafeVaultPath(config.vault_path, config.paths[rootName]);
    const queue = [rootPath];
    while (queue.length) {
      const directory = queue.pop();
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) queue.push(absolute);
        else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
          stats.scanned += 1;
          let text;
          try {
            text = await readFile(absolute, 'utf8');
          } catch {
            stats.unparseable += 1;
            continue;
          }
          let note;
          try {
            note = parseNote(text);
          } catch {
            stats.unparseable += 1;
            continue;
          }
          if (note.data.classification_locked === true) {
            stats.locked += 1;
            continue;
          }
          stats.parsed += 1;
          const relativePath = path.relative(config.vault_path, absolute).split(path.sep).join('/');
          for (const field of ['tags', 'topics']) {
            const values = Array.isArray(note.data[field]) ? note.data[field] : [];
            for (const raw of values) {
              if (typeof raw !== 'string' || !raw.trim()) continue;
              const value = raw.trim();
              const key = `${field}\u0000${slug(value)}`;
              let record = counts.get(key);
              if (!record) {
                record = { field, value, slug: slug(value), count: 0, samples: [] };
                counts.set(key, record);
              }
              record.count += 1;
              if (record.samples.length < SAMPLE_LIMIT) record.samples.push(relativePath);
              stats.values += 1;
            }
          }
        }
      }
    }
  }
  return { records: [...counts.values()], stats };
}

function clusterRules(records, taxonomy) {
  const grouped = new Map();
  for (const record of records) {
    const list = grouped.get(`${record.field}\u0000${record.slug}`) ?? [];
    list.push(record);
    grouped.set(`${record.field}\u0000${record.slug}`, list);
  }
  const clusters = [];
  for (const [groupKey, members] of grouped) {
    const [field] = groupKey.split('\u0000');
    const representative = members.reduce((a, b) => (b.count > a.count ? b : a));
    const routes = members.map((member) => taxonomy.routes.get(taxonomyKey(member.value))).filter(Boolean);
    const routed = routes[0];
    const entityLike = members.some((member) => isEntityLike(member.value));
    const count = members.reduce((total, member) => total + member.count, 0);
    clusters.push({
      field,
      slug: representative.slug,
      display: representative.value,
      variants: members.map((member) => ({ value: member.value, count: member.count })),
      count,
      routed: routed ? { role: routed.role, value: routed.value, status: routed.status } : null,
      entityLike,
      samples: members.flatMap((member) => member.samples).slice(0, SAMPLE_LIMIT),
    });
  }
  return clusters;
}

function clusterMergeCandidates(clusters) {
  const candidates = clusters.filter((cluster) => !cluster.routed && cluster.count >= 2);
  const groups = [];
  for (const candidate of candidates) {
    const hit = groups.find((group) => group.some((member) => (
      member.field === candidate.field && jaccard(member.display, candidate.display) >= 0.5
    )));
    if (hit) hit.push(candidate);
    else groups.push([candidate]);
  }
  return groups;
}

async function llmMap(config, groups, unclustered) {
  const pending = [...groups.flat(), ...unclustered];
  const batches = [];
  for (let index = 0; index < pending.length; index += 40) {
    batches.push(pending.slice(index, index + 40));
  }
  const mappings = new Map();
  for (const batch of batches) {
    const payload = batch.map(({ field, display, count }) => ({ field, value: display, occurrences: count }));
    const { value } = await completeJson({
      providers: config.providers,
      messages: [
        {
          role: 'system',
          content: [
            '너는 기술 노트 볼트의 태그 정규화 전문가다. 입력은 태그/토픽 문자열과 등장 횟수뿐이다. 노트 본문은 제공되지 않는다.',
            '각 항목에 대해 하나의 캐노니컬 영어 slug(단수, kebab-case, 소문자, 공백·언더스코어는 하이픈)과 역할을 제안하라.',
            '역할은 tags(통제된 성격 어휘), topics(서술적 주제), entities(제품·기술 고유명사), drop(일반 어휘로서 유지 가치 없음) 중 하나다.',
            '같은 의미의 한글과 영어 변형은 반드시 동일한 slug로 통합한다. 예: "에이전트 거버넌스"와 "agent governance"는 모두 agent-governance.',
            '고유명사는 entities 역할로 제안한다. 일회성 성격이 뚜렷한 값은 drop으로 판단해도 좋다.',
            'JSON만 반환한다: {"mappings":[{"value":"원본","canonical":"영어-slug","role":"tags|topics|entities|drop"}]}',
          ].join('\n'),
        },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      timeoutMs: 120_000,
      validate: (value) => {
        if (!Array.isArray(value?.mappings)) throw new Error('missing mappings');
      },
    });
    for (const mapping of value.mappings) {
      if (typeof mapping?.value !== 'string' || typeof mapping?.canonical !== 'string') continue;
      mappings.set(mapping.value, mapping);
    }
  }
  return mappings;
}

async function main() {
  const config = await configWithSecrets(await loadConfig());
  const taxonomy = await loadTaxonomy();
  const { records, stats } = await collectValues(config);
  const clusters = clusterRules(records, taxonomy);

  const routed = clusters.filter((cluster) => cluster.routed);
  const entityCandidates = clusters.filter((cluster) => !cluster.routed && cluster.entityLike && cluster.count >= 2);
  const mergeGroups = clusterMergeCandidates(clusters);
  const groupedKeys = new Set(mergeGroups.flat().map((cluster) => `${cluster.field}\u0000${cluster.slug}`));
  const unclustered = clusters.filter((cluster) => (
    !cluster.routed && !groupedKeys.has(`${cluster.field}\u0000${cluster.slug}`)
  ));

  console.log(`collected: ${stats.scanned} files, ${stats.parsed} parsed, ${stats.locked} locked, ${stats.unparseable} unparseable`);
  console.log(`clusters: ${clusters.length} slug groups, ${routed.length} routed, ${entityCandidates.length} entity-like, ${mergeGroups.length} merge groups, ${unclustered.length} unclustered (2+ occurrences)`);
  console.log(`LLM batches: ${Math.ceil(([...mergeGroups.flat(), ...unclustered]).length / 40)}`);

  const mappings = await llmMap(config, mergeGroups, unclustered.filter((cluster) => cluster.count >= 2));
  console.log(`llm mappings: ${mappings.size}`);

  const map = {
    version: 1,
    generated_at: new Date().toISOString(),
    summary: {
      scanned_files: stats.scanned,
      parsed_files: stats.parsed,
      locked_files: stats.locked,
      slug_groups: clusters.length,
      routed_groups: routed.length,
    },
    actions: [],
  };

  const mergeTargets = [...mergeGroups.flat()];
  for (const cluster of mergeTargets) {
    const suggestion = mappings.get(cluster.display) ?? mappings.get(cluster.variants.find((variant) => mappings.has(variant.value))?.value);
    const canonical = suggestion?.canonical ?? cluster.slug;
    const role = suggestion?.role ?? (cluster.field === 'tags' ? 'tags' : 'topics');
    map.actions.push({
      field: cluster.field,
      values: cluster.variants.map((variant) => variant.value),
      count: cluster.count,
      action: role === 'entities' ? 'to-entity' : 'merge',
      target: canonical,
      role,
      samples: cluster.samples,
    });
  }
  for (const cluster of entityCandidates) {
    if (map.actions.some((action) => action.values.includes(cluster.display))) continue;
    map.actions.push({
      field: cluster.field,
      values: cluster.variants.map((variant) => variant.value),
      count: cluster.count,
      action: 'to-entity',
      target: cluster.slug,
      role: 'entities',
      samples: cluster.samples,
    });
  }

  const reviewPath = path.join(PROJECT_ROOT, 'reports', 'tag-consolidation', `drop-review-${Date.now()}.md`);
  await mkdir(path.dirname(reviewPath), { recursive: true });
  const oneOffs = clusters.filter((cluster) => cluster.count === 1 && !cluster.routed);
  const lines = [
    '# 1회성 태그/토픽 드롭 후보 전수 검토',
    '',
    `생성: ${new Date().toISOString()} · 후보 ${oneOffs.length}건 · 아래 목록에서 **유지할 값만 채팅으로 지정**하면 나머지는 자동 드롭됩니다.`,
    '',
    '## 형식 안내',
    '',
    '- 각 항목: `값` — 분야(field) · 샘플 경로',
    '- 유지하려면 값 이름을 그대로 말해 주세요. 예: `keep: prefers-reduced-motion, semantic-tokens`',
    '',
    '## 태그(tags) 1회성 후보',
    '',
  ];
  const tagOneOffs = oneOffs.filter((cluster) => cluster.field === 'tags');
  const topicOneOffs = oneOffs.filter((cluster) => cluster.field === 'topics');
  for (const cluster of tagOneOffs.sort((a, b) => a.display.localeCompare(b.display, 'ko'))) {
    lines.push(`- \`${cluster.display}\` — ${cluster.samples[0]}`);
  }
  lines.push('', '## 토픽(topics) 1회성 후보', '');
  for (const cluster of topicOneOffs.sort((a, b) => a.display.localeCompare(b.display, 'ko'))) {
    lines.push(`- \`${cluster.display}\` — ${cluster.samples[0]}`);
  }
  await writeFile(reviewPath, `${lines.join('\n')}\n`, 'utf8');

  const mapPath = path.join(PROJECT_ROOT, 'config', 'consolidation-map.yaml');
  await writeFile(mapPath, YAML.stringify(map), 'utf8');

  console.log(`map: ${mapPath} (${map.actions.length} actions)`);
  console.log(`drop review: ${reviewPath} (${oneOffs.length} one-off candidates: tags ${tagOneOffs.length}, topics ${topicOneOffs.length})`);
}

await main();
