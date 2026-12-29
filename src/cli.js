import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

import {
  configWithSecrets,
  loadConfig,
  promptOpenAIKey,
  saveConfig,
  setGitHubToken,
  stateRoot as configStateRoot,
} from './config.js';
import { formatDoctor, runDoctor, verifyVaultBinding } from './doctor.js';
import { pruneRetention, writeLog } from './log.js';
import { processNote, prepareSubjectDirectories, validateSubjectDirectoryScopes } from './processor.js';
import {
  installService,
  serviceStatus,
  uninstallService,
} from './service.js';
import {
  listTransactions,
  moveWithObsidian,
  restoreTransaction,
  stageSubjectBases,
} from './vault.js';
import { createWorker, scanPaths } from './worker.js';
import { applyApprovedTags } from './tag-approvals.js';
import { assertTaggable, suggestTags, suggestionPath } from './tag-suggestions.js';
import { resolveSafeVaultPath } from './paths.js';
import { loadTaxonomy } from './taxonomy.js';
import { applySubjectManifest, readApprovedManifest } from './subject-manifest.js';
import { captureLinkSnapshot, linkSnapshotHash } from './link-audit.js';
import { applyLinkedNotes, planLinkedNotes } from './linked-notes.js';
import {
  clearWorkerParticipant,
  readNoteFile,
  runNoteClassify,
  runNotePublish,
  runNoteRequeue,
  runNoteRepairFrontmatter,
  runNoteReviewRetry,
  runNoteUpdate,
  writeWorkerParticipant,
} from './note-update.js';
import { releaseAbandonedLock, vaultLockPath } from './vault-lock.js';
import {
  parseFieldFilter,
  parseFields,
  parseLimit,
  parseScopes,
  parseSnippets,
  parseSort,
  searchNotes,
} from './note-search.js';
import { readNoteEvidence } from './note-evidence.js';
import { parseNote } from './note.js';
import { downgradePublicInputsToV2, fetchVerifiedPublicInput } from './public-input.js';
import {
  approveInboxPromotionDraft,
  auditInbox,
  gcPublicInputs,
  inspectWorkerHealth,
  planInboxPromotion,
} from './worker-health.js';
import {
  AXIS_STATUSES,
  FUSION_STATUSES,
  HANDOFF_POLICIES,
  IDEA_SIGNALS,
  PAPER_AXES,
  PAPER_STATUSES,
  addPaperAxis,
  archiveFusion,
  auditFusions,
  buildSynapseGuide,
  discoverIdeas,
  exportPapersForLab,
  findRelatedNotes,
  getSynapseActivity,
  indexVault,
  linkVault,
  listFusions,
  listPaperAxes,
  listPapers,
  listSynapseIdeas,
  loadPaperAxes,
  mutePaperAxis,
  openSynapseDb,
  refreshFusionNote,
  runFusionDiscovery,
  searchSynapse,
  serveSynapseMcp,
  setPaperAxisStatus,
  synapseDbPath,
  synapseStatus,
  triagePaper,
  verifyFusion,
  watchPapers,
} from './synapse/index.js';


const HELP = `Obsidian AI 자동 분류 v1

사용법:
  obsidian-automation setup
  obsidian-automation doctor
  obsidian-automation worker [--once]
  obsidian-automation worker health [--json]
  obsidian-automation worker gc-inputs [--dry-run | --apply --manifest <file> --sha256 <hex> | --restore <runId>] [--json]
  obsidian-automation worker downgrade-inputs-v2 [--dry-run | --apply] [--json]
  obsidian-automation inbox audit [--json]
  obsidian-automation inbox promote-plan [--path <vault-relative.md>]... [--output <draft.json>] [--json]
  obsidian-automation inbox promote-plan --approve-draft <draft.json> --output <approved.json> [--json]
  obsidian-automation github-token <token>
  obsidian-automation run-once --dry-run [vault-relative-note.md]
  obsidian-automation service install|uninstall|status [--config-root <dir>]
  obsidian-automation restore list|<transaction-id>
  obsidian-automation subject apply --manifest <private-json> --sha256 <digest>
  obsidian-automation subject snapshot
  obsidian-automation subject stage-bases --directory <private-directory>
  obsidian-automation linked-notes plan --source-uri <uri> [--vault-root <path>] [--refresh-remote]
  obsidian-automation linked-notes apply --plan <file> --packet <file> [--dry-run]
  obsidian-automation note update --path <vault-relative.md> --source <canonical-url> --expected-file <file> --replacement-file <file>
  obsidian-automation note repair-frontmatter --path <vault-relative.md> --quote-field source_title --expected-sha256 <hash> [--apply]
  obsidian-automation note publish --path <vault-relative.md> --source <canonical-url> --replacement-file <file>
  obsidian-automation note publish --path <vault-relative.md> --local-only [--expected-sha256 <hash>] [--expected-config-sha256 <hash>] [--expected-vault-root <dir>] --replacement-file <file>
  obsidian-automation note update --path <vault-relative.md> --local-only --expected-file <file> --replacement-file <file>
  obsidian-automation note classify --path <vault-relative.md> --primary-topic <topic> [--secondary-topic <topic>]... [--resource-form <form|null>]
  obsidian-automation tags suggest --path <vault-relative.md> [--dry-run]
  obsidian-automation tags apply
  obsidian-automation note requeue (--path <vault-relative.md> | --all-missing-input) [--recover-verified-journal | --owner-approved [--approval-note <text>] [--clear-quarantine]] [--expected-sha256 <hex>] [--dry-run] [--json]
  obsidian-automation note review-retry --path <vault-relative.md> --source <canonical-url> --expected-file <file>
  obsidian-automation note evidence --publish-transaction <id> --path <vault-relative.md> --expected-vault-root <dir> --expected-state-root <dir> --expected-helper-sha256 <hash> [--expected-current-sha256 <hash>] [--expected-source <canonical-url>] [--expected-local-only] --json
  obsidian-automation note search [--query <text>] [--all-terms] [--field key=value]... [--topic <topic>]... [--topic-any <topics>]... [--tag <tag>]... [--tag-any <tags>]... [--text <literal>] [--scope all|inbox|notes|review|lore|second-brain] [--sort relevance|updated] [--snippets <0..3>] [--fields a,b] [--limit <n>] [--json]
  obsidian-automation lock status [--vault <path>]
  obsidian-automation lock release [--vault <path>] (--owner-token <uuid> | --owner-none) --confirm-process-stopped
  obsidian-automation synapse index [--full] [--no-embed] [--json]
  obsidian-automation synapse related <vault-relative.md> [--k <n>] [--explain] [--json]
  obsidian-automation synapse search --query <text> [--k <n>] [--no-embed] [--json]
  obsidian-automation synapse status [--json]
  obsidian-automation synapse link [--path <vault-relative.md>] [--dry-run | --apply] [--daily-cap <n>] [--no-jev] [--refresh-jev] [--json]
  obsidian-automation synapse activity [--days <n>] [--json]
  obsidian-automation synapse ideas [list] [--limit <n>] [--signal <all|cross_topic_bridge|concept_triangle|limitation_solution|paper_repo_gap>] [--status <status>] [--write-notes] [--dry-run | --apply] [--json]
  obsidian-automation synapse fusion [list] [--limit <n>] [--daily-cap <n>] [--status <all|draft|active|pending_synthesis|evergreen|needs_review|stale|superseded|archived>] [--write-notes] [--no-agy] [--allow-local-llm] [--dry-run | --apply] [--json]
  obsidian-automation synapse fusion audit [--dry-run | --apply] [--json]
  obsidian-automation synapse fusion refresh <id> [--dry-run | --apply] [--json]
  obsidian-automation synapse fusion verify <id> [--evergreen] [--dry-run | --apply] [--json]
  obsidian-automation synapse fusion archive <id> [--dry-run | --apply] [--json]
  obsidian-automation synapse papers watch [--axis <all|harness|self_eval|memory_context|tool_boundary|overconfidence_calibration|...>] [--max-results <n>] [--daily-limit <n>] [--dry-run | --apply] [--json]
  obsidian-automation synapse papers list [--status <candidate|triaged|analyzed|dismissed>] [--axis <all|...>] [--limit <n>] [--json]
  obsidian-automation synapse papers triage <paper-id> --status <candidate|triaged|analyzed|dismissed> [--note-path <path>] [--json]
  obsidian-automation synapse papers axis list [--json]
  obsidian-automation synapse papers axis add <slug> --label <text> --queries <q1,q2> --keywords <k1,k2> [--exclude <kw1,kw2>] [--policy <always|threshold|radar_only>] [--threshold <0..50>] [--quota <1..20>] [--status <active|paused|excluded>] [--dry-run | --apply] [--json]
  obsidian-automation synapse papers axis pause|resume|exclude <slug> [--dry-run | --apply] [--json]
  obsidian-automation synapse papers axis mute <slug> --exclude <kw1,kw2> [--replace] [--dry-run | --apply] [--json]
  obsidian-automation synapse papers export-lab [--limit <n>] [--axis <all|id>] [--include-exported] [--dry-run | --apply] [--json]
  obsidian-automation synapse guide [--json]
  obsidian-automation synapse serve-mcp
  각 명령에서 --config-root <dir>을 지정할 수 있습니다.
`;

