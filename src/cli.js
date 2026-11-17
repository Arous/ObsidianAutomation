import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  configWithSecrets,
  loadConfig,
  promptOpenAIKey,
  saveConfig,
  stateRoot as configStateRoot,
} from './config.js';
import { formatDoctor, runDoctor, verifyVaultBinding } from './doctor.js';
import { pruneRetention, writeLog } from './log.js';
import { processNote } from './processor.js';
import {
  installService,
  serviceStatus,
  uninstallService,
} from './service.js';
import {
  listTransactions,
  moveWithObsidian,
  restoreTransaction,
} from './vault.js';
import { createWorker, scanPaths } from './worker.js';
import { resolveSafeVaultPath } from './paths.js';
import {
  addExternalPreviews,
  applyConsolidation,
  applyVaultMigration,
  loadExtraDrops,
  planConsolidation,
  planVaultMigration,
  writeMigrationReport,
} from './migration.js';
import { loadTaxonomy } from './taxonomy.js';
import { applyLinkedNotes, planLinkedNotes } from './linked-notes.js';
import { parseFieldFilter, parseFields, parseLimit, searchNotes } from './note-search.js';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

const HELP = `Obsidian AI 자동 분류 v1

사용법:
  obsidian-automation setup
  obsidian-automation doctor
  obsidian-automation run-once --dry-run [vault-relative-note.md]
  obsidian-automation service install|uninstall|status
  obsidian-automation restore list|<transaction-id>
  obsidian-automation taxonomy audit [--domain <name>]
  obsidian-automation taxonomy normalize --dry-run [--domain <name>]
  obsidian-automation taxonomy apply [--domain <name>]
  obsidian-automation taxonomy consolidate [--dry-run] [--extra-drops <file>]
  obsidian-automation metadata repair --dry-run [--domain <name>] [--external-preview]
  obsidian-automation linked-notes plan --source-uri <uri> [--vault-root <path>] [--refresh-remote]
  obsidian-automation linked-notes apply --plan <file> --packet <file> [--dry-run]
  obsidian-automation note search [--field key=value]... [--topic <topic>]... [--tag <tag>]... [--text <query>] [--scope inbox|notes|review|all] [--fields a,b] [--limit <n>] [--json]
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

async function defaultListInbox(config) {
  return (await scanPaths(config)).filter((relativePath) => (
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
  ask,
  write = console.log,
  deps = {},
} = {}) {
  const interactive = ask ? null : interactiveAsk();
  const question = ask ?? interactive.ask;
  const d = {
    load: () => loadConfig({ home }),
    discover: () => discoverVaults({ home }),
    promptKey: () => promptOpenAIKey(),
    save: (value) => saveConfig(value, { home }),
    withSecrets: configWithSecrets,
    doctor: runDoctor,
    prepareDirectories: defaultPrepareDirectories,
    listInbox: defaultListInbox,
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
    config.providers.primary = await question({
      id: 'primary_provider', question: '기본 provider (openai/local)', defaultValue: config.providers.primary,
    });
    if (!['openai', 'local'].includes(config.providers.primary)) throw new Error('provider must be openai or local');
    config.providers.openai.model = await question({
      id: 'openai_model', question: 'OpenAI 모델', defaultValue: config.providers.openai.model,
    });
    config.providers.local.base_url = await question({
      id: 'local_url', question: '로컬 OpenAI 호환 URL', defaultValue: config.providers.local.base_url,
    });
    config.providers.local.model = await question({
      id: 'local_model', question: '로컬 모델', defaultValue: config.providers.local.model,
    });
    config.providers.fallback = config.providers.primary === 'openai' ? 'local' : null;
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

    await d.prepareDirectories(config);
    const inbox = await d.listInbox(config);
    if (!inbox.length) {
      write(`${config.paths.inbox}에 dry-run할 Markdown 노트가 없습니다.`);
      return 1;
    }
    const selected = await question({
      id: 'dry_run_note', question: 'Dry-run 노트', defaultValue: inbox[0],
    });
    if (!inbox.includes(selected)) throw new Error('선택한 노트가 수집함에 없습니다.');
    const preview = await d.process({
      config: runtimeConfig,
      stateRoot: configStateRoot({ home }),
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

async function runtimeConfig(home) {
  const config = await loadConfig({ home });
  try {
    return await configWithSecrets(config);
  } catch {
    if (config.providers.openai) config.providers.openai.api_key = '';
    return config;
  }
}

async function workerCommand(config, stateRoot, deps) {
  if (!config.activation_approved_at) {
    const error = new Error('activation_not_approved');
    error.code = 'activation_not_approved';
    throw error;
  }
  await deps.prune(stateRoot, {
    backupRetentionDays: config.backup_retention_days,
    logRetentionDays: config.log_retention_days,
  });
  const maintenance = setInterval(() => void deps.prune(stateRoot, {
    backupRetentionDays: config.backup_retention_days,
    logRetentionDays: config.log_retention_days,
  }).catch(() => {}), 6 * 60 * 60 * 1_000);
  maintenance.unref?.();

  const worker = deps.createWorker({
    config,
    process: async (relativePath) => {
      const started = Date.now();
      const result = await deps.process({ config, stateRoot, relativePath });
      await deps.log(stateRoot, 'processed', {
        path: result.path ?? relativePath,
        status: result.status,
        error: result.error,
        duration_ms: Date.now() - started,
      }).catch(() => {});
      return result;
    },
    onError: (error, relativePath) => void deps.log(stateRoot, 'worker_error', {
      path: relativePath,
      status: 'error',
      error: error?.code ?? 'worker_error',
    }).catch(() => {}),
  });
  await worker.start();
  await new Promise((resolve) => {
    const stop = () => {
      worker.close();
      clearInterval(maintenance);
      resolve();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}

export async function runCli(argv, {
  home = homedir(),
  write = console.log,
  writeError = console.error,
  deps = {},
} = {}) {
  const d = {
    load: () => loadConfig({ home }),
    loadRuntime: () => runtimeConfig(home),
    stateRoot: () => configStateRoot({ home }),
    doctor: runDoctor,
    process: processNote,
    scan: scanPaths,
    install: (config) => installService({ config, home }),
    uninstall: () => uninstallService({ home }),
    status: serviceStatus,
    listTransactions,
    restore: restoreTransaction,
    createWorker,
    prune: pruneRetention,
    log: writeLog,
    loadTaxonomy,
    planMigration: planVaultMigration,
    applyMigration: applyVaultMigration,
    planConsolidation,
    applyConsolidation,
    loadExtraDrops,
    writeMigrationReport,
    addExternalPreviews,
    planLinkedNotes,
    applyLinkedNotes,
    searchNotes,
    reportsRoot: () => path.join(PROJECT_ROOT, 'reports', 'tag-migration'),
    ...deps,
  };
  const [command = 'help', subcommand, ...rest] = argv;

  try {
    if (command === 'help' || command === '--help' || command === '-h') {
      write(HELP);
      return 0;
    }
    if (command === 'setup') return runSetup({ home, write, deps });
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
      const paths = selected ? [selected] : await d.scan(config);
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
    if (command === 'taxonomy' || command === 'metadata') {
      const action = subcommand;
      const args = rest;
      const taxonomyCommand = command === 'taxonomy' && ['audit', 'normalize', 'apply', 'consolidate'].includes(action);
      const metadataCommand = command === 'metadata' && action === 'repair';
      if (!taxonomyCommand && !metadataCommand) return 2;
      if ((action === 'normalize' || action === 'repair') && !args.includes('--dry-run')) {
        writeError(`${command} ${action}는 --dry-run과 함께 사용해야 합니다.`);
        return 2;
      }
      const domainIndex = args.indexOf('--domain');
      if (domainIndex !== -1 && !args[domainIndex + 1]) return 2;
      const domain = domainIndex === -1 ? undefined : args[domainIndex + 1];
      if (action === 'consolidate') {
        const dropsIndex = args.indexOf('--extra-drops');
        const extraDropsPath = dropsIndex !== -1 ? args[dropsIndex + 1] : undefined;
        if (extraDropsPath === '' || (dropsIndex !== -1 && !extraDropsPath)) return 2;
        if (!args.includes('--dry-run') && !extraDropsPath) {
          writeError('consolidate 적용에는 검토를 마친 --extra-drops 파일이 필요합니다.');
          return 2;
        }
        const config = await d.load();
        const taxonomy = await d.loadTaxonomy();
        const extraDrops = extraDropsPath ? await d.loadExtraDrops(extraDropsPath) : null;
        if (args.includes('--dry-run')) {
          const report = await d.planConsolidation({ config, taxonomy, extraDrops });
          const files = await d.writeMigrationReport(report, { reportsRoot: d.reportsRoot() });
          write(JSON.stringify({ summary: report.summary, report: files }, null, 2));
          return 0;
        }
        const result = await d.applyConsolidation({ config, taxonomy, stateRoot: d.stateRoot(), extraDrops });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      const externalPreview = metadataCommand && args.includes('--external-preview');
      if (args.includes('--external-preview') && !externalPreview) return 2;
      const config = externalPreview ? await d.loadRuntime() : await d.load();
      const taxonomy = await d.loadTaxonomy();
      if (action === 'apply') {
        const result = await d.applyMigration({ config, taxonomy, stateRoot: d.stateRoot(), domain });
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      const report = await d.planMigration({
        config,
        taxonomy,
        kind: command === 'taxonomy' ? 'taxonomy' : 'metadata',
        domain,
      });
      if (externalPreview) await d.addExternalPreviews(report, {
        config,
        taxonomy,
        stateRoot: d.stateRoot(),
      });
      const files = await d.writeMigrationReport(report, { reportsRoot: d.reportsRoot() });
      write(JSON.stringify({ summary: report.summary, report: files }, null, 2));
      return externalPreview && report.summary.external_preview_failures > 0 ? 1 : 0;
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
    if (command === 'worker') {
      const config = await d.loadRuntime();
      await workerCommand(config, d.stateRoot(), d);
      return 0;
    }
    if (command === 'note' && subcommand === 'search') {
      const singles = new Set(['--text', '--scope', '--limit', '--fields']);
      const repeats = new Set(['--field', '--topic', '--tag']);
      const options = { fields: [], topics: [], tags: [] };
      let json = false;
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === '--json') {
          if (json) return 2;
          json = true;
          continue;
        }
        const value = rest[++index];
        if (!value || value.startsWith('--')) return 2;
        if (repeats.has(flag)) {
          if (flag === '--field') options.fields.push(parseFieldFilter(value));
          else if (flag === '--topic') options.topics.push(value);
          else options.tags.push(value);
          continue;
        }
        if (!singles.has(flag) || Object.hasOwn(options, flag)) return 2;
        options[flag] = value;
      }
      const scope = options['--scope'] ?? 'all';
      if (!['all', 'inbox', 'notes', 'review'].includes(scope)) return 2;
      const limit = parseLimit(options['--limit']);
      const config = await d.load();
      const roots = scope === 'all'
        ? [config.paths.inbox, config.paths.notes, config.paths.review]
        : [config.paths[scope]];
      const result = await d.searchNotes({
        vaultRoot: config.vault_path,
        roots,
        fields: options.fields,
        topics: options.topics,
        tags: options.tags,
        text: options['--text'] ?? null,
        limit,
        projection: parseFields(options['--fields']),
      });
      if (json) {
        write(JSON.stringify(result, null, 2));
        return 0;
      }
      write(`# ${result.matched}/${result.scanned}${result.truncated ? ` (limit ${limit})` : ''}`);
      for (const note of result.notes) {
        write([note.path, note.primary_topic ?? '', note.note_type ?? '', note.verdict ?? ''].join('\t'));
      }
      for (const error of result.errors) write(`! ${error.path}\t${error.code}`);
      return 0;
    }
    writeError(HELP);
    return 2;
  } catch (error) {
    writeError(error?.code ?? error?.message ?? 'failed');
    return 1;
  }
}
