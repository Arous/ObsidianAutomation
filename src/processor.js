import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  decideClassification,
  isLocalOnly,
  nextFailure,
  normalizeClassification,
  selectCandidates,
} from './classifier.js';
import { contentHash, parseNote, updateFrontmatter, validateNote } from './note.js';
import { chooseMarkdownPath, resolveSafeVaultPath, validateFolderPath } from './paths.js';
import { completeJson } from './provider.js';
import { loadTaxonomy, recordTaxonomyCandidates, taxonomyPrompt } from './taxonomy.js';
import { verifyVaultBinding } from './doctor.js';
import {
  applyTransaction,
  buildRelationWrites,
  ensureBases,
  moveWithObsidian,
} from './vault.js';

const toPosix = (value) => value.split(path.sep).join('/');
const LOCAL_REVIEW_FOLDER = '로컬 전용';

function noteIsLocalOnly(config, relativePath, data) {
  return isLocalOnly(relativePath, data, [
    ...(config.local_only_folders ?? []),
    `${config.paths.review}/${LOCAL_REVIEW_FOLDER}`,
  ]);
}

function localDate(now) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function markdownFiles(root, relativeRoot) {
  const start = await resolveSafeVaultPath(root, relativeRoot);
  const results = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && entry.name.toLocaleLowerCase().endsWith('.md')) {
        results.push(toPosix(path.relative(root, absolute)));
      }
    }
  }
  await visit(start);
  return results;
}

function wikilink(relativePath) {
  return `[[${relativePath.replace(/\.md$/iu, '')}]]`;
}