export async function discoverVaults({ home = homedir() } = {}) {
  try {
    const settings = JSON.parse(await readFile(path.join(
      home, 'Library', 'Application Support', 'obsidian', 'obsidian.json',
    ), 'utf8'));
    return Object.values(settings.vaults ?? {})
      .filter((vault) => typeof vault.path === 'string')
      .map((vault) => ({ name: path.basename(vault.path), path: vault.path }));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function defaultPrepareDirectories(config) {
  await Promise.all(Object.values(config.paths).map((relativePath) => (
    resolveSafeVaultPath(config.vault_path, relativePath).then((directory) => mkdir(directory, { recursive: true }))
  )));
}

async function defaultListInbox(config, { stateRoot } = {}) {
  return (await scanPaths(config, { stateRoot })).filter((relativePath) => (
    relativePath === config.paths.inbox || relativePath.startsWith(`${config.paths.inbox}/`)
  ));
}

function interactiveAsk() {
  const readline = createInterface({ input: stdin, output: stdout });
  return {
    ask: async ({ question, defaultValue = '' }) => {
      const suffix = defaultValue ? ` [${defaultValue}]` : '';
      const answer = (await readline.question(`${question}${suffix}: `)).trim();
      return answer || defaultValue;
    },
    close: () => readline.close(),
  };
}

export async function runSetup({
  home = homedir(),
  stateRoot,
  ask,
  write = console.log,
  deps = {},
} = {}) {
  const interactive = ask ? null : interactiveAsk();
  const question = ask ?? interactive.ask;
  const d = {
    load: () => loadConfig({ home, stateRoot }),
    discover: () => discoverVaults({ home }),
    promptKey: () => promptOpenAIKey(),
    save: (value) => saveConfig(value, { home, stateRoot }),
    withSecrets: configWithSecrets,
    doctor: runDoctor,
    prepareDirectories: defaultPrepareDirectories,
    prepareSubjects: prepareSubjectDirectories,
    validateSubjectScopes: validateSubjectDirectoryScopes,
    listInbox: defaultListInbox,
    notePublish: runNotePublish,
    readNoteFile,
    process: processNote,
    install: (config, diagnosis) => installService({ config, home, doctor: async () => diagnosis }),
    now: () => new Date(),
    ...deps,
  };

  try {
    const config = await d.load();
    const discovered = await d.discover();
    if (discovered.length) write(`발견한 vault: ${discovered.map((vault) => vault.name).join(', ')}`);
    config.vault_path = await question({
      id: 'vault_path', question: 'Vault 경로', defaultValue: discovered[0]?.path ?? config.vault_path,
    });
    config.vault_name = await question({
      id: 'vault_name', question: 'Obsidian CLI vault 이름', defaultValue: discovered.find((vault) => vault.path === config.vault_path)?.name ?? path.basename(config.vault_path),
    });
    config.providers.primary = 'openai';
    config.providers.fallback = null;
    config.providers.openai = { ...config.providers.openai, base_url: 'https://api.openai.com/v1', model: 'gpt-6.1-terra', reasoning_effort: 'high' };
    const folders = await question({
      id: 'local_only_folders',
      question: '로컬 전용 폴더(쉼표 구분, 선택)',
      defaultValue: (config.local_only_folders ?? []).join(','),
    });
    config.local_only_folders = folders.split(',').map((value) => value.trim()).filter(Boolean);
    delete config.activation_approved_at;

    if (config.providers.primary === 'openai') {
      write('OpenAI 키를 macOS Keychain 프롬프트에 입력하세요. 입력은 화면에 표시되지 않습니다.');
      await d.promptKey();
    }
    const runtimeConfig = await d.withSecrets(config);
    const diagnosis = await d.doctor(runtimeConfig);
    write(formatDoctor(diagnosis));
    if (!diagnosis.ok) return 1;

    await d.validateSubjectScopes({ config });
    await d.prepareDirectories(config);
    await d.prepareSubjects({ config, stateRoot: configStateRoot({ home, stateRoot }) });
    let inbox = await d.listInbox(config, { stateRoot: configStateRoot({ home, stateRoot }) });
    if (!inbox.length) {
      write('기존 노트는 자동 승인하지 않습니다. 선택한 Vault에 신규 공개 노트를 게시하거나 비워서 취소하세요.');
      const relativePath = await question({ id: 'publish_path', question: '신규 수집함 노트 경로', defaultValue: '' });
      if (!relativePath) return 1;
      const source = await question({ id: 'publish_source', question: '공개 출처 URL', defaultValue: '' });
      const replacementFile = await question({ id: 'publish_replacement_file', question: '준비한 노트 파일 경로', defaultValue: '' });
      if (!source || !replacementFile) return 1;
      const result = await d.notePublish({ config, stateRoot: configStateRoot({ home, stateRoot }), relativePath, source, replacementText: await d.readNoteFile(replacementFile) });
      write(JSON.stringify(result, null, 2));
      if (result.status !== 'published') return 1;
      inbox = await d.listInbox(config, { stateRoot: configStateRoot({ home, stateRoot }) });
      if (!inbox.includes(relativePath)) return 1;
    }
    const selected = await question({
      id: 'dry_run_note', question: 'Dry-run 노트', defaultValue: inbox[0],
    });
    if (!inbox.includes(selected)) throw new Error('선택한 노트가 수집함에 없습니다.');
    const preview = await d.process({
      config: runtimeConfig,
      stateRoot: configStateRoot({ home, stateRoot }),
      relativePath: selected,
      dryRun: true,
    });
    write(JSON.stringify(preview, null, 2));
    if (preview.status !== 'dry-run' || preview.error || !preview.classification) return 1;

    const approval = await question({
      id: 'approve_install', question: '이 설정으로 LaunchAgent를 설치할까요? (yes/no)', defaultValue: 'no',
    });
    if (!['y', 'yes'].includes(approval.toLocaleLowerCase())) {
      write('설치하지 않았습니다. 기존 설정과 Keychain 항목은 보존됩니다.');
      return 0;
    }
    config.activation_approved_at = d.now().toISOString();
    runtimeConfig.activation_approved_at = config.activation_approved_at;
    await d.save(config);
    await d.install(runtimeConfig, diagnosis);
    write('LaunchAgent를 설치했습니다.');
    return 0;
  } finally {
    interactive?.close();
  }
}

async function runtimeConfig(home, { stateRoot } = {}) {
  const config = await loadConfig({ home, stateRoot });
  try {
    return await configWithSecrets(config, { home, stateRoot });
  } catch {
    if (config.providers.openai) config.providers.openai.api_key = '';
    return config;
  }
}

async function readLockState(lockPath) {
  let present = true;
  try {
    await stat(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') present = false;
    else throw error;
  }
  let owner = null;
  try {
    const parsed = JSON.parse(await readFile(path.join(lockPath, 'owner.json'), 'utf8'));
    owner = parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    owner = null;
  }
  return { present, owner };
}

async function workerCommand(config, stateRoot, deps) {
  if (!config.activation_approved_at) {
    const error = new Error('activation_not_approved');
    error.code = 'activation_not_approved';
    throw error;
  }

  const vaultRoot = config.vault_path;
  let worker = null;
  let participantStamped = false;
  let maintenance = null;
  let maintenanceJob = null;
  let stopping = false;
  let shutdownError = null;
  let settleInitialization;
  let settleStopped;
  const initialization = new Promise((resolve) => { settleInitialization = resolve; });
  const stopped = new Promise((resolve) => { settleStopped = resolve; });
  let shutdownPromise = null;

  const releaseParticipation = async () => {
    if (!participantStamped) return;
    participantStamped = false;
    await deps.clearWorkerParticipant({ vaultRoot });
  };

  const shutdown = () => {
    shutdownPromise ??= (async () => {
      await initialization;
      clearInterval(maintenance);
      if (worker) await worker.closeAndWait();
      if (maintenanceJob) await maintenanceJob;
      await releaseParticipation();
    })();
    return shutdownPromise;
  };

  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(maintenance);
    try {
      worker?.close();
    } catch (error) {
      shutdownError = error;
    }
    shutdown().then(settleStopped, (error) => {
      shutdownError ??= error;
      settleStopped();
    });
  };
  const onSignal = () => stop();

  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    try {
      if (!stopping) {
        await deps.prune(stateRoot, {
          backupRetentionDays: config.backup_retention_days,
          logRetentionDays: config.log_retention_days,
          vaultRoot,
        });
      }
      if (!stopping) {
        maintenance = setInterval(() => {
          if (stopping || maintenanceJob) return;
          maintenanceJob = deps.prune(stateRoot, {
            backupRetentionDays: config.backup_retention_days,
            logRetentionDays: config.log_retention_days,
            vaultRoot,
          }).catch(() => {}).finally(() => { maintenanceJob = null; });
        }, 6 * 60 * 60 * 1_000);
        maintenance.unref?.();
        await deps.writeWorkerParticipant({ vaultRoot });
        participantStamped = true;
      }
      if (!stopping) {
        worker = deps.createWorker({
          config,
          stateRoot,
          process: async (relativePath) => {
            const started = Date.now();
            const result = await deps.process({ config, stateRoot, relativePath });
            await deps.log(stateRoot, 'processed', {
              path: result.path ?? relativePath,
              status: result.status,
              error: result.error,
              error_class: result.error_class,
              attempts: result.attempts,
              quarantined: result.quarantined,
              next_eligible_at: result.next_eligible_at,
              transaction_id: result.transaction_id,
              publish_id: result.publish_id,
              tag_suggestion: result.tag_suggestion,
              duration_ms: Date.now() - started,
            }).catch(() => {});
            return result;
          },
          ...(config.tag_suggestions?.enabled === true ? {
            approvals: {
              path: suggestionPath(config),
              run: async () => {
                const result = await deps.applyTags({ config, stateRoot });
                if (result.status === 'idle') return;
                await deps.log(stateRoot, 'tags_approved', {
                  status: result.status,
                  path: result.applied.join(', ') || undefined,
                  error: result.rejected.map(({ target, error }) => `${error}: ${target}`).join(', ') || undefined,
                  transaction_id: result.transaction_id,
                }).catch(() => {});
              },
            },
          } : {}),
          onError: (error, relativePath) => void deps.log(stateRoot, 'worker_error', {
            path: relativePath,
            status: 'error',
            error: error?.code ?? 'worker_error',
          }).catch(() => {}),
        });
        await worker.start();
      }
    } finally {
      settleInitialization();
    }
    await stopped;
    if (shutdownError) throw shutdownError;
  } catch (error) {
    stopping = true;
    await shutdown().catch(() => {});
    throw error;
  } finally {
    clearInterval(maintenance);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}

async function withSynapseDb(config, stateRoot, { readOnly = true }, fn) {
  const dbPath = synapseDbPath(config, stateRoot);
  if (!existsSync(dbPath)) {
    throw Object.assign(new Error('synapse_db_missing'), {
      code: 'synapse_db_missing',
      detail: `Run "obsidian-automation synapse index" first (${dbPath})`,
    });
  }
  const db = openSynapseDb(dbPath, { readOnly });
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

export async function runCli(argv, {
  home = homedir(),
  write = console.log,
  writeError = console.error,
  deps = {},
} = {}) {
  let rootOverride;
  const stripped = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--config-root') { stripped.push(argv[index]); continue; }
    const value = argv[++index];
    if (rootOverride !== undefined || !value || value.startsWith('--')) {
      writeError('invalid --config-root');
      return 2;
    }
    rootOverride = value;
  }
  const d = {
    load: () => loadConfig({ home, stateRoot: rootOverride }),
    loadRuntime: () => runtimeConfig(home, { stateRoot: rootOverride }),
    setGitHubToken: (token) => setGitHubToken(token),
    stateRoot: () => configStateRoot({ home, stateRoot: rootOverride }),
    doctor: runDoctor,
    process: processNote,
    scan: scanPaths,
    install: (config) => installService({ config, home, stateRoot: rootOverride }),
    uninstall: async () => uninstallService({ home, stateRoot: rootOverride, config: rootOverride === undefined ? undefined : await d.load() }),
    status: async () => serviceStatus({ home, stateRoot: rootOverride, config: rootOverride === undefined ? undefined : await d.load() }),
    listTransactions,
    restore: restoreTransaction,
    createWorker,
    prune: pruneRetention,
    log: writeLog,
    loadTaxonomy,
    planLinkedNotes,
    applyLinkedNotes,
    readNoteFile,
    noteUpdate: runNoteUpdate,
    noteRepairFrontmatter: runNoteRepairFrontmatter,
    noteClassify: runNoteClassify,
    suggestTags,
    applyTags: applyApprovedTags,
    fetchPublicInput: fetchVerifiedPublicInput,
    notePublish: runNotePublish,
    noteRequeue: runNoteRequeue,
    noteReviewRetry: runNoteReviewRetry,
    noteEvidence: readNoteEvidence,
    searchNotes,
    writeWorkerParticipant,
    clearWorkerParticipant,
    vaultLockPath,
    releaseAbandonedLock,
    readLockState,
    inspectWorkerHealth,
    auditInbox,
    gcPublicInputs,
    downgradePublicInputsToV2,
    planInboxPromotion,
    approveInboxPromotionDraft,
    synapseIndex: ({ config, stateRoot, full, noEmbed }) => indexVault({ config, stateRoot, full, noEmbed }),
    synapseRelated: ({ config, stateRoot, notePath, k, explain }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: true },
      (db) => findRelatedNotes({ db, notePath, k, explain, config }),
    ),
    synapseSearch: ({ config, stateRoot, query, k, noEmbed }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: true },
      (db) => searchSynapse({ db, query, k, noEmbed, config, stateRoot }),
    ),
    synapseStatus: ({ config, stateRoot }) => synapseStatus({
      dbPath: synapseDbPath(config, stateRoot),
      config,
      stateRoot,
    }),
    synapseLink: ({ config, stateRoot, targetPath, apply, dailyCap, noJev, refreshJev }) => linkVault({
      config,
      stateRoot,
      targetPath,
      apply,
      dailyCap,
      noJev,
      refreshJev,
    }),
    synapseActivity: ({ config, stateRoot, days }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: true },
      (db) => getSynapseActivity({ db, days }),
    ),
    synapseIdeasDiscover: ({ config, stateRoot, limit, signal, writeNotes, apply }) => discoverIdeas({
      config,
      stateRoot,
      limit,
      signal,
      writeNotes,
      apply,
    }),
    synapseIdeasList: ({ config, stateRoot, status, limit }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: true },
      (db) => listSynapseIdeas({ db, status, limit }),
    ),
    synapsePapersWatch: ({ config, stateRoot, axis, maxResults, dailyLimit, apply }) => watchPapers({
      config,
      stateRoot,
      axis,
      maxResults,
      dailyLimit,
      apply,
    }),
    synapsePapersList: ({ config, stateRoot, status, axis, limit }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: true },
      (db) => listPapers({ db, status, axis, limit, stateRoot, config }),
    ),
    synapsePapersTriage: ({ config, stateRoot, paperId, status, notePath }) => withSynapseDb(
      config,
      stateRoot,
      { readOnly: false },
      (db) => triagePaper({ db, paperId, status, notePath }),
    ),
    synapsePapersAxisList: ({ config, stateRoot }) => listPaperAxes({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
    }),
    synapsePapersAxisAdd: ({
      config,
      stateRoot,
      id,
      label,
      status,
      handoff_policy,
      handoff_threshold,
      daily_quota,
      queryTerms,
      keywords,
      excludeKeywords,
      apply,
    }) => addPaperAxis({
      config,
      stateRoot,
      id,
      label,
      status,
      handoff_policy,
      handoff_threshold,
      daily_quota,
      queryTerms,
      keywords,
      excludeKeywords,
      apply,
    }),
    synapsePapersAxisStatus: ({ config, stateRoot, id, status, apply }) => setPaperAxisStatus({
      config,
      stateRoot,
      id,
      status,
      apply,
    }),
    synapsePapersAxisMute: ({ config, stateRoot, id, excludeKeywords, replace, apply }) => mutePaperAxis({
      config,
      stateRoot,
      id,
      excludeKeywords,
      replace,
      apply,
    }),
    synapsePapersExportLab: ({ config, stateRoot, limit, axis, includeAlreadyExported, apply }) => exportPapersForLab({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      limit,
      axis,
      includeAlreadyExported,
      apply,
    }),
    synapseGuide: ({ config, stateRoot }) => buildSynapseGuide({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
    }),
    synapseFusionRun: ({ config, stateRoot, limit, dailyCap, apply, writeNotes, noAgy, allowLocalLlm }) => runFusionDiscovery({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      limit,
      dailyCap,
      apply,
      writeNotes,
      noAgy,
      allowLocalLlm,
    }),
    synapseFusionList: ({ config, stateRoot, status, limit }) => listFusions({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      status,
      limit,
    }),
    synapseFusionAudit: ({ config, stateRoot, apply }) => auditFusions({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      apply,
    }),
    synapseFusionRefresh: ({ config, stateRoot, fusionId, apply }) => refreshFusionNote({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      fusionId,
      apply,
    }),
    synapseFusionVerify: ({ config, stateRoot, fusionId, evergreen, apply }) => verifyFusion({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      fusionId,
      evergreen,
      apply,
    }),
    synapseFusionArchive: ({ config, stateRoot, fusionId, apply }) => archiveFusion({
      config,
      stateRoot,
      dbPath: synapseDbPath(config, stateRoot),
      fusionId,
      apply,
    }),
    synapseServeMcp: ({ config, stateRoot }) => serveSynapseMcp({ config, stateRoot }),
    ...deps,
  };
  const [command = 'help', subcommand, ...rest] = stripped;

  try {
    if (command === 'help' || command === '--help' || command === '-h') {
      write(HELP);
      return 0;
    }
    if (command === 'setup') {
      if (rootOverride !== undefined) {
        writeError('setup refuses LaunchAgent mutation with --config-root');
        return 2;
      }
      return runSetup({ home, stateRoot: rootOverride, write, ask: deps.ask, deps });
    }
    if (command === 'github-token') {
      const token = (subcommand ?? '').trim();
      if (!token) {
        writeError('github-token <token> 형식이 필요합니다.');
        return 2;
      }
      await d.setGitHubToken(token);
      write('GitHub token을 Keychain(ObsidianAutomation.GitHub)에 저장했습니다. worker 재시작 후 적용됩니다.');
      return 0;
    }
    if (command === 'doctor') {
      const diagnosis = await d.doctor(await d.loadRuntime());
      write(formatDoctor(diagnosis));
      return diagnosis.ok ? 0 : 1;
    }
    if (command === 'run-once') {
      const args = [subcommand, ...rest].filter(Boolean);
      if (!args.includes('--dry-run')) {
        writeError('run-once는 --dry-run과 함께 사용해야 합니다.');
        return 2;
      }
      const config = await d.loadRuntime();
      const selected = args.find((argument) => !argument.startsWith('-'));
      const paths = selected ? [selected] : await d.scan(config, { stateRoot: d.stateRoot() });
      for (const relativePath of paths) {
        const result = await d.process({
          config,
          stateRoot: d.stateRoot(),
          relativePath,
          dryRun: true,
        });
        write(JSON.stringify(result));
      }
      return 0;
    }
    if (command === 'linked-notes') {
      const allowed = subcommand === 'plan'
        ? new Set(['--source-uri', '--vault-root', '--refresh-remote'])
        : new Set(['--plan', '--packet', '--dry-run']);
      if (!['plan', 'apply'].includes(subcommand)) return 2;
      const options = {};
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (!allowed.has(flag) || Object.hasOwn(options, flag)) return 2;
        if (['--refresh-remote', '--dry-run'].includes(flag)) options[flag] = true;
        else {
          const value = rest[++index];
          if (!value || value.startsWith('--')) return 2;
          options[flag] = value;
        }
      }
      if (subcommand === 'plan' && !options['--source-uri']) return 2;
      if (subcommand === 'apply' && (!options['--plan'] || !options['--packet'])) return 2;
      const result = subcommand === 'plan'
        ? await d.planLinkedNotes({
          sourceUri: options['--source-uri'],
          vaultRoot: options['--vault-root'],
          stateRoot: path.join(d.stateRoot(), 'linked-refresh'),
          refreshRemote: options['--refresh-remote'] === true,
        })
        : await d.applyLinkedNotes({
          planPath: options['--plan'],
          packetPath: options['--packet'],
          dryRun: options['--dry-run'] === true,
        });
      write(JSON.stringify(result, null, 2));
      return 0;
    }
    if (command === 'note' && subcommand === 'search') {
      const singles = new Set(['--query', '--text', '--scope', '--limit', '--fields', '--sort', '--snippets']);
      const repeats = new Set(['--field', '--topic', '--topic-any', '--tag', '--tag-any']);
      const options = { fields: [], topics: [], topicsAny: [], tags: [], tagsAny: [] };
      let json = false;
      let allTerms = false;
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === '--json') {
          if (json) return 2;
          json = true;
          continue;
        }
        if (flag === '--all-terms') {
          if (allTerms) return 2;
          allTerms = true;
          continue;
        }
        const value = rest[++index];
        if (flag === '--query') {
          if (value === undefined || value.startsWith('--') || Object.hasOwn(options, flag)) return 2;
          options[flag] = value;
          continue;
        }
        if (!value || value.startsWith('--')) return 2;
        if (repeats.has(flag)) {
          if (flag === '--field') {
            options.fields.push(parseFieldFilter(value));
          } else if (flag === '--topic') {
            options.topics.push(value);
          } else if (flag === '--topic-any') {
            const parts = value.split(',').map((item) => item.trim()).filter(Boolean);
            if (!parts.length) return 2;
            options.topicsAny.push(...parts);
          } else if (flag === '--tag') {
            options.tags.push(value);
          } else {
            const parts = value.split(',').map((item) => item.trim()).filter(Boolean);
            if (!parts.length) return 2;
            options.tagsAny.push(...parts);
          }
          continue;
        }
        if (!singles.has(flag) || Object.hasOwn(options, flag)) return 2;
        options[flag] = value;
      }
      const hasQuery = Object.hasOwn(options, '--query');
      const scopeRaw = options['--scope'] ?? 'all';
      let sort;
      let snippets;
      try {
        parseScopes(scopeRaw);
        sort = parseSort(options['--sort'], { hasQuery });
        snippets = parseSnippets(options['--snippets']);
      } catch (error) {
        if (error?.code === 'invalid_scope' || error?.code === 'invalid_sort' || error?.code === 'invalid_snippets') {
          return 2;
        }
        throw error;
      }
      const limit = parseLimit(options['--limit']);
      const config = await d.load();
      const { roots, scopeByRoot } = parseScopes(scopeRaw, config);
      const result = await d.searchNotes({
        vaultRoot: config.vault_path,
        roots,
        scopeByRoot,
        fields: options.fields,
        topics: options.topics,
        topicsAny: options.topicsAny,
        tags: options.tags,
        tagsAny: options.tagsAny,
        text: options['--text'] ?? null,
        query: hasQuery ? options['--query'] : null,
        allTerms,
        sort,
        snippets,
        limit,
        projection: parseFields(options['--fields']),
      });
      if (json) {
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.complete === false) {
        write(`# partial: unreadable=${result.unreadableCount}`);
      }
      write(`# ${result.matched}/${result.scanned}${result.truncated ? ` (limit ${limit})` : ''}`);
      for (const note of result.notes) {
        write([note.path, note.primary_topic ?? '', note.note_type ?? '', note.verdict ?? ''].join('\t'));
      }
      for (const error of result.errors) write(`! ${error.path}\t${error.code}`);
      if (result.omittedErrorCount > 0) {
        write(`# omitted_errors=${result.omittedErrorCount}`);
      }
      return 0;
    }
    if (command === 'note' && subcommand === 'evidence') {
      const allowed = new Set(['--publish-transaction', '--path', '--expected-vault-root', '--expected-state-root', '--expected-helper-sha256', '--expected-current-sha256', '--expected-source', '--expected-local-only', '--json']);
      const options = {};
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (!allowed.has(flag) || Object.hasOwn(options, flag)) return 2;
        if (flag === '--json' || flag === '--expected-local-only') { options[flag] = true; continue; }
        const value = rest[++index];
        if (!value || value.startsWith('--')) return 2;
        options[flag] = value;
      }
      if (!options['--json'] || !options['--path'] || !options['--publish-transaction'] || !options['--expected-vault-root'] || !options['--expected-state-root'] || !options['--expected-helper-sha256']) return 2;
      if (options['--expected-local-only'] && options['--expected-source']) return 2;
      const localOnlyEvidence = options['--expected-local-only'] === true;
      let config;
      try {
        config = await d.load();
      } catch {
        write(JSON.stringify({
          version: localOnlyEvidence ? 2 : 1, relation: 'unlinked', savedRevision: null, currentRevision: null,
          transactionIds: [], backupSha256: null, observedAt: new Date().toISOString(), reason: 'evidence_unavailable',
          ...(localOnlyEvidence ? { beforeExists: null, localOnly: false, classificationInput: null } : {}),
        }));
        return 1;
      }
      const result = await d.noteEvidence({
        vaultRoot: config.vault_path,
        stateRoot: d.stateRoot(),
        expectedVaultRoot: options['--expected-vault-root'],
        expectedStateRoot: options['--expected-state-root'],
        expectedHelperSha256: options['--expected-helper-sha256'],
        publishTransaction: options['--publish-transaction'],
        relativePath: options['--path'],
        expectedCurrentSha256: options['--expected-current-sha256'],
        expectedSource: options['--expected-source'],
        ...(localOnlyEvidence ? { expectedLocalOnly: true } : {}),
      });
      write(JSON.stringify(result));
      return result.relation === 'unlinked' ? 1 : 0;
    }
    if (command === 'note' && subcommand === 'requeue') {
      const valueFlags = new Set(['--path', '--approval-note', '--expected-sha256']);
      const boolFlags = new Set([
        '--all-missing-input',
        '--recover-verified-journal',
        '--owner-approved',
        '--clear-quarantine',
        '--dry-run',
        '--json',
      ]);
      const options = {};
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (boolFlags.has(flag)) {
          if (Object.hasOwn(options, flag)) return 2;
          options[flag] = true;
          continue;
        }
        if (valueFlags.has(flag)) {
          if (Object.hasOwn(options, flag)) return 2;
          const value = rest[++index];
          if (!value || value.startsWith('--')) return 2;
          options[flag] = value;
          continue;
        }
        return 2;
      }
      const hasPath = Object.hasOwn(options, '--path');
      const allMissingInput = options['--all-missing-input'] === true;
      if (hasPath === allMissingInput) return 2;
      if (options['--recover-verified-journal'] && options['--owner-approved']) return 2;
      if (options['--clear-quarantine'] && !options['--owner-approved']) return 2;
      if (Object.hasOwn(options, '--approval-note') && !options['--owner-approved']) return 2;
      if (Object.hasOwn(options, '--expected-sha256') && (allMissingInput || !/^[a-f0-9]{64}$/u.test(options['--expected-sha256']))) {
        return 2;
      }

      const config = await d.load();
      const stateRoot = d.stateRoot();
      const result = await d.noteRequeue({
        config,
        stateRoot,
        relativePath: options['--path'] ?? null,
        allMissingInput,
        recoverVerifiedJournal: options['--recover-verified-journal'] === true,
        ownerApproved: options['--owner-approved'] === true,
        approvalNote: options['--approval-note'] ?? null,
        clearQuarantine: options['--clear-quarantine'] === true,
        expectedSha256: options['--expected-sha256'] ?? null,
        dryRun: options['--dry-run'] === true,
      });
      write(JSON.stringify(result, null, 2));
      if (allMissingInput) {
        return result.items.some((item) => item.status === 'held' || item.status === 'failed') ? 1 : 0;
      }
      return (result.status === 'queued' || result.status === 'would_queue') ? 0 : 1;
    }
    if (command === 'note') {
      const allowed = {
        update: new Set(['--path', '--source', '--local-only', '--expected-file', '--replacement-file']),
        'repair-frontmatter': new Set(['--path', '--quote-field', '--expected-sha256', '--apply']),
        publish: new Set(['--path', '--source', '--local-only', '--expected-sha256', '--expected-config-sha256', '--expected-vault-root', '--replacement-file']),
        'review-retry': new Set(['--path', '--source', '--expected-file']),
        classify: new Set(['--path', '--primary-topic', '--secondary-topic', '--resource-form']),
      }[subcommand];
      if (!allowed) return 2;
      const options = {};
      options['--secondary-topic'] = [];
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (!allowed.has(flag) || (flag !== '--secondary-topic' && Object.hasOwn(options, flag))) return 2;
        if (flag === '--local-only' || flag === '--apply') { options[flag] = true; continue; }
        const value = rest[++index];
        if (!value || value.startsWith('--')) return 2;
        if (flag === '--secondary-topic') options[flag].push(value);
        else options[flag] = value;
      }
      if (!options['--path']) return 2;
      if (subcommand === 'repair-frontmatter') {
        if (!options['--quote-field'] || !options['--expected-sha256']) return 2;
        const result = await d.noteRepairFrontmatter({
          config: await d.load(), stateRoot: d.stateRoot(), home,
          relativePath: options['--path'], quoteField: options['--quote-field'],
          expectedSha256: options['--expected-sha256'], dryRun: options['--apply'] !== true,
        });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      if (options['--local-only'] && options['--source']) return 2;
      if (subcommand !== 'classify' && !options['--local-only'] && !options['--source']) return 2;
      if (subcommand === 'classify' && !options['--primary-topic']) return 2;
      if (subcommand !== 'classify' && (subcommand === 'publish' ? !options['--replacement-file'] : !options['--expected-file'])) return 2;
      if (subcommand === 'update' && !options['--replacement-file']) return 2;
      if (Object.hasOwn(options, '--expected-sha256') && (subcommand !== 'publish' || !options['--local-only'] || options['--source'] || !/^[a-f0-9]{64}$/u.test(options['--expected-sha256']))) return 2;
      if (Object.hasOwn(options, '--expected-config-sha256') && (subcommand !== 'publish' || !options['--local-only'] || options['--source'] || !/^[a-f0-9]{64}$/u.test(options['--expected-config-sha256']))) return 2;
      if (Object.hasOwn(options, '--expected-vault-root') && (subcommand !== 'publish' || !options['--local-only'] || options['--source'] || !path.isAbsolute(options['--expected-vault-root']))) return 2;

      const config = await d.load();
      const stateRoot = d.stateRoot();
      if (subcommand === 'classify') {
        const result = await d.noteClassify({ config, stateRoot, relativePath: options['--path'], primaryTopic: options['--primary-topic'], secondaryTopics: options['--secondary-topic'], resourceForm: !options['--resource-form'] || options['--resource-form'] === 'null' ? null : options['--resource-form'] });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      const expectedText = options['--expected-file']
        ? await d.readNoteFile(options['--expected-file'])
        : undefined;
      const shared = {
        config,
        stateRoot,
        home,
        relativePath: options['--path'],
        source: options['--source'],
        localOnly: options['--local-only'] === true,
      };
      const result = subcommand === 'update'
        ? await d.noteUpdate({
          ...shared,
          expectedText,
          replacementText: await d.readNoteFile(options['--replacement-file']),
        })
        : subcommand === 'publish'
          ? await d.notePublish({
            ...shared,
            replacementText: await d.readNoteFile(options['--replacement-file']),
            ...(options['--expected-sha256'] !== undefined ? { expectedSha256: options['--expected-sha256'] } : {}),
            ...(options['--expected-config-sha256'] !== undefined ? { expectedConfigSha256: options['--expected-config-sha256'] } : {}),
            ...(options['--expected-vault-root'] !== undefined ? { expectedVaultRoot: options['--expected-vault-root'] } : {}),
          })
          : await d.noteReviewRetry({ ...shared, expectedText });
      write(JSON.stringify(result, null, 2));
      return result.status === 'held' ? 1 : 0;
    }
    if (command === 'tags' && ['suggest', 'apply'].includes(subcommand)) {
      const dryRun = rest.includes('--dry-run');
      const [flag, relativePath, ...extra] = rest.filter((value) => value !== '--dry-run');
      if (extra.length || (subcommand === 'apply' ? flag !== undefined || dryRun : flag !== '--path' || !relativePath)) return 2;
      const config = await d.loadRuntime();
      const stateRoot = d.stateRoot();
      if (subcommand === 'apply') {
        const result = await d.applyTags({ config, stateRoot });
        write(JSON.stringify(result, null, 2));
        return result.rejected.length ? 1 : 0;
      }
      const { data } = parseNote(await readFile(await resolveSafeVaultPath(config.vault_path, relativePath), 'utf8'));
      assertTaggable(config, relativePath, data);
      const publicEvidence = await d.fetchPublicInput(data.source, { token: config.github?.token, relaxed: data.source_access === 'relaxed' });
      const result = await d.suggestTags({ config, stateRoot, relativePath, publicEvidence, dryRun });
      write(JSON.stringify(result, null, 2));
      return 0;
    }
    if (command === 'lock') {
      if (!['status', 'release'].includes(subcommand)) return 2;
      const allowed = new Set(['--vault', '--owner-token', '--owner-none', '--confirm-process-stopped']);
      const options = {};
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (!allowed.has(flag) || Object.hasOwn(options, flag)) return 2;
        if (flag === '--owner-none' || flag === '--confirm-process-stopped') {
          options[flag] = true;
          continue;
        }
        const value = rest[++index];
        if (!value || value.startsWith('--')) return 2;
        options[flag] = value;
      }
      if (subcommand === 'status' && rest.length) {
        if (Object.keys(options).some((flag) => flag !== '--vault')) return 2;
      }

      const config = options['--vault'] ? null : await d.load();
      const vaultRoot = options['--vault'] ?? config.vault_path;
      const lockPath = await d.vaultLockPath(vaultRoot);
      const state = await d.readLockState(lockPath);

      if (subcommand === 'status') {
        write(JSON.stringify({ lock: lockPath, present: state.present, owner: state.owner }, null, 2));
        return 0;
      }

      if (!options['--confirm-process-stopped']) {
        writeError('lock release requires --confirm-process-stopped after verifying the recorded owner process is stopped');
        return 2;
      }
      const hasToken = Object.hasOwn(options, '--owner-token');
      const hasNone = options['--owner-none'] === true;
      if (hasToken === hasNone) {
        writeError('lock release needs exactly one of --owner-token <uuid> or --owner-none');
        return 2;
      }
      if (hasToken && (!/^[a-z0-9-]{1,160}$/iu.test(options['--owner-token']))) return 2;
      const ownerToken = hasToken ? options['--owner-token'] : null;
      await d.releaseAbandonedLock({ vaultRoot, ownerToken });
      write(JSON.stringify({ lock: lockPath, released: true, owner: state.owner }, null, 2));
      return 0;
    }
    if (command === 'subject' && subcommand === 'snapshot') {
      if (rest.length) return 2;
      const config = await d.load();
      await verifyVaultBinding(config);
      const snapshot = await captureLinkSnapshot({ vaultName: config.vault_name });
      write(JSON.stringify({ sha256: linkSnapshotHash(snapshot), files: snapshot.length }));
      return 0;
    }
    if (command === 'subject' && subcommand === 'stage-bases') {
      if (rest.length !== 2 || rest[0] !== '--directory') return 2;
      const config = await d.load();
      const result = await stageSubjectBases({ taxonomy: await d.loadTaxonomy(), vaultRoot: config.vault_path, stagingRoot: rest[1], basesPath: config.paths.bases, indexPath: `${config.paths.bases}/주제별 찾아보기.md` });
      write(JSON.stringify(result));
      return 0;
    }
    if (command === 'subject' && subcommand === 'apply') {
      if (rest.length !== 4 || rest[0] !== '--manifest' || rest[2] !== '--sha256') return 2;
      const manifest = await readApprovedManifest(rest[1], rest[3]);
      const result = await applySubjectManifest({ config: await d.load(), stateRoot: d.stateRoot(), manifest, manifestDigest: rest[3] });
      write(JSON.stringify(result, null, 2));
      return result.status === 'applied' ? 0 : 1;
    }
    if (command === 'service') {
      if (subcommand === 'install') {
        const plistPath = await d.install(await d.loadRuntime());
        write(plistPath);
        return 0;
      }
      if (subcommand === 'uninstall') {
        await d.uninstall();
        write('LaunchAgent를 제거했습니다. 설정·Keychain·vault·백업은 보존됩니다.');
        return 0;
      }
      if (subcommand === 'status') {
        write(JSON.stringify(await d.status()));
        return 0;
      }
      return 2;
    }
    if (command === 'restore') {
      if (!subcommand) return 2;
      const config = await d.load();
      const root = d.stateRoot();
      if (subcommand === 'list') {
        for (const transaction of await d.listTransactions(root)) write(JSON.stringify(transaction));
        return 0;
      }
      await d.restore({
        vaultRoot: config.vault_path,
        stateRoot: root,
        transactionId: subcommand,
        moveFile: async (from, to) => {
          await verifyVaultBinding(config);
          await moveWithObsidian({ vaultName: config.vault_name, from, to });
        },
      });
      write(`복원 완료: ${subcommand}`);
      return 0;
    }
    if (command === 'inbox') {
      if (subcommand === 'audit') {
        let json = false;
        for (const flag of rest) {
          if (flag === '--json' && !json) { json = true; continue; }
          return 2;
        }
        const config = await d.load();
        const result = await d.auditInbox({ config, stateRoot: d.stateRoot() });
        if (json) {
          write(JSON.stringify(result, null, 2));
        } else {
          const summary = Object.entries(result.by_state)
            .map(([key, count]) => `${key}=${count}`)
            .join(' ');
          write(`inbox_audit scanned=${result.scanned} errors=${result.audit_error_count} ${summary}`);
        }
        return 0;
      }
      if (subcommand === 'promote-plan') {
        const paths = [];
        const options = {};
        let json = false;
        for (let index = 0; index < rest.length; index += 1) {
          const flag = rest[index];
          if (flag === '--json') {
            if (json) return 2;
            json = true;
            continue;
          }
          if (flag === '--path') {
            const value = rest[++index];
            if (!value || value.startsWith('--')) return 2;
            paths.push(value);
            continue;
          }
          if (flag === '--output' || flag === '--approve-draft') {
            if (Object.hasOwn(options, flag)) return 2;
            const value = rest[++index];
            if (!value || value.startsWith('--')) return 2;
            options[flag] = value;
            continue;
          }
          return 2;
        }
        if (options['--approve-draft']) {
          if (paths.length > 0 || !options['--output']) return 2;
          const config = await d.load();
          const result = await d.approveInboxPromotionDraft({
            config,
            draftPath: options['--approve-draft'],
            outputPath: options['--output'],
          });
          write(JSON.stringify(result, null, 2));
          return 0;
        }
        const config = await d.load();
        const result = await d.planInboxPromotion({
          config,
          stateRoot: d.stateRoot(),
          paths: paths.length ? paths : null,
          outputPath: options['--output'] ?? null,
        });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      return 2;
    }
    if (command === 'worker') {
      if (subcommand === 'health') {
        let json = false;
        for (const flag of rest) {
          if (flag === '--json' && !json) { json = true; continue; }
          return 2;
        }
        const config = await d.load();
        const result = await d.inspectWorkerHealth({ config, stateRoot: d.stateRoot(), home });
        if (json) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`worker_health severity=${result.severity} reasons=${result.reasons.map((r) => `${r.severity}:${r.code}(${r.count})`).join(',') || 'none'}`);
        }
        return 0;
      }
      if (subcommand === 'gc-inputs') {
        const options = {};
        for (let index = 0; index < rest.length; index += 1) {
          const flag = rest[index];
          if (['--dry-run', '--apply', '--json'].includes(flag)) {
            if (Object.hasOwn(options, flag)) return 2;
            options[flag] = true;
            continue;
          }
          if (['--manifest', '--sha256', '--restore'].includes(flag)) {
            if (Object.hasOwn(options, flag)) return 2;
            const value = rest[++index];
            if (!value || value.startsWith('--')) return 2;
            options[flag] = value;
            continue;
          }
          return 2;
        }
        const modeCount = Number(Boolean(options['--dry-run'])) + Number(Boolean(options['--apply'])) + Number(Boolean(options['--restore']));
        if (modeCount > 1) return 2;
        if (options['--apply'] && (!options['--manifest'] || !options['--sha256'])) return 2;
        if (!options['--apply'] && (options['--manifest'] || options['--sha256'])) return 2;
        const config = await d.load();
        const result = await d.gcPublicInputs({
          config,
          stateRoot: d.stateRoot(),
          apply: options['--apply'] === true,
          manifestPath: options['--manifest'] ?? null,
          manifestSha256: options['--sha256'] ?? null,
          restoreRunId: options['--restore'] ?? null,
        });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      if (subcommand === 'downgrade-inputs-v2') {
        const options = {};
        for (const flag of rest) {
          if (['--dry-run', '--apply', '--json'].includes(flag) && !Object.hasOwn(options, flag)) {
            options[flag] = true;
            continue;
          }
          return 2;
        }
        if (options['--dry-run'] && options['--apply']) return 2;
        const config = await d.load();
        const result = await d.downgradePublicInputsToV2({
          config,
          stateRoot: d.stateRoot(),
          apply: options['--apply'] === true,
        });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      if (subcommand && (subcommand !== '--once' || rest.length)) return 2;
      const config = await d.loadRuntime();
      if (subcommand === '--once') {
        if (!config.activation_approved_at) throw Object.assign(new Error('activation_not_approved'), { code: 'activation_not_approved' });
        const stateRoot = d.stateRoot();
        const processed = [];
        for (const relativePath of await d.scan(config, { stateRoot })) {
          const started = Date.now();
          const result = await d.process({ config, stateRoot, relativePath });
          await d.log(stateRoot, 'processed', {
            path: result.path ?? relativePath,
            status: result.status,
            error: result.error,
            error_class: result.error_class,
            attempts: result.attempts,
            quarantined: result.quarantined,
            next_eligible_at: result.next_eligible_at,
            transaction_id: result.transaction_id,
            publish_id: result.publish_id,
            duration_ms: Date.now() - started,
          }).catch(() => {});
          processed.push(result);
        }
        write(JSON.stringify({ processed }));
        return 0;
      }
      await workerCommand(config, d.stateRoot(), d);
      return 0;
    }
    if (command === 'synapse') {
      const parsePositiveK = (raw) => {
        const num = Number(raw);
        return Number.isInteger(num) && num >= 1 && num <= 100 ? num : null;
      };
      if (subcommand === 'index') {
        const options = {};
        for (const flag of rest) {
          if (!['--full', '--no-embed', '--json'].includes(flag) || Object.hasOwn(options, flag)) return 2;
          options[flag] = true;
        }
        const config = await d.load();
        const result = await d.synapseIndex({
          config,
          stateRoot: d.stateRoot(),
          full: options['--full'] === true,
          noEmbed: options['--no-embed'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_index scanned=${result.scanned} indexed=${result.indexed} skipped=${result.skipped} removed=${result.removed} chunks=${result.chunks_total} embedded=${result.chunks_embedded} mode=${result.embed_mode} duration_ms=${result.duration_ms}`);
        }
        return 0;
      }
      if (subcommand === 'related') {
        const options = {};
        let notePath = null;
        for (let index = 0; index < rest.length; index += 1) {
          const arg = rest[index];
          if (arg === '--explain' || arg === '--json') {
            if (Object.hasOwn(options, arg)) return 2;
            options[arg] = true;
            continue;
          }
          if (arg === '--k') {
            if (Object.hasOwn(options, arg)) return 2;
            const value = rest[++index];
            const kVal = parsePositiveK(value);
            if (!kVal) return 2;
            options[arg] = kVal;
            continue;
          }
          if (arg.startsWith('--') || notePath !== null) return 2;
          notePath = arg;
        }
        if (!notePath) return 2;
        const config = await d.load();
        const result = await d.synapseRelated({
          config,
          stateRoot: d.stateRoot(),
          notePath,
          k: options['--k'] ?? 8,
          explain: options['--explain'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`# ${result.note.path} (${result.mode})`);
          for (const c of result.candidates) {
            const pol = `${c.external_policy.tier}:${c.external_policy.allowed ? 'allow' : c.external_policy.reason}`;
            write(`${c.score}\t${c.cos ?? '-'}\t[${pol}]\t${c.path}`);
          }
        }
        return 0;
      }
      if (subcommand === 'search') {
        const options = {};
        for (let index = 0; index < rest.length; index += 1) {
          const flag = rest[index];
          if (flag === '--no-embed' || flag === '--json') {
            if (Object.hasOwn(options, flag)) return 2;
            options[flag] = true;
            continue;
          }
          if (flag === '--query') {
            if (Object.hasOwn(options, flag)) return 2;
            const value = rest[++index];
            if (value === undefined || !value.trim() || value.startsWith('--')) return 2;
            options[flag] = value;
            continue;
          }
          if (flag === '--k') {
            if (Object.hasOwn(options, flag)) return 2;
            const value = rest[++index];
            const kVal = parsePositiveK(value);
            if (!kVal) return 2;
            options[flag] = kVal;
            continue;
          }
          return 2;
        }
        if (!options['--query']) return 2;
        const config = await d.load();
        const result = await d.synapseSearch({
          config,
          stateRoot: d.stateRoot(),
          query: options['--query'],
          k: options['--k'] ?? 10,
          noEmbed: options['--no-embed'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`# ${result.query} (${result.mode}, ${result.results.length})`);
          for (const r of result.results) {
            write(`${r.score}\t${r.path}\t${r.section}`);
          }
        }
        return 0;
      }
      if (subcommand === 'status') {
        let json = false;
        for (const flag of rest) {
          if (flag === '--json' && !json) { json = true; continue; }
          return 2;
        }
        const config = await d.load();
        const result = await d.synapseStatus({
          config,
          stateRoot: d.stateRoot(),
        });
        if (json) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_status db_exists=${result.db_exists} notes=${result.counts?.notes_total ?? 0} chunks=${result.counts?.chunks_total ?? 0} tier=${result.external_judge.local_only_tier}`);
        }
        return 0;
      }
      const parseBoundedInt = (raw, min, max) => {
        if (typeof raw !== 'string' || !/^\d+$/u.test(raw)) return null;
        const num = Number(raw);
        return Number.isInteger(num) && num >= min && num <= max ? num : null;
      };
      if (subcommand === 'link') {
        const options = {};
        for (let index = 0; index < rest.length; index += 1) {
          const flag = rest[index];
          if (['--dry-run', '--apply', '--no-jev', '--refresh-jev', '--json'].includes(flag)) {
            if (Object.hasOwn(options, flag)) return 2;
            options[flag] = true;
            continue;
          }
          if (flag === '--path') {
            if (Object.hasOwn(options, flag)) return 2;
            const value = rest[++index];
            if (value === undefined || !value.trim() || value.startsWith('--')) return 2;
            options[flag] = value;
            continue;
          }
          if (flag === '--daily-cap') {
            if (Object.hasOwn(options, flag)) return 2;
            const cap = parseBoundedInt(rest[++index], 1, 500);
            if (!cap) return 2;
            options[flag] = cap;
            continue;
          }
          return 2;
        }
        if (options['--dry-run'] && options['--apply']) return 2;
        const config = await d.load();
        const result = await d.synapseLink({
          config,
          stateRoot: d.stateRoot(),
          targetPath: options['--path'] ?? null,
          apply: options['--apply'] === true,
          dailyCap: options['--daily-cap'] ?? null,
          noJev: options['--no-jev'] === true,
          refreshJev: options['--refresh-jev'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_link mode=${result.mode} scanned=${result.scanned} eligible=${result.eligible} skipped=${result.skipped} changed=${result.changed_notes} applied=${result.applied_notes} deferred=${result.deferred_by_daily_cap} added=${result.links_added} removed=${result.links_removed} kept=${result.links_kept} jev_calls=${result.jev_stats?.api_calls ?? 0} cost_usd=${Number(result.jev_stats?.cost_usd ?? 0).toFixed(4)} duration_ms=${result.duration_ms}`);
          for (const change of result.changes ?? []) {
            write(`${change.status}\t${change.path}\t+${change.added.length}\t-${change.removed.length}\t=${change.kept.length}`);
          }
        }
        return 0;
      }
      if (subcommand === 'activity') {
        const options = {};
        for (let index = 0; index < rest.length; index += 1) {
          const flag = rest[index];
          if (flag === '--json') {
            if (Object.hasOwn(options, flag)) return 2;
            options[flag] = true;
            continue;
          }
          if (flag === '--days') {
            if (Object.hasOwn(options, flag)) return 2;
            const daysVal = parseBoundedInt(rest[++index], 1, 90);
            if (!daysVal) return 2;
            options[flag] = daysVal;
            continue;
          }
          return 2;
        }
        const config = await d.load();
        const result = await d.synapseActivity({
          config,
          stateRoot: d.stateRoot(),
          days: options['--days'] ?? 7,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_activity period_days=${result.period_days} runs=${result.totals?.runs ?? 0} link_apply=${result.by_command?.link_apply ?? 0} links_added=${result.totals?.links_added ?? 0} jev_calls=${result.totals?.jev_calls ?? 0} cost_usd=${Number(result.totals?.jev_cost_usd ?? 0).toFixed(4)} notes=${result.vault_snapshot?.notes_total ?? 0} linked=${result.vault_snapshot?.notes_linked ?? 0}`);
        }
        return 0;
      }
      const parseSynapseFlags = (args, { bools = [], values = {}, allowPositional = false } = {}) => {
        const boolSet = new Set(bools);
        const options = {};
        let positional = null;
        for (let i = 0; i < args.length; i += 1) {
          const arg = args[i];
          if (boolSet.has(arg)) {
            if (Object.hasOwn(options, arg)) return null;
            options[arg] = true;
            continue;
          }
          if (Object.hasOwn(values, arg)) {
            if (Object.hasOwn(options, arg)) return null;
            const parsed = values[arg](args[++i]);
            if (parsed === null || parsed === undefined) return null;
            options[arg] = parsed;
            continue;
          }
          if (allowPositional && !arg.startsWith('--') && arg !== '-' && positional === null) {
            positional = arg;
            continue;
          }
          return null;
        }
        return { options, positional };
      };
      const parseNonFlagText = (v) => (v !== undefined && v.trim() && !v.startsWith('--') ? v.trim() : null);
      const parseAxisSlug = (v) => (
        typeof v === 'string'
        && /^[a-z][a-z0-9_-]{1,39}$/u.test(v)
        && !['all', '__proto__', 'constructor', 'prototype'].includes(v)
          ? v
          : null
      );
      const parseCsvTerms = (v, min, max) => {
        if (typeof v !== 'string' || !v.trim() || v.startsWith('--')) return null;
        const parts = v.split(',').map((item) => item.trim()).filter(Boolean);
        return parts.length >= min && parts.length <= max ? parts : null;
      };
      const parseBoundedFloat = (v, min, max) => {
        if (typeof v !== 'string' || !v.trim() || v.startsWith('--')) return null;
        const num = Number(v);
        return Number.isFinite(num) && num >= min && num <= max ? num : null;
      };
      const resolveKnownAxesMap = () => {
        try {
          return loadPaperAxes({ stateRoot: d.stateRoot() }).by_id;
        } catch {
          return PAPER_AXES;
        }
      };
      const parseAxisFlag = (v) => {
        if (v === undefined) return null;
        if (v === 'all' || Object.hasOwn(PAPER_AXES, v)) return v;
        const known = resolveKnownAxesMap();
        return Object.hasOwn(known, v) ? v : null;
      };
      const parsePaperStatusFlag = (v) => (v !== undefined && PAPER_STATUSES.includes(v) ? v : null);

      if (subcommand === 'ideas') {
        if (rest[0] === 'list') {
          const parsed = parseSynapseFlags(rest.slice(1), {
            bools: ['--json'],
            values: {
              '--status': parseNonFlagText,
              '--limit': (v) => parseBoundedInt(v, 1, 100),
            },
          });
          if (!parsed) return 2;
          const { options } = parsed;
          const config = await d.load();
          const result = await d.synapseIdeasList({
            config,
            stateRoot: d.stateRoot(),
            status: options['--status'] ?? null,
            limit: options['--limit'] ?? 20,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_ideas_list total=${result.ideas_total} shown=${result.ideas.length}`);
            for (const idea of result.ideas ?? []) {
              write(`${idea.id}\t${idea.signal}\t${idea.status}\t${idea.score}\t${idea.local_only ? 'local_only' : 'public'}\t${idea.title ?? ''}`);
            }
          }
          return 0;
        }
        const parsed = parseSynapseFlags(rest, {
          bools: ['--dry-run', '--apply', '--write-notes', '--json'],
          values: {
            '--limit': (v) => parseBoundedInt(v, 1, 100),
            '--signal': (v) => (v !== undefined && (v === 'all' || IDEA_SIGNALS.includes(v)) ? v : null),
          },
        });
        if (!parsed) return 2;
        const { options } = parsed;
        if (options['--dry-run'] && options['--apply']) return 2;
        const config = await d.load();
        const result = await d.synapseIdeasDiscover({
          config,
          stateRoot: d.stateRoot(),
          limit: options['--limit'] ?? 20,
          signal: options['--signal'] ?? 'all',
          writeNotes: options['--write-notes'] === true,
          apply: options['--apply'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_ideas mode=${result.mode} signal=${result.signal} scanned=${result.scanned_notes} candidates=${result.candidates_considered} ideas=${result.ideas_count} written=${result.written_notes_count} duration_ms=${result.duration_ms}`);
          for (const idea of result.ideas ?? []) {
            write(`${idea.signal}\t${idea.score}\t${idea.local_only ? 'local_only' : 'public'}\t${idea.title ?? ''}`);
          }
        }
        return 0;
      }
      if (subcommand === 'papers') {
        const [action, ...actionRest] = rest;
        if (action === 'watch') {
          const parsed = parseSynapseFlags(actionRest, {
            bools: ['--dry-run', '--apply', '--json'],
            values: {
              '--axis': parseAxisFlag,
              '--max-results': (v) => parseBoundedInt(v, 1, 100),
              '--daily-limit': (v) => parseBoundedInt(v, 1, 50),
            },
          });
          if (!parsed) return 2;
          const { options } = parsed;
          if (options['--dry-run'] && options['--apply']) return 2;
          const config = await d.load();
          const result = await d.synapsePapersWatch({
            config,
            stateRoot: d.stateRoot(),
            axis: options['--axis'] ?? 'all',
            maxResults: options['--max-results'] ?? null,
            dailyLimit: options['--daily-limit'] ?? null,
            apply: options['--apply'] === true,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_papers mode=${result.mode} axis=${result.axis} fetched=${result.fetched} deduplicated=${result.deduplicated} candidates=${result.candidates_count} saved=${result.saved_count} duration_ms=${result.duration_ms}`);
            for (const p of result.papers ?? []) {
              write(`${p.paper_id}\t${p.axis}\t${p.score}\t${p.code_url ?? '-'}\t${p.title}`);
            }
          }
          return 0;
        }
        if (action === 'list') {
          const parsed = parseSynapseFlags(actionRest, {
            bools: ['--json'],
            values: {
              '--status': parsePaperStatusFlag,
              '--axis': parseAxisFlag,
              '--limit': (v) => parseBoundedInt(v, 1, 100),
            },
          });
          if (!parsed) return 2;
          const { options } = parsed;
          const config = await d.load();
          const result = await d.synapsePapersList({
            config,
            stateRoot: d.stateRoot(),
            status: options['--status'] ?? null,
            axis: options['--axis'] === 'all' ? null : (options['--axis'] ?? null),
            limit: options['--limit'] ?? 20,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_papers_list total=${result.papers_total} shown=${result.papers.length}`);
            for (const p of result.papers ?? []) {
              write(`${p.paper_id}\t${p.status}\t${p.axis}\t${p.score}\t${p.title}`);
            }
          }
          return 0;
        }
        if (action === 'triage') {
          const parsed = parseSynapseFlags(actionRest, {
            bools: ['--json'],
            values: {
              '--status': parsePaperStatusFlag,
              '--note-path': parseNonFlagText,
            },
            allowPositional: true,
          });
          if (!parsed || !parsed.positional || !parsed.options['--status']) return 2;
          const { options, positional: paperId } = parsed;
          const config = await d.load();
          const result = await d.synapsePapersTriage({
            config,
            stateRoot: d.stateRoot(),
            paperId,
            status: options['--status'],
            notePath: options['--note-path'] ?? null,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_papers_triage paper_id=${result.paper_id} status=${result.status} note_path=${result.note_path ?? '-'}`);
          }
          return 0;
        }
        if (action === 'axis') {
          const [axisAction, ...axisRest] = actionRest;
          if (axisAction === 'list') {
            const parsed = parseSynapseFlags(axisRest, { bools: ['--json'] });
            if (!parsed) return 2;
            const config = await d.load();
            const result = await d.synapsePapersAxisList({
              config,
              stateRoot: d.stateRoot(),
            });
            if (parsed.options['--json']) {
              write(JSON.stringify(result, null, 2));
            } else {
              write(`synapse_papers_axes total=${result.counts?.total ?? 0} active=${result.counts?.active ?? 0} paused=${result.counts?.paused ?? 0} excluded=${result.counts?.excluded ?? 0} source=${result.source}`);
              for (const ax of result.axes ?? []) {
                write(`${ax.id}\t${ax.status}\t${ax.handoff_policy}\tquota=${ax.daily_quota}\twatched_14d=${ax.watched_14d ?? 0}\thandoff_14d=${ax.handoff_14d ?? 0}\t${ax.label}`);
              }
            }
            return 0;
          }
          if (axisAction === 'add') {
            const parsed = parseSynapseFlags(axisRest, {
              bools: ['--dry-run', '--apply', '--json'],
              values: {
                '--label': parseNonFlagText,
                '--queries': (v) => parseCsvTerms(v, 1, 10),
                '--query-terms': (v) => parseCsvTerms(v, 1, 10),
                '--keywords': (v) => parseCsvTerms(v, 1, 30),
                '--exclude': (v) => parseCsvTerms(v, 1, 30),
                '--exclude-keywords': (v) => parseCsvTerms(v, 1, 30),
                '--policy': (v) => (v !== undefined && HANDOFF_POLICIES.includes(v) ? v : null),
                '--handoff-policy': (v) => (v !== undefined && HANDOFF_POLICIES.includes(v) ? v : null),
                '--threshold': (v) => parseBoundedFloat(v, 0, 50),
                '--handoff-threshold': (v) => parseBoundedFloat(v, 0, 50),
                '--quota': (v) => parseBoundedInt(v, 1, 20),
                '--daily-quota': (v) => parseBoundedInt(v, 1, 20),
                '--status': (v) => (v !== undefined && AXIS_STATUSES.includes(v) ? v : null),
              },
              allowPositional: true,
            });
            if (!parsed) return 2;
            const { options, positional } = parsed;
            const slug = parseAxisSlug(positional);
            if (!slug) return 2;
            if (options['--dry-run'] && options['--apply']) return 2;
            if (options['--queries'] && options['--query-terms']) return 2;
            if (options['--exclude'] && options['--exclude-keywords']) return 2;
            if (options['--policy'] && options['--handoff-policy']) return 2;
            if (options['--threshold'] !== undefined && options['--handoff-threshold'] !== undefined) return 2;
            if (options['--quota'] !== undefined && options['--daily-quota'] !== undefined) return 2;

            const queryTerms = options['--queries'] ?? options['--query-terms'] ?? null;
            const keywords = options['--keywords'] ?? null;
            if (!options['--label'] || !queryTerms || !keywords) return 2;

            const config = await d.load();
            const result = await d.synapsePapersAxisAdd({
              config,
              stateRoot: d.stateRoot(),
              id: slug,
              label: options['--label'],
              status: options['--status'] ?? 'active',
              handoff_policy: options['--policy'] ?? options['--handoff-policy'] ?? 'threshold',
              handoff_threshold: options['--threshold'] ?? options['--handoff-threshold'] ?? 8.0,
              daily_quota: options['--quota'] ?? options['--daily-quota'] ?? 1,
              queryTerms,
              keywords,
              excludeKeywords: options['--exclude'] ?? options['--exclude-keywords'] ?? [],
              apply: options['--apply'] === true,
            });
            if (options['--json']) {
              write(JSON.stringify(result, null, 2));
            } else {
              write(`synapse_papers_axis_add mode=${result.mode} id=${result.axis.id} status=${result.axis.status} policy=${result.axis.handoff_policy} quota=${result.axis.daily_quota}`);
            }
            return 0;
          }
          if (axisAction === 'pause' || axisAction === 'resume' || axisAction === 'exclude') {
            const parsed = parseSynapseFlags(axisRest, {
              bools: ['--dry-run', '--apply', '--json'],
              allowPositional: true,
            });
            if (!parsed) return 2;
            const { options, positional } = parsed;
            const slug = parseAxisSlug(positional);
            if (!slug || (options['--dry-run'] && options['--apply'])) return 2;
            const statusMap = { pause: 'paused', resume: 'active', exclude: 'excluded' };
            const config = await d.load();
            const result = await d.synapsePapersAxisStatus({
              config,
              stateRoot: d.stateRoot(),
              id: slug,
              status: statusMap[axisAction],
              apply: options['--apply'] === true,
            });
            if (options['--json']) {
              write(JSON.stringify(result, null, 2));
            } else {
              write(`synapse_papers_axis_status mode=${result.mode} id=${result.axis.id} previous=${result.previous_status} status=${result.axis.status}`);
            }
            return 0;
          }
          if (axisAction === 'mute') {
            const parsed = parseSynapseFlags(axisRest, {
              bools: ['--dry-run', '--apply', '--replace', '--json'],
              values: {
                '--exclude': (v) => parseCsvTerms(v, 1, 30),
                '--exclude-keywords': (v) => parseCsvTerms(v, 1, 30),
              },
              allowPositional: true,
            });
            if (!parsed) return 2;
            const { options, positional } = parsed;
            const slug = parseAxisSlug(positional);
            if (!slug || (options['--dry-run'] && options['--apply'])) return 2;
            if (options['--exclude'] && options['--exclude-keywords']) return 2;
            const excludeKeywords = options['--exclude'] ?? options['--exclude-keywords'] ?? null;
            if (!excludeKeywords) return 2;
            const config = await d.load();
            const result = await d.synapsePapersAxisMute({
              config,
              stateRoot: d.stateRoot(),
              id: slug,
              excludeKeywords,
              replace: options['--replace'] === true,
              apply: options['--apply'] === true,
            });
            if (options['--json']) {
              write(JSON.stringify(result, null, 2));
            } else {
              write(`synapse_papers_axis_mute mode=${result.mode} id=${result.axis.id} excluded_count=${result.axis.excludeKeywords.length}`);
            }
            return 0;
          }
          return 2;
        }
        if (action === 'export-lab') {
          const parsed = parseSynapseFlags(actionRest, {
            bools: ['--include-exported', '--dry-run', '--apply', '--json'],
            values: {
              '--limit': (v) => parseBoundedInt(v, 1, 200),
              '--axis': parseAxisFlag,
            },
          });
          if (!parsed) return 2;
          const { options } = parsed;
          if (options['--dry-run'] && options['--apply']) return 2;
          const config = await d.load();
          const result = await d.synapsePapersExportLab({
            config,
            stateRoot: d.stateRoot(),
            limit: options['--limit'] ?? 20,
            axis: options['--axis'] ?? 'all',
            includeAlreadyExported: options['--include-exported'] === true,
            apply: options['--apply'] === true,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_papers_export_lab mode=${result.mode} exported=${result.exported_count}`);
            for (const item of result.items ?? []) {
              write(`${item.paper_id}\t${item.axis}\t${item.handoff_reason}\t${item.synapse_score}\t${item.title}`);
            }
          }
          return 0;
        }
        return 2;
      }
      if (subcommand === 'fusion') {
        if (rest[0] === 'audit') {
          const parsed = parseSynapseFlags(rest.slice(1), {
            bools: ['--dry-run', '--apply', '--json'],
          });
          if (!parsed) return 2;
          const { options } = parsed;
          if (options['--dry-run'] && options['--apply']) return 2;
          const config = await d.load();
          const result = await d.synapseFusionAudit({
            config,
            stateRoot: d.stateRoot(),
            apply: options['--apply'] === true,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            const s = result.summary;
            write(`synapse_fusion_audit mode=${result.mode} total=${s.total} fresh=${s.fresh} aging=${s.aging} stale=${s.stale} needs_review=${s.needs_review} evergreen=${s.evergreen} archived=${s.archived} archive_proposed=${s.archive_proposed} path_healed=${s.path_healed} source_drift=${s.source_drift} expansion_ready=${s.expansion_ready} superseded_member=${s.superseded_member}`);
          }
          return 0;
        }
        if (rest[0] === 'refresh' || rest[0] === 'verify' || rest[0] === 'archive') {
          const action = rest[0];
          const idRaw = rest[1];
          const fusionId = parseBoundedInt(idRaw, 1, 1_000_000_000);
          if (fusionId === null) return 2;
          const bools = action === 'verify'
            ? ['--evergreen', '--dry-run', '--apply', '--json']
            : ['--dry-run', '--apply', '--json'];
          const parsed = parseSynapseFlags(rest.slice(2), { bools });
          if (!parsed) return 2;
          const { options } = parsed;
          if (options['--dry-run'] && options['--apply']) return 2;
          const config = await d.load();
          const result = action === 'refresh'
            ? await d.synapseFusionRefresh({
              config,
              stateRoot: d.stateRoot(),
              fusionId,
              apply: options['--apply'] === true,
            })
            : action === 'verify'
              ? await d.synapseFusionVerify({
                config,
                stateRoot: d.stateRoot(),
                fusionId,
                evergreen: options['--evergreen'] === true,
                apply: options['--apply'] === true,
              })
              : await d.synapseFusionArchive({
                config,
                stateRoot: d.stateRoot(),
                fusionId,
                apply: options['--apply'] === true,
              });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_fusion_${action} mode=${result.mode} id=${result.fusion_id} status=${result.status}${result.freshness !== undefined ? ` freshness=${result.freshness}` : ''}${result.file_deleted === false ? ' file_deleted=false' : ''}`);
          }
          return 0;
        }
        if (rest[0] === 'list') {
          const parsed = parseSynapseFlags(rest.slice(1), {
            bools: ['--json'],
            values: {
              '--status': (v) => (v !== undefined && (v === 'all' || FUSION_STATUSES.includes(v)) ? v : null),
              '--limit': (v) => parseBoundedInt(v, 1, 100),
            },
          });
          if (!parsed) return 2;
          const { options } = parsed;
          const config = await d.load();
          const result = await d.synapseFusionList({
            config,
            stateRoot: d.stateRoot(),
            status: options['--status'] ?? 'all',
            limit: options['--limit'] ?? 20,
          });
          if (options['--json']) {
            write(JSON.stringify(result, null, 2));
          } else {
            write(`synapse_fusion_list total=${result.fusions_total} shown=${result.fusions.length}`);
            for (const f of result.fusions ?? []) {
              write(`${f.id}\t${f.status}\t${f.member_count}n\t${f.score}\t${f.freshness_score}\t${f.note_path ?? '-'}`);
            }
          }
          return 0;
        }
        const parsed = parseSynapseFlags(rest, {
          bools: ['--dry-run', '--apply', '--write-notes', '--no-agy', '--allow-local-llm', '--json'],
          values: {
            '--limit': (v) => parseBoundedInt(v, 1, 50),
            '--daily-cap': (v) => parseBoundedInt(v, 1, 20),
          },
        });
        if (!parsed) return 2;
        const { options } = parsed;
        if (options['--dry-run'] && options['--apply']) return 2;
        const config = await d.load();
        const result = await d.synapseFusionRun({
          config,
          stateRoot: d.stateRoot(),
          limit: options['--limit'] ?? 10,
          dailyCap: options['--daily-cap'] ?? null,
          apply: options['--apply'] === true,
          writeNotes: options['--write-notes'] === true,
          noAgy: options['--no-agy'] === true,
          allowLocalLlm: options['--allow-local-llm'] === true,
        });
        if (options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(`synapse_fusion mode=${result.mode} eligible=${result.eligible_notes} rejected_dups=${result.rejected_near_dup_pairs} fusions=${result.fusions_count} synthesized=${result.synthesized_count} pending=${result.pending_count} written=${result.written_notes_count} backlinks=${result.backlinks_updated_count}`);
          for (const f of result.fusions ?? []) {
            write(`${f.fusion_id ?? '-'}\t${f.status}\t${f.member_count}n\t${f.score}\t${f.local_only ? 'local_only' : 'public'}\t${f.note_path ?? f.title ?? ''}`);
          }
        }
        return 0;
      }
      if (subcommand === 'guide') {
        const parsed = parseSynapseFlags(rest, { bools: ['--json'] });
        if (!parsed) return 2;
        const config = await d.load();
        const result = await d.synapseGuide({
          config,
          stateRoot: d.stateRoot(),
        });
        if (parsed.options['--json']) {
          write(JSON.stringify(result, null, 2));
        } else {
          write(result.markdown);
        }
        return 0;
      }
      if (subcommand === 'serve-mcp') {
        if (rest.length > 0) return 2;
        const config = await d.load();
        await d.synapseServeMcp({ config, stateRoot: d.stateRoot() });
        return 0;
      }
      return 2;
    }
    writeError(HELP);
    return 2;
  } catch (error) {
    writeError(error?.code ?? error?.message ?? 'failed');
    if (error?.code === 'lock_busy') {
      const recovery = error.owner_token
        ? `lock release --owner-token ${error.owner_token}`
        : 'lock release --owner-none';
      writeError(JSON.stringify({
        lock: error.lock,
        owner: error.owner,
        owner_token: error.owner_token,
        waited_ms: error.waited_ms,
        hint: `verify the recorded owner process is stopped, then run: obsidian-automation ${recovery} --confirm-process-stopped`,
      }));
    } else if (error?.code === 'lock_guard_busy') {
      writeError(JSON.stringify({
        guard: error.guard,
        lock: error.lock,
        waited_ms: error.waited_ms,
        hint: 'Stop every participating writer before manually removing the guard directory.',
      }));
    } else if (error?.run_id) {
      writeError(JSON.stringify({
        error: error.code ?? error.message ?? 'failed',
        run_id: error.run_id,
        ...(error.archive_dir ? { archive_dir: error.archive_dir } : {}),
        ...(error.detail ? { detail: error.detail } : {}),
        hint: `recover archived inputs with: obsidian-automation worker gc-inputs --restore ${error.run_id}`,
      }));
    } else if (error?.detail) {
      writeError(`detail: ${error.detail}`);
    }
    return 1;
  }
}
