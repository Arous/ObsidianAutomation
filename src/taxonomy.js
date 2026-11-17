import { readFile } from 'node:fs/promises';
import YAML from 'yaml';
import { validateFolderPath } from './paths.js';

const DEFAULT_TAXONOMY = new URL('../config/taxonomy.yaml', import.meta.url);
const RESOURCE_FORMS = ['도구', '라이브러리', '스킬', '방법론', '글', '모음'];

function invalid(message) {
  const error = new Error(message);
  error.code = 'invalid_taxonomy';
  return error;
}

function requiredString(value, name) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) throw invalid(`invalid ${name}`);
  return value;
}

export function compileTaxonomy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) throw invalid('unsupported taxonomy schema');
  const revision = requiredString(raw.taxonomy_revision, 'taxonomy revision');
  if (!Array.isArray(raw.subjects) || raw.subjects.length === 0) throw invalid('subjects required');
  const names = new Set();
  const pathKeys = new Set();
  const subjects = raw.subjects.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid('invalid subject');
    const name = requiredString(entry.name, 'subject name');
    try { validateFolderPath([name], { maxDepth: 1 }); } catch { throw invalid('unsafe subject name'); }
    const key = name.normalize('NFC').toLocaleLowerCase('und');
    if (names.has(name) || pathKeys.has(key)) throw invalid('duplicate subject');
    names.add(name);
    pathKeys.add(key);
    return {
      name,
      definition: requiredString(entry.definition, 'subject definition'),
      include: requiredString(entry.include, 'subject inclusion'),
      exclude: requiredString(entry.exclude, 'subject exclusion'),
      ...(entry.boundary == null ? {} : { boundary: requiredString(entry.boundary, 'subject boundary') }),
    };
  });
  const fields = raw.fields;
  const forms = fields?.resource_form?.values;
  if (!Array.isArray(forms) || forms.length !== RESOURCE_FORMS.length ||
      RESOURCE_FORMS.some((value, index) => forms[index] !== value) ||
      fields.resource_form.nullable !== true || fields.resource_form.required !== false ||
      fields.secondary_topics?.maximum !== null || fields.secondary_topics?.unique !== true ||
      fields.secondary_topics?.exclude_primary !== true || fields.secondary_topics?.required !== true ||
      fields.primary_topic?.required !== true || fields.primary_topic?.count !== 1 ||
      fields.summary?.required !== true || fields.taxonomy_version?.value !== revision ||
      fields.taxonomy_version?.required !== true) throw invalid('invalid field contract');
  return { version: raw.version, taxonomy_revision: revision, subjects, subjectNames: names, resourceForms: new Set(forms) };
}

export async function loadTaxonomy(filePath = DEFAULT_TAXONOMY) {
  let raw;
  try { raw = YAML.parse(await readFile(filePath, 'utf8')); } catch (cause) {
    throw Object.assign(invalid('taxonomy could not be loaded'), { cause });
  }
  return compileTaxonomy(raw);
}

export function taxonomyPrompt(taxonomy) {
  if (!taxonomy?.subjectNames || !taxonomy?.resourceForms) throw invalid('compiled taxonomy required');
  return {
    taxonomy_revision: taxonomy.taxonomy_revision,
    subjects: taxonomy.subjects,
    resource_forms: [...taxonomy.resourceForms],
    secondary_topics: '0~2개 권고, 상한 없음; 대표 및 항목 중복 금지',
  };
}

export function validateSubjectFields(value, taxonomy) {
  if (!taxonomy?.subjectNames || !taxonomy?.resourceForms) throw invalid('compiled taxonomy required');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('invalid classification');
  const primary = requiredString(value.primary_topic, 'primary topic');
  if (!taxonomy.subjectNames.has(primary)) throw invalid('unknown primary topic');
  if (!Array.isArray(value.secondary_topics)) throw invalid('invalid secondary topics');
  const secondary = new Set();
  for (const item of value.secondary_topics) {
    const topic = requiredString(item, 'secondary topic');
    if (!taxonomy.subjectNames.has(topic) || topic === primary || secondary.has(topic)) throw invalid('invalid secondary topic');
    secondary.add(topic);
  }
  const summary = requiredString(value.summary, 'summary');
  if (/[\r\n]/u.test(summary)) throw invalid('summary must be one line');
  const resourceForm = value.resource_form == null ? null : requiredString(value.resource_form, 'resource form');
  if (resourceForm !== null && !taxonomy.resourceForms.has(resourceForm)) throw invalid('invalid resource form');
  if (value.taxonomy_version !== taxonomy.taxonomy_revision) throw invalid('taxonomy revision mismatch');
  return { primary_topic: primary, secondary_topics: [...secondary], summary, resource_form: resourceForm, taxonomy_version: taxonomy.taxonomy_revision };
}