async function noteIndex(config, sourceLocalOnly) {
  // ponytail: O(n) scan fits the stated 10k-note ceiling; add a persistent index only if measured scans do not.
  const paths = await markdownFiles(config.vault_path, config.paths.notes);
  const notes = [];
  for (const relativePath of paths) {
    try {
      const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
      if ((await stat(filePath)).size > config.max_note_bytes) continue;
      const text = await readFile(filePath, 'utf8');
      const note = parseNote(text);
      const privateNote = isLocalOnly(relativePath, note.data, config.local_only_folders ?? []);
      notes.push({
        path: relativePath,
        link: wikilink(relativePath),
        title: note.data.title ?? path.basename(relativePath, '.md'),
        summary: note.data.summary ?? '',
        text: note.body,
        domains: Array.isArray(note.data.domains) ? note.data.domains : [],
        privateNote,
      });
    } catch {
      // Invalid existing notes are neither candidates nor a reason to stop a new note.
    }
  }
  const visible = sourceLocalOnly ? notes : notes.filter((note) => !note.privateNote);
  const existingDomains = new Set(visible.flatMap((note) => note.domains));
  if (sourceLocalOnly) {
    try {
      const basesRoot = await resolveSafeVaultPath(config.vault_path, config.paths.bases);
      for (const name of await readdir(basesRoot)) {
        if (name.endsWith('.base') && name !== '검토.base') existingDomains.add(name.slice(0, -5));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { notes, visible, existingDomains };
}

function messagesFor(body, candidates, existingDomains, config, taxonomy) {
  const controlled = taxonomy
    ? ' primary_domain과 domains는 한국어로, tags와 topics는 제공된 taxonomy의 active 값(영어 kebab-case)만 정확히 사용하고 새 한국어 태그·주제를 만들지 않는다. 도입 판정이 명확하면 verdict를 adopted|trial|hold|avoid 중 하나로 기입하고 불명확하면 생략한다. domains는 primary_domain을 첫 값으로 최대 2개, folder_segments의 첫 값도 primary_domain으로 한다. tags는 0~6개·범주당 최대 2개, topics는 필요한 경우 2~5개·절대 최대 8개, entities는 공식 제품명을 최대 5개 사용한다. license와 maturity는 단일 문자열, platforms와 deployment는 배열이다.'
    : '';
  return [
    {
      role: 'system',
      content: `Obsidian 노트를 JSON으로 분류하라. 설명 필드와 분야·이유·폴더명은 한국어로, 제목은 원문의 주언어로 작성한다. title에는 콜론을 포함한 파일명 금지문자를 사용하지 않는다(\\ / : # ^ [ ] |). folder_segments는 "${config.paths.notes}"를 제외하고 primary_domain부터 최대 ${config.max_folder_depth}단계, related_notes는 제공된 후보 wikilink 중 최대 5개만 사용한다.${controlled} title, summary, note_type, primary_domain, domains, topics, tags, entities, license, maturity, platforms, deployment, folder_segments, related_notes, confidence(0~1), reason를 반환한다. 해당 없는 선택 필드는 빈 배열 또는 생략한다.`,
    },
    {
      role: 'user',
      content: JSON.stringify({
        body,
        existing_domains: [...existingDomains],
        ...(taxonomy ? { taxonomy: taxonomyPrompt(taxonomy) } : {}),
        related_note_candidates: candidates.map(({ link, title, summary }) => ({ link, title, summary })),
      }),
    },
  ];
}

function errorCode(error) {
  return typeof error?.code === 'string' && /^[a-z0-9_-]+$/u.test(error.code)
    ? error.code
    : 'classification_failed';
}

async function defaultMove(config, from, to) {
  await verifyVaultBinding(config);
  await moveWithObsidian({ vaultName: config.vault_name, from, to });
}

async function reviewDestination(config, relativePath, now, localOnly) {
  if (relativePath === config.paths.review || relativePath.startsWith(`${config.paths.review}/`)) return relativePath;
  const reviewPath = localOnly ? `${config.paths.review}/${LOCAL_REVIEW_FOLDER}` : config.paths.review;
  const directory = await resolveSafeVaultPath(config.vault_path, reviewPath);
  const title = path.basename(relativePath, path.extname(relativePath));
  return toPosix(path.relative(
    config.vault_path,
    await chooseMarkdownPath(directory, title, { date: localDate(now) }),
  ));
}

async function sendToReview({
  config,
  stateRoot,
  relativePath,
  text,
  patch,
  error,
  moveFile,
  now,
  dryRun,
  localOnly = false,
}) {
  const destination = await reviewDestination(config, relativePath, now, localOnly);
  if (dryRun) return { status: 'dry-run', action: 'review', path: relativePath, proposed_path: destination, error };
  await mkdir(await resolveSafeVaultPath(config.vault_path, path.posix.dirname(destination)), { recursive: true });
  await ensureBases({
    vaultRoot: config.vault_path,
    basesPath: config.paths.bases,
    reviewPath: config.paths.review,
    domains: [],
  });
  const effectivePatch = localOnly && patch ? { ...patch, local_only: true } : patch;
  const writes = effectivePatch ? new Map([[relativePath, updateFrontmatter(text, effectivePatch)]]) : new Map();
  await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot,
    writes,
    expected: text === undefined ? new Map() : new Map([[relativePath, text]]),
    move: destination === relativePath ? undefined : { from: relativePath, to: destination },
    moveFile: (from, to) => (moveFile ?? ((source, target) => defaultMove(config, source, target)))(from, to),
  });
  return { status: 'review', path: destination, error };
}

function classificationPatch({ data, classification, provider, model, hash, now, status, locked = false, localOnly = false }) {
  const date = localDate(now);
  return {
    title: classification.title,
    summary: classification.summary,
    note_type: classification.note_type,
    primary_domain: classification.primary_domain,
    domains: classification.domains,
    topics: classification.topics,
    tags: classification.tags,
    entities: classification.entities ?? [],
    platforms: classification.platforms ?? [],
    deployment: classification.deployment ?? [],
    ...(classification.license == null ? {} : { license: classification.license }),
    ...(classification.maturity == null ? {} : { maturity: classification.maturity }),
    ...(classification.verdict == null ? {} : { verdict: classification.verdict }),
    related_notes: classification.related_notes,
    created: data.created ?? date,
    updated: date,
    classification_status: status,
    classification_confidence: classification.confidence,
    classification_reason: classification.reason,
    classification_provider: provider,
    classification_model: model,
    classified_at: now.toISOString(),
    classification_version: 2,
    content_hash: hash,
    classification_attempts: 0,
    classification_error: null,
    classification_suggested_folder: status === 'review' ? classification.folder_path : null,
    classification_locked: locked,
    ...(localOnly ? { local_only: true } : {}),
  };
}

async function proposedDestination(config, folderPath, title, currentPath, now) {
  const relativeDirectory = `${config.paths.notes}/${folderPath}`;
  const directory = await resolveSafeVaultPath(config.vault_path, relativeDirectory);
  if (currentPath === `${relativeDirectory}/${title}.md`) return currentPath;
  const absolute = await chooseMarkdownPath(directory, title, { date: localDate(now) });
  return toPosix(path.relative(config.vault_path, absolute));
}

async function applyClassification({
  config,
  stateRoot,
  relativePath,
  text,
  data,
  classification,
  provider,
  model,
  hash,
  index,
  now,
  moveFile,
  locked,
  localOnly,
}) {
  const destination = await proposedDestination(config, classification.folder_path, classification.title, relativePath, now);
  const destinationDirectory = await resolveSafeVaultPath(config.vault_path, path.posix.dirname(destination));
  await mkdir(destinationDirectory, { recursive: true });
  await ensureBases({
    vaultRoot: config.vault_path,
    basesPath: config.paths.bases,
    reviewPath: config.paths.review,
    domains: classification.domains,
  });
  const patched = updateFrontmatter(text, classificationPatch({
    data, classification, provider, model, hash, now, status: 'classified', locked, localOnly,
  }));
  const candidatePaths = new Map(index.notes.map((note) => [note.link, note.path]));
  const changes = await buildRelationWrites({
    vaultRoot: config.vault_path,
    currentPath: relativePath,
    currentLink: wikilink(destination),
    previousCurrentLink: wikilink(relativePath),
    desiredLinks: classification.related_notes,
    candidatePaths,
    currentText: text,
    nextCurrentText: patched,
    allowLockedCurrent: locked,
  });
  await applyTransaction({
    vaultRoot: config.vault_path,
    stateRoot,
    ...changes,
    move: destination === relativePath ? undefined : { from: relativePath, to: destination },
    moveFile: (from, to) => (moveFile ?? ((source, target) => defaultMove(config, source, target)))(from, to),
  });
  return { status: 'classified', path: destination };
}

async function approvedClassification(config, note) {
  const prefix = `${config.paths.notes}/`;
  const rawFolder = String(note.data.classification_suggested_folder ?? note.data.primary_domain ?? '');
  const folderPath = validateFolderPath(rawFolder.startsWith(prefix) ? rawFolder.slice(prefix.length) : rawFolder, {
    maxDepth: config.max_folder_depth,
  });
  const domains = Array.isArray(note.data.domains) ? note.data.domains : [note.data.primary_domain];
  domains.forEach((domain) => {
    validateFolderPath([domain], { maxDepth: 1 });
    validateFolderPath([`${domain}.base`], { maxDepth: 1 });
  });
  const primaryDomain = note.data.primary_domain ?? folderPath.split('/')[0];
  if (folderPath.split('/')[0] !== primaryDomain || !domains.includes(primaryDomain)) {
    const error = new Error('approved folder must start with primary_domain');
    error.code = 'unsafe_path';
    throw error;
  }
  return {
    title: String(note.data.title ?? '').trim(),
    summary: note.data.summary ?? '',
    note_type: note.data.note_type ?? 'note',
    primary_domain: primaryDomain,
    domains,
    topics: Array.isArray(note.data.topics) ? note.data.topics : [],
    tags: Array.isArray(note.data.tags) ? note.data.tags : [],
    related_notes: Array.isArray(note.data.related_notes) ? note.data.related_notes.slice(0, 5) : [],
    confidence: Number(note.data.classification_confidence ?? 1),
    reason: note.data.classification_reason ?? '사용자 승인',
    folder_path: folderPath,
  };
}

export async function processNote({
  config,
  stateRoot,
  relativePath,
  complete = completeJson,
  moveFile,
  readText = (filePath) => readFile(filePath, 'utf8'),
  now = () => new Date(),
  dryRun = false,
  taxonomy: suppliedTaxonomy,
  includePrivateCandidates,
  recordCandidates = recordTaxonomyCandidates,
}) {
  let source;
  try {
    await Promise.all(['inbox', 'notes', 'review', 'bases'].map((name) => (
      resolveSafeVaultPath(config.vault_path, config.paths[name])
    )));
    source = await resolveSafeVaultPath(config.vault_path, relativePath);
  } catch {
    return { status: 'review', path: relativePath, error: 'unsafe_path' };
  }

  const pathLocalOnly = noteIsLocalOnly(config, relativePath, {});
  let sourceSize;
  try {
    sourceSize = (await stat(source)).size;
  } catch {
    return { status: 'retry', path: relativePath, error: 'read_failed' };
  }
  if (sourceSize > config.max_note_bytes) {
    return sendToReview({
      config, stateRoot, relativePath, error: 'note_too_large', moveFile, now: now(), dryRun,
      localOnly: true,
    });
  }

  let text;
  try {
    text = await readText(source);
  } catch {
    return { status: 'retry', path: relativePath, error: 'read_failed' };
  }
  try {
    await resolveSafeVaultPath(config.vault_path, relativePath);
  } catch {
    return { status: 'review', path: relativePath, error: 'unsafe_path' };
  }

  let note;
  let sourceLocalOnly = pathLocalOnly;
  try {
    note = validateNote(text, { maxBytes: config.max_note_bytes });
  } catch (error) {
    let patch;
    try {
      const parsed = parseNote(text);
      sourceLocalOnly = noteIsLocalOnly(config, relativePath, parsed.data);
      patch = {
        classification_status: 'review',
        classification_reason: '자동 분류 전에 노트 검증이 필요함',
        classification_error: errorCode(error),
        classification_attempts: 0,
        content_hash: contentHash(text),
      };
      if (Array.isArray(parsed.data.domains)) patch.domains = parsed.data.domains;
    } catch {
      patch = undefined;
      if (errorCode(error) === 'invalid_yaml') sourceLocalOnly = true;
    }
    return sendToReview({
      config, stateRoot, relativePath, text, patch, error: errorCode(error), moveFile, now: now(), dryRun,
      localOnly: sourceLocalOnly,
    });
  }

  if (note.data.classification_locked === true) return { status: 'locked', path: relativePath };
  const initialHash = contentHash(text);
  const currentTime = now();
  sourceLocalOnly = noteIsLocalOnly(config, relativePath, note.data);

  if (note.data.classification_status === 'classified' && note.data.content_hash === initialHash) {
    return { status: 'unchanged', path: relativePath };
  }

  const taxonomy = config.taxonomy?.enabled ? (suppliedTaxonomy ?? await loadTaxonomy()) : undefined;
  const index = await noteIndex(config, includePrivateCandidates ?? sourceLocalOnly);

  if (note.data.classification_status === 'approved') {
    try {
      const classification = await approvedClassification(config, note);
      const destination = await proposedDestination(config, classification.folder_path, classification.title, relativePath, currentTime);
      if (dryRun) return { status: 'dry-run', action: 'apply', path: relativePath, proposed_path: destination };
      return applyClassification({
        config, stateRoot, relativePath, text, data: note.data, classification,
        provider: 'manual', model: 'manual', hash: initialHash, index, now: currentTime, moveFile, locked: true,
        localOnly: sourceLocalOnly,
      });
    } catch (error) {
      return sendToReview({
        config,
        stateRoot,
        relativePath,
        text,
        patch: {
          classification_status: 'review',
          classification_reason: '승인한 경로 또는 제목을 안전하게 적용할 수 없음',
          classification_error: errorCode(error),
        },
        error: errorCode(error),
        moveFile,
        now: currentTime,
        dryRun,
        localOnly: sourceLocalOnly,
      });
    }
  }

  const previousAttempts = note.data.classification_status === 'retry'
    ? 0
    : note.data.classification_attempts;
  let completion;
  try {
    const candidates = selectCandidates(note.body, index.visible.filter(({ path: notePath }) => notePath !== relativePath));
    const candidateLinks = new Set(candidates.map((candidate) => candidate.link));
    let completionError;
    try {
      completion = await complete({
        providers: config.providers,
        localOnly: sourceLocalOnly,
        timeoutMs: 600_000,
        messages: messagesFor(
          note.body,
          candidates,
          taxonomy?.primaryDomains ?? index.existingDomains,
          config,
          taxonomy,
        ),
        validate: (value) => normalizeClassification(value, {
          candidateLinks,
          maxDepth: config.max_folder_depth,
          taxonomy,
          sourceText: note.body,
        }),
      });
    } catch (error) {
      completionError = error;
    }

    let latestText;
    try {
      const latestSource = await resolveSafeVaultPath(config.vault_path, relativePath);
      latestText = await readText(latestSource);
      if (contentHash(latestText) !== initialHash) return { status: 'rescheduled', path: relativePath };
      text = latestText;
      note = parseNote(latestText);
      if (note.data.classification_locked === true) return { status: 'locked', path: relativePath };
      if (noteIsLocalOnly(config, relativePath, note.data) !== sourceLocalOnly) {
        return { status: 'rescheduled', path: relativePath };
      }
    } catch {
      return { status: 'rescheduled', path: relativePath };
    }

    if (completionError) throw completionError;
    const classification = normalizeClassification(completion.value, {
      candidateLinks,
      maxDepth: config.max_folder_depth,
      taxonomy,
      sourceText: note.body,
    });
    let folderExists = false;
    try {
      folderExists = (await stat(await resolveSafeVaultPath(
        config.vault_path,
        `${config.paths.notes}/${classification.folder_path}`,
      ))).isDirectory();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const decision = decideClassification(classification, {
      existingDomains: taxonomy?.primaryDomains ?? index.existingDomains,
      folderExists,
      existingThreshold: config.confidence.existing,
      newCategoryThreshold: config.confidence.new_category,
    });
    const destination = await proposedDestination(config, classification.folder_path, classification.title, relativePath, currentTime);
    if (dryRun) {
      return { status: 'dry-run', action: decision.action, path: relativePath, proposed_path: destination, classification };
    }
    const finish = async (result) => {
      if (!classification.taxonomy_candidates.length) return result;
      try {
        await recordCandidates(stateRoot, result.path, classification.taxonomy_candidates, { now: () => currentTime });
        return result;
      } catch {
        return { ...result, candidate_report_error: 'taxonomy_candidate_report_failed' };
      }
    };
    if (decision.action === 'review') {
      return finish(await sendToReview({
        config,
        stateRoot,
        relativePath,
        text,
        patch: classificationPatch({
          data: note.data,
          classification,
          provider: completion.provider,
          model: completion.model,
          hash: initialHash,
          now: currentTime,
          status: 'review',
          localOnly: sourceLocalOnly,
        }),
        moveFile,
        now: currentTime,
        localOnly: sourceLocalOnly,
      }));
    }
    return finish(await applyClassification({
      config, stateRoot, relativePath, text, data: note.data, classification,
      provider: completion.provider, model: completion.model, hash: initialHash,
      index, now: currentTime, moveFile, locked: false, localOnly: sourceLocalOnly,
    }));
  } catch (error) {
    const failure = nextFailure(previousAttempts);
    const patch = {
      classification_status: failure.action === 'review' ? 'review' : 'retrying',
      classification_reason: 'AI 분류를 완료하지 못함',
      classification_attempts: failure.attempts,
      classification_error: errorCode(error),
      content_hash: initialHash,
      ...(sourceLocalOnly ? { local_only: true } : {}),
    };
    if (failure.action === 'review') {
      return sendToReview({
        config, stateRoot, relativePath, text, patch, error: patch.classification_error,
        moveFile, now: currentTime, dryRun, localOnly: sourceLocalOnly,
      });
    }
    if (!dryRun) {
      await applyTransaction({
        vaultRoot: config.vault_path,
        stateRoot,
        writes: new Map([[relativePath, updateFrontmatter(text, patch)]]),
        expected: new Map([[relativePath, text]]),
      });
    }
    return { status: 'retry', path: relativePath, error: patch.classification_error };
  }
}
