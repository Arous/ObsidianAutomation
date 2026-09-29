import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAXONOMY_PATH = path.join(PROJECT_ROOT, 'config', 'taxonomy.yaml');

const TAG_NAMES = {
  '인공지능-에이전트': 'ai-agent',
  '멀티에이전트': 'multi-agent',
  '에이전트-하네스': 'agent-harness',
  '장기-기억': 'long-term-memory',
  '지식-그래프': 'knowledge-graph',
  '로컬-우선': 'local-first',
  '에이전트-메모리': 'agent-memory',
  '컨텍스트-압축': 'context-compression',
  '컨텍스트-관리': 'context-management',
  '플러그인-아키텍처': 'plugin-architecture',
  '모델-라우팅': 'model-routing',
  '훅': 'hook',
  '인간-개입': 'human-in-the-loop',
  '프록시': 'proxy',
  '스트리밍': 'streaming',
  '도구-호출': 'tool-call',
  '에이전트-스킬': 'agent-skill',
  '도입-평가': 'adoption-review',
  '도입-실험': 'trial',
  '워크플로-자동화': 'workflow-automation',
  '코드-리뷰': 'code-review',
  '컨텍스트-엔지니어링': 'context-engineering',
  '프롬프트-엔지니어링': 'prompt-engineering',
  '개발-생산성': 'developer-productivity',
  '지식-관리': 'knowledge-management',
  '검증-루프': 'verification-loop',
  '평가-기반-개발': 'eval-driven-development',
  '체크포인팅': 'checkpointing',
  '보안': 'security',
  '접근성': 'accessibility',
  '비용-최적화': 'cost-optimization',
  '품질-검증': 'quality-assurance',
  '정적-분석': 'static-analysis',
  '안전성': 'safety',
  '벤치마크': 'benchmark',
  '샌드박스': 'sandbox',
  '관측성': 'observability',
  '가드레일': 'guardrail',
  '감사-추적': 'audit-trail',
  '성능-최적화': 'performance-optimization',
  '프라이버시': 'privacy',
  '결정론성': 'determinism',
};

const TOPIC_NAMES = {
  '멀티에이전트-오케스트레이션': 'multi-agent-orchestration',
  '디자인-시스템': 'design-system',
  '프롬프트-캐싱': 'prompt-caching',
  '에이전트-평가': 'agent-evaluation',
  'ai-코딩-에이전트': 'ai-coding-agent',
  '코드베이스-지식-그래프': 'codebase-knowledge-graph',
  '에이전트-거버넌스': 'agent-governance',
  '장기-실행-에이전트': 'long-running-agent',
  '데이터-계보': 'data-lineage',
  '프롬프트-인젝션': 'prompt-injection',
  '하이브리드-검색': 'hybrid-search',
  '모델-양자화': 'model-quantization',
  'llm-평가': 'llm-evaluation',
  'css-애니메이션': 'css-animation',
  '로딩-인디케이터': 'loading-indicator',
  '웹-접근성': 'web-accessibility',
  '웹-스크래핑': 'web-scraping',
  '브라우저-자동화': 'browser-automation',
};

const VERDICT_PROMOTED = ['도입-평가', '도입-실험'];

function toEnglishEntry(entry, nameMap, role) {
  const oldName = entry.name;
  const newName = nameMap[oldName] ?? oldName;
  const aliases = new Set(entry.aliases ?? []);
  if (newName !== oldName) aliases.add(oldName);
  aliases.delete(newName);
  return { ...entry, name: newName, aliases: [...aliases] };
}

const raw = YAML.parse(await readFile(TAXONOMY_PATH, 'utf8'));

const promoted = raw.tags.entries.filter(({ name }) => VERDICT_PROMOTED.includes(name));
raw.tags.entries = raw.tags.entries
  .filter(({ name }) => !VERDICT_PROMOTED.includes(name))
  .map((entry) => toEnglishEntry(entry, TAG_NAMES, 'tags'));
raw.topics.entries = raw.topics.entries.map((entry) => toEnglishEntry(entry, TOPIC_NAMES, 'topics'));

raw.topics.suggested_min = 2;

for (const entry of promoted) {
  const aliases = new Set([entry.name, ...(entry.aliases ?? []), 'adoption-review', 'trial']);
  if (entry.name === '도입-실험') {
    for (const alias of ['도입 실험', '실험 도입', '실험-도입', '실험적 도입']) aliases.delete(alias);
    aliases.add('도입-실험'); aliases.add('도입 실험'); aliases.add('trial');
    aliases.delete('adoption-review'); aliases.delete('도입-평가'); aliases.delete('도입 평가');
  } else {
    for (const alias of ['도입 평가', '도입평가', 'adoption-review', 'adoption review']) aliases.add(alias);
    aliases.delete('trial'); aliases.delete('도입-실험'); aliases.delete('도입 실험');
  }
  raw.drop.push({ value: entry.name, aliases: [...aliases] });
}

const header = [
  '# Tag/topic canonical names are English kebab-case (singular).',
  '# Korean and historical variants live in aliases and route to the canonical value.',
  '# verdict property (adopted|trial|hold|avoid) replaced the 도입-* tags.',
  '',
].join('\n');

await writeFile(TAXONOMY_PATH, header + YAML.stringify(raw), 'utf8');
console.log(`taxonomy v2 baked: tags ${raw.tags.entries.length}, topics ${raw.topics.entries.length}, drop ${raw.drop.length}, suggested_min ${raw.topics.suggested_min}`);
