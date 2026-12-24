import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as service from '../src/service.js';
import { checkWorkerActivation } from '../src/note-update.js';

const repositoryRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const evidenceSourceStub = 'int main(void) { return 0; }\n';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function config() {
  return { activation_approved_at: '2026-08-21T00:00:00.000Z' };
}

test('worker labels use the default root or the canonical vault identity', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-label-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  const otherVault = path.join(home, 'other');
  await mkdir(vault);
  await mkdir(otherVault);
  await symlink(vault, path.join(home, 'alias'));
  const options = { home, config: { vault_name: 'Game Dev!', vault_path: vault } };
  assert.equal(await service.workerServiceLabel(options), service.SERVICE_LABEL);
  const stateRoot = path.join(home, 'alternate');
  const label = await service.workerServiceLabel({ ...options, stateRoot });
  const canonical = await import('node:fs/promises').then((fs) => fs.realpath(vault));
  assert.equal(label, `${service.SERVICE_LABEL}.game-dev-${createHash('sha256').update(canonical).digest('hex').slice(0, 8)}`);
  assert.equal(await service.workerServiceLabel({ ...options, stateRoot, config: { ...options.config, vault_path: path.join(home, 'alias') } }), label);
  assert.notEqual(await service.workerServiceLabel({ ...options, stateRoot, config: { ...options.config, vault_path: otherVault } }), label);
  assert.match(await service.workerServiceLabel({ ...options, stateRoot, config: { ...options.config, vault_name: '한글' } }), /\.vault-[a-f0-9]{8}$/u);
});

test('override service install writes a scoped plist and refuses duplicate vault workers', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-override-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  await mkdir(vault);
  const stateRoot = path.join(home, 'alternate state');
  const cfg = { ...config(), vault_name: 'Game Dev', vault_path: vault };
  await mkdir(stateRoot);
  await writeFile(path.join(stateRoot, 'config.json'), JSON.stringify(cfg));
  const label = await service.workerServiceLabel({ home, stateRoot, config: cfg });
  const expected = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const calls = [];
  const run = async (command, args) => {
    calls.push(args);
    return { stdout: args.at(-1) === `gui/${process.getuid()}` ? 'services = {\n}\n' : `${expected}\n/cli`, stderr: '' };
  };
  const plistPath = await service.installService({ config: cfg, home, stateRoot, cliPath: '/cli', projectRoot: '/project', doctor: async () => ({ ok: true }), sleep: async () => {}, run });
  assert.equal(plistPath, expected);
  const plist = await readFile(plistPath, 'utf8');
  assert.match(plist, new RegExp(`<string>${label}</string>`, 'u'));
  assert.match(plist, /<string>--config-root<\/string>\s*<string>[^<]*alternate state<\/string>/u);
  assert.ok(calls.some((args) => args.includes(`gui/${process.getuid()}/${label}`)));
  await assert.rejects(service.installService({ config: cfg, home, stateRoot: path.join(home, 'other-state'), cliPath: '/cli', doctor: async () => ({ ok: true }), run }), { code: 'duplicate_vault_worker' });
  await assert.rejects(service.uninstallService({ config: cfg, home, stateRoot: path.join(home, 'other-state'), run }), { code: 'duplicate_vault_worker' });
  await assert.rejects(service.serviceStatus({ config: cfg, home, stateRoot: path.join(home, 'other-state'), run }), { code: 'duplicate_vault_worker' });
  await assert.rejects(service.installService({ config: { ...cfg, vault_name: 'Other' }, home, stateRoot: path.join(home, 'other-state'), cliPath: '/cli', doctor: async () => ({ ok: true }), run }), { code: 'duplicate_vault_worker' });
  assert.equal((await service.serviceStatus({ config: cfg, home, stateRoot, run })).label, label);
  await service.uninstallService({ config: cfg, home, stateRoot, run });
  await assert.rejects(access(plistPath), { code: 'ENOENT' });
});

test('installs reject duplicate vaults in either direction and serialize competing installs', async (t) => {
  for (const order of ['default-first', 'override-first', 'concurrent']) {
    await t.test(order, async (t) => {
      const home = await mkdtemp(path.join(tmpdir(), 'service-duplicate-'));
      t.after(() => rm(home, { recursive: true, force: true }));
      const vault = path.join(home, 'vault');
      const root = path.join(home, 'alternate');
      await mkdir(vault);
      await mkdir(root);
      const cfg = { ...config(), vault_name: 'Vault', vault_path: vault };
      await writeFile(path.join(root, 'config.json'), JSON.stringify(cfg));
      const defaultRoot = path.join(home, 'Library/Application Support/ObsidianAutomation');
      await mkdir(defaultRoot, { recursive: true });
      await writeFile(path.join(defaultRoot, 'config.json'), JSON.stringify(cfg));
      const opts = { config: cfg, home, cliPath: '/cli', projectRoot: '/project', doctor: async () => ({ ok: true }), sleep: async () => {} };
      const run = async (_command, args) => ({ stdout: args.at(-1) === `gui/${process.getuid()}` ? 'services = {\n}\n' : `${args.at(-1)}\n/cli`, stderr: '' });
      const install = (stateRoot) => service.installService({ ...opts, stateRoot, run: async (command, args) => {
        if (args[0] === 'print') {
          const label = args.at(-1).split('/').at(-1);
          return { stdout: `${service.launchAgentPath({ home, serviceLabel: label })}\n/cli` };
        }
        return run(command, args);
      } });
      if (order === 'override-first') {
        await install(root);
        await assert.rejects(checkWorkerActivation({ vaultRoot: vault, config: cfg, home, run, service: async () => ({ loaded: false }) }), { code: 'duplicate_vault_worker' });
        await assert.rejects(install(undefined), { code: 'duplicate_vault_worker' });
        return;
      }
      if (order === 'concurrent') {
        const results = await Promise.allSettled([install(undefined), install(root)]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'duplicate_vault_worker');
      } else {
        await install(order === 'default-first' ? undefined : root);
        await assert.rejects(install(order === 'default-first' ? root : undefined), { code: 'duplicate_vault_worker' });
      }
    });
  }
});

test('renamed vault and root aliases resolve the installed label for activation, status and uninstall', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-binding-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  const root = path.join(home, 'state');
  const alias = path.join(home, 'state-alias');
  await mkdir(vault);
  await mkdir(root);
  await symlink(root, alias);
  const cfg = { ...config(), vault_name: 'Old', vault_path: vault };
  await writeFile(path.join(root, 'config.json'), JSON.stringify(cfg));
  const label = await service.workerServiceLabel({ home, stateRoot: root, config: cfg });
  const plistPath = service.launchAgentPath({ home, serviceLabel: label });
  const run = async (_command, args) => ({ stdout: args.at(-1) === `gui/${process.getuid()}` ? 'services = {\n}\n' : `${plistPath}\n/cli`, stderr: '' });
  await service.installService({ config: cfg, home, stateRoot: alias, cliPath: '/cli', projectRoot: '/project', doctor: async () => ({ ok: true }), sleep: async () => {}, run });
  const canonicalRoot = await import('node:fs/promises').then((fs) => fs.realpath(root));
  assert.ok((await readFile(plistPath, 'utf8')).includes(`<string>${canonicalRoot}</string>`));
  const renamed = { ...cfg, vault_name: 'New' };
  assert.equal((await service.serviceStatus({ home, stateRoot: alias, config: renamed, run })).label, label);
  await assert.rejects(checkWorkerActivation({
    vaultRoot: vault, config: renamed, stateRoot: alias, home, run,
    service: async ({ serviceLabel }) => ({ loaded: serviceLabel === label, pid: 123 }),
    participant: async () => null,
  }), { code: 'unprotected_writer' });
  await service.uninstallService({ home, stateRoot: alias, config: renamed, run });
  await assert.rejects(access(plistPath), { code: 'ENOENT' });
});

test('malformed managed override plists block activation, status and uninstall', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-invalid-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  const root = path.join(home, 'state');
  await mkdir(vault);
  const cfg = { vault_path: vault, vault_name: 'renamed' };
  const dir = path.join(home, 'Library', 'LaunchAgents');
  await mkdir(dir, { recursive: true });
  const label = await service.workerServiceLabel({ home, stateRoot: root, config: cfg });
  const file = service.launchAgentPath({ home, serviceLabel: label });
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(await import('node:fs/promises').then((fs) => fs.realpath(vault))).digest('hex');
  const valid = service.launchAgentPlist({ nodePath: '/node', cliPath: '/cli', projectRoot: '/', serviceLabel: label, stateRoot: root, vaultHash: hash });
  const cases = [
    valid.replace(`<!-- vault-sha256:${hash} -->`, ''),
    valid.replace(`<string>--config-root</string>\n    <string>${root}</string>`, ''),
    valid.replace(`<string>${root}</string>`, '<string>relative</string>'),
    valid.replace(hash, 'f'.repeat(64)),
    valid.replace(`<string>${label}</string>`, '<string>wrong-label</string>'),
  ];
  for (const content of cases) {
    await writeFile(file, content);
    const run = async () => ({ stdout: '' });
    await assert.rejects(service.serviceStatus({ home, stateRoot: root, config: cfg, run }), { code: 'worker_identity_unknown' });
    await assert.rejects(service.uninstallService({ home, stateRoot: root, config: cfg, run }), { code: 'worker_identity_unknown' });
    await assert.rejects(checkWorkerActivation({ vaultRoot: vault, home, stateRoot: root, config: cfg, run, service: async () => ({ loaded: false }) }), { code: 'worker_identity_unknown' });
  }
});

test('orphaned loaded managed labels recover their vault identity or fail closed with recovery details', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-orphan-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  const other = path.join(home, 'other');
  const root = path.join(home, 'state');
  await mkdir(vault);
  await mkdir(other);
  await mkdir(root);
  await writeFile(path.join(root, 'config.json'), JSON.stringify({ vault_path: vault }));
  const cfg = { vault_path: vault, vault_name: 'old' };
  const label = await service.workerServiceLabel({ home, stateRoot: root, config: cfg });
  const run = async (_command, args) => ({ stdout: args.at(-1).endsWith(`/${label}`) ? `arguments = {\n\t--config-root\n\t${root}\n}` : `services = {\n  0  0 \t${label}\n  70803 (jt) \tcom.apple.syncdefaultsd\n  0 - \tcom.apple.unmountassistant.useragent\n  0 (pe) \tcom.apple.contacts.donation-agent\n}\n` });
  await assert.rejects(service.serviceStatus({ home, stateRoot: root, config: cfg, run }), { code: 'worker_identity_unknown' });
  await assert.rejects(service.uninstallService({ home, stateRoot: root, config: cfg, run }), { code: 'worker_identity_unknown' });
  await assert.rejects(checkWorkerActivation({ vaultRoot: vault, home, stateRoot: root, config: cfg, run, service: async () => ({ loaded: false }) }), { code: 'worker_identity_unknown' });
  const unrelated = await service.serviceStatus({ home, stateRoot: path.join(home, 'other-state'), config: { ...cfg, vault_path: other }, run });
  assert.equal(unrelated.running, true);
  const broken = async (_command, args) => ({ stdout: args.at(-1).endsWith(`/${label}`) ? 'arguments = {}' : `services = {\n  0 0 \t${label}\n}\n` });
  await assert.rejects(service.serviceStatus({ home, stateRoot: root, config: cfg, run: broken }), (error) =>
    error.code === 'worker_identity_unknown' && error.message.includes(label) && /config-root/u.test(error.message)
      && error.message.includes(service.launchAgentPath({ home, serviceLabel: label })) && /launchctl bootout/u.test(error.message));
});

test('launchctl services table must be complete and parseable', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-table-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  await mkdir(vault);
  const config = { vault_path: vault };
  await service.assertNoOrphanWorkers({ home, config, run: async () => ({ stdout: 'services = {\n}\n' }) });
  const capturedRows = '\t\t    3856    -15 \tcom.hyunhankim.obsidian-add\n\t\t   15919    -15 \tcom.yeobaek.asset-studio-backend\n';
  await service.assertNoOrphanWorkers({ home, config, run: async () => ({ stdout: `services = {\n${capturedRows}}\n` }) });
  const label = 'com.obsidianautomation.worker.example-12345678';
  await assert.rejects(service.assertNoOrphanWorkers({
    home, config,
    run: async (_command, args) => ({ stdout: args.at(-1).endsWith(`/${label}`) ? 'arguments = {}' : `services = {\n${capturedRows}  42 -15\t${label}\n}\n` }),
  }), (error) => error.code === 'worker_identity_unknown' && error.message.includes(label) && error.message.includes('config-root'));
  for (const stdout of ['', 'services = {\n  0 0\tcom.example.job\n', 'services = {\n malformed row\n}\n', 'services = {\n  42 -15x\tcom.example.job\n}\n', 'unknown format']) {
    await assert.rejects(service.assertNoOrphanWorkers({ home, config, run: async () => ({ stdout }) }), { code: 'worker_identity_unknown' });
  }
});

test('installed override identity must match its own config even for another vault', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'service-identity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vault = path.join(home, 'vault');
  const other = path.join(home, 'other');
  const root = path.join(home, 'state');
  await mkdir(vault);
  await mkdir(other);
  await mkdir(root);
  const cfg = { vault_name: 'Vault', vault_path: vault };
  const label = await service.workerServiceLabel({ home, stateRoot: root, config: cfg });
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(await import('node:fs/promises').then((fs) => fs.realpath(vault))).digest('hex');
  const file = service.launchAgentPath({ home, serviceLabel: label });
  await mkdir(path.dirname(file), { recursive: true });
  const valid = service.launchAgentPlist({ nodePath: '/node', cliPath: '/cli', projectRoot: '/', serviceLabel: label, stateRoot: root, vaultHash: hash });
  for (const [saved, content] of [
    [{ vault_name: 'Other', vault_path: other }, valid],
    [cfg, valid.replace(hash, `${hash.slice(0, 8)}${'f'.repeat(56)}`)],
    [{ vault_name: 'Vault' }, valid],
    [{ vault_path: vault }, valid],
  ]) {
    await writeFile(path.join(root, 'config.json'), JSON.stringify(saved));
    await writeFile(file, content);
    await assert.rejects(service.workerServiceLabel({ home, stateRoot: path.join(home, 'elsewhere'), config: { vault_name: 'Other', vault_path: other } }), { code: 'worker_identity_unknown' });
  }
});

test('service installation is blocked when doctor has any failure', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  let calls = 0;
  await assert.rejects(service.installService({
    config: config(),
    home,
    doctor: async () => ({ ok: false, checks: [{ name: 'bases', ok: false }] }),
    run: async () => { calls += 1; },
  }), { code: 'doctor_failed' });
  assert.equal(calls, 0);
  await assert.rejects(access(service.launchAgentPath({ home })));
});

test('service installation also requires the setup dry-run approval marker', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  await assert.rejects(service.installService({
    config: {}, home,
    doctor: async () => ({ ok: true, checks: [] }),
    run: async () => {},
  }), { code: 'activation_not_approved' });
});

test('LaunchAgent runs at login, stays alive, and uses an explicit Node executable', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  const calls = [];
  const plistPath = await service.installService({
    config: config(),
    home,
    nodePath: '/opt/node-24/bin/node',
    cliPath: '/project/bin/obsidian-automation.js',
    projectRoot: '/project',
    uid: 501,
    doctor: async () => ({ ok: true, checks: [] }),
    run: async (command, args) => { calls.push([command, args]); return { stdout: `${service.launchAgentPath({ home })}\n/project/bin/obsidian-automation.js`, stderr: '' }; },
  });
  const plist = await readFile(plistPath, 'utf8');
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/u);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/u);
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/u);
  assert.match(plist, /<string>\/opt\/node-24\/bin\/node<\/string>/u);
  assert.match(plist, /<string>worker<\/string>/u);
  assert.equal((plist.match(/<string>\/dev\/null<\/string>/gu) ?? []).length, 2);
  assert.deepEqual(calls.filter(([, args]) => args[0] === 'bootstrap').at(-1), ['launchctl', ['bootstrap', 'gui/501', plistPath]]);
});

test('uninstall stops and removes only the LaunchAgent plist', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  const plistPath = service.launchAgentPath({ home });
  const configPath = path.join(home, 'Library/Application Support/ObsidianAutomation/config.json');
  await mkdir(path.dirname(plistPath), { recursive: true });
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(plistPath, 'plist');
  await writeFile(configPath, 'config');
  const calls = [];
  await service.uninstallService({
    home, uid: 501, run: async (command, args) => { calls.push([command, args]); },
  });
  await assert.rejects(access(plistPath));
  assert.equal(await readFile(configPath, 'utf8'), 'config');
  assert.deepEqual(calls, [['launchctl', ['bootout', 'gui/501/com.obsidianautomation.worker']]]);
});

test('uninstall keeps the plist when launchctl cannot stop a loaded worker', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  const plistPath = service.launchAgentPath({ home });
  await mkdir(path.dirname(plistPath), { recursive: true });
  await writeFile(plistPath, 'plist');
  const failure = new Error('permission denied');
  failure.code = 'command_failed';
  await assert.rejects(service.uninstallService({
    home, uid: 501, run: async () => { throw failure; },
  }), failure);
  assert.equal(await readFile(plistPath, 'utf8'), 'plist');
});

test('uninstall may remove a plist when launchctl verifies the service is absent', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'obsidian-service-'));
  const plistPath = service.launchAgentPath({ home });
  await mkdir(path.dirname(plistPath), { recursive: true });
  await writeFile(plistPath, 'plist');
  const notLoaded = new Error('not loaded');
  notLoaded.code = 'command_failed';
  notLoaded.stderr = 'Boot-out failed: 3: No such process';
  await service.uninstallService({ home, uid: 501, run: async () => { throw notLoaded; } });
  await assert.rejects(access(plistPath));
});

test('service status distinguishes an absent job from a launchctl failure', async () => {
  const absent = new Error('absent');
  absent.stderr = 'Boot-out failed: 3: No such process';
  assert.equal((await service.serviceStatus({ run: async () => { throw absent; } })).running, false);
  const denied = new Error('denied');
  denied.stderr = 'Operation not permitted';
  await assert.rejects(service.serviceStatus({ run: async () => { throw denied; } }), denied);
});

test('install treats an already registered job as success when bootstrap reports an error', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const plistPath = await service.installService({
    config: config(), home,
    doctor: async () => ({ ok: true, checks: [] }),
    snapshot: async () => ({ cliPath: '/runtime/bin/obsidian-automation.js', projectRoot: '/runtime' }),
    sleep: async () => {},
    run: async (command, args) => {
      const joined = args.join(' ');
      calls.push(joined);
      if (joined.startsWith('bootout') || joined.startsWith('bootstrap')) {
        throw Object.assign(new Error('launchctl failed: 5'), { code: 'command_failed' });
      }
      return { stdout: `${service.launchAgentPath({ home })}\n/runtime/bin/obsidian-automation.js`, stderr: '' };
    },
  });
  assert.equal(typeof plistPath, 'string');
  assert.equal(calls.filter((c) => c.startsWith('bootstrap')).length, 1);
});

test('install surfaces the bootstrap failure when the retry also fails', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-install-fail-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  await assert.rejects(service.installService({
    config: config(), home,
    doctor: async () => ({ ok: true, checks: [] }),
    sleep: async () => {},
    run: async (command, args) => {
      const joined = args.join(' ');
      calls.push(joined);
      if (joined.startsWith('bootstrap') || joined.startsWith('print')) {
        throw Object.assign(new Error('launchctl failed: 5'), { code: 'command_failed' });
      }
      return { stdout: '', stderr: '' };
    },
  }), { code: 'command_failed' });
  assert.equal(calls.filter((c) => c.startsWith('bootstrap')).length, 5);
});

test('install deploys a runtime snapshot instead of the source checkout', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-snapshot-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const plistPath = await service.installService({
    config: config(), home, nodePath: '/opt/node-24/bin/node', projectRoot: '/project', uid: 501,
    doctor: async () => ({ ok: true, checks: [] }),
    snapshot: async ({ projectRoot }) => {
      assert.equal(projectRoot, '/project');
      return { cliPath: path.join(home, 'runtimes/repo-abc/bin/obsidian-automation.js'), projectRoot: path.join(home, 'runtimes/repo-abc') };
    },
    run: async (command, args) => { calls.push([command, args]); return { stdout: `${service.launchAgentPath({ home })}\n${path.join(home, 'runtimes/repo-abc/bin/obsidian-automation.js')}`, stderr: '' }; },
  });
  const plist = await readFile(plistPath, 'utf8');
  assert.match(plist, /repo-abc\/bin\/obsidian-automation\.js/u);
  assert.match(plist, /<key>WorkingDirectory<\/key>\s*<string>[^<]*repo-abc<\/string>/u);
  assert.equal(calls.filter(([, args]) => args[0] === 'bootstrap').length >= 1, true);
});

test('a runtime snapshot copies the executable tree once and reuses it by content hash', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'svc-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  for (const [relative, body] of [
    ['bin/obsidian-automation.js', '#!/usr/bin/env node\n'],
    ['src/cli.js', 'export {};\n'],
    ['config/taxonomy.yaml', 'revision: 1\n'],
    ['package.json', '{"type":"module"}\n'],
    ['node_modules/yaml/index.js', 'export {};\n'],
    ['native/evidence-reader.c', evidenceSourceStub],
  ]) {
    await mkdir(path.dirname(path.join(project, relative)), { recursive: true });
    await writeFile(path.join(project, relative), body);
  }
  const home = path.join(root, 'home');
  const first = await service.snapshotRuntime({ projectRoot: project, home });
  assert.equal(await readFile(first.cliPath, 'utf8'), '#!/usr/bin/env node\n');
  assert.equal(await readFile(path.join(first.projectRoot, 'config/taxonomy.yaml'), 'utf8'), 'revision: 1\n');
  const second = await service.snapshotRuntime({ projectRoot: project, home });
  assert.equal(second.cliPath, first.cliPath);
  const helperPath = path.join(first.projectRoot, 'native/evidence-reader');
  await rename(path.join(first.projectRoot, 'native'), path.join(first.projectRoot, 'native-real'));
  await symlink('native-real', path.join(first.projectRoot, 'native'));
  await assert.rejects(service.snapshotRuntime({ projectRoot: project, home }), { code: 'evidence_helper_verify_failed' });
  await rm(path.join(first.projectRoot, 'native'));
  await rename(path.join(first.projectRoot, 'native-real'), path.join(first.projectRoot, 'native'));
  await writeFile(helperPath, '#!/bin/sh\nexit 0\n');
  await assert.rejects(service.snapshotRuntime({ projectRoot: project, home }), { code: 'evidence_helper_verify_failed' });
  const runtimes = await readdir(path.join(home, 'Library/Application Support/ObsidianAutomation/runtimes'));
  assert.equal(runtimes.length, 1);
});

test('a runtime snapshot preserves relative symlinks verbatim inside node_modules', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'svc-runtime-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  for (const [relativePath, body] of [
    ['bin/obsidian-automation.js', '#!/usr/bin/env node\n'],
    ['src/note.js', 'export {};\n'],
    ['node_modules/yaml/bin.mjs', '#!/usr/bin/env node\n'],
    ['native/evidence-reader.c', evidenceSourceStub],
  ]) {
    await mkdir(path.dirname(path.join(project, relativePath)), { recursive: true });
    await writeFile(path.join(project, relativePath), body);
  }
  await mkdir(path.join(project, 'node_modules/.bin'), { recursive: true });
  await symlink('../yaml/bin.mjs', path.join(project, 'node_modules/.bin/yaml'));
  const home = path.join(root, 'home');
  const snap = await service.snapshotRuntime({ projectRoot: project, home });
  assert.equal(await readlink(path.join(snap.projectRoot, 'node_modules/.bin/yaml')), '../yaml/bin.mjs');
});

test('service runtime snapshot builds the evidence helper for pinned CLI evidence on the deployment path', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'svc-evidence-deploy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  for (const entry of ['bin', 'src', 'config', 'package.json', 'package-lock.json', 'node_modules']) {
    await cp(path.join(repositoryRoot, entry), path.join(project, entry), { recursive: true, verbatimSymlinks: true });
  }
  await mkdir(path.join(project, 'native'), { recursive: true });
  await cp(path.join(repositoryRoot, 'native/evidence-reader.c'), path.join(project, 'native/evidence-reader.c'));

  const vault = path.join(root, 'vault');
  const state = path.join(root, 'state');
  const relative = 'inbox/note.md';
  const content = 'saved\n';
  const publish = 'tx-1';
  await mkdir(path.join(vault, 'inbox'), { recursive: true });
  await writeFile(path.join(vault, relative), content);
  await mkdir(path.join(state, 'transactions'), { recursive: true });
  await writeFile(path.join(state, 'config.json'), JSON.stringify({ vault_name: 'fixture', vault_path: vault }));
  await writeFile(path.join(state, 'transactions', `${publish}.json`), JSON.stringify({
    version: 1, id: publish, status: 'committed', move: null,
    entries: [{ path: relative, before_exists: false, before_hash: null, after_exists: true, after_hash: sha256(content) }],
  }));

  const home = path.join(root, 'home');
  const plistPath = await service.installService({
    config: { ...config(), vault_name: 'fixture', vault_path: vault },
    home, projectRoot: project, nodePath: process.execPath, uid: 501,
    doctor: async () => ({ ok: true, checks: [] }),
    sleep: async () => {},
    run: async (_command, args) => {
      if (args[0] === 'print') {
        const plist = service.launchAgentPath({ home });
        return { stdout: `${plist}\n${await readFile(plist, 'utf8')}`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const runtimesDir = path.join(home, 'Library/Application Support/ObsidianAutomation/runtimes');
  const snapshots = await readdir(runtimesDir);
  assert.equal(snapshots.length, 1);
  const snapshotDir = path.join(runtimesDir, snapshots[0]);
  const cliPath = path.join(snapshotDir, 'bin/obsidian-automation.js');
  const helperPath = path.join(snapshotDir, 'native/evidence-reader');
  assert.ok((await readFile(plistPath, 'utf8')).includes(cliPath));
  const helperInfo = await lstat(helperPath);
  assert.equal(helperInfo.isFile(), true);
  assert.equal(helperInfo.isSymbolicLink(), false);
  assert.notEqual(helperInfo.mode & 0o111, 0);

  const result = spawnSync(process.execPath, [
    cliPath, '--config-root', state, 'note', 'evidence',
    '--publish-transaction', publish,
    '--path', relative,
    '--expected-vault-root', vault,
    '--expected-state-root', state,
    '--expected-helper-sha256', sha256(await readFile(helperPath)),
    '--json',
  ], { cwd: snapshotDir, encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const evidence = JSON.parse(result.stdout);
  assert.equal(evidence.relation, 'same_revision');
  assert.equal(evidence.reason, null);
});

test('a runtime snapshot fails closed when the evidence helper source is missing or a symlink', async (t) => {
  for (const kind of ['missing', 'symlink', 'directory-link', 'fifo']) {
    await t.test(kind, async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), 'svc-evidence-source-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const project = path.join(root, 'project');
      await mkdir(project, { recursive: true });
      if (kind === 'symlink') {
        await mkdir(path.join(project, 'native'));
        const target = path.join(root, 'outside.c');
        await writeFile(target, evidenceSourceStub);
        await symlink(target, path.join(project, 'native/evidence-reader.c'));
      } else if (kind === 'directory-link') {
        const target = path.join(root, 'outside');
        await mkdir(target);
        await writeFile(path.join(target, 'evidence-reader.c'), evidenceSourceStub);
        await symlink(target, path.join(project, 'native'));
      } else if (kind === 'fifo') {
        await mkdir(path.join(project, 'native'));
        const fifo = spawnSync('mkfifo', [path.join(project, 'native/evidence-reader.c')], { encoding: 'utf8' });
        assert.equal(fifo.status, 0, fifo.stderr);
      }
      await assert.rejects(service.snapshotRuntime({ projectRoot: project, home: path.join(root, 'home') }), { code: 'evidence_helper_source_invalid' });
    });
  }
});

test('a runtime snapshot fails closed when the evidence helper does not build', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'svc-evidence-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, 'bin'), { recursive: true });
  await mkdir(path.join(project, 'native'), { recursive: true });
  await writeFile(path.join(project, 'bin/obsidian-automation.js'), '#!/usr/bin/env node\n');
  await writeFile(path.join(project, 'native/evidence-reader.c'), 'this is not C\n');
  const home = path.join(root, 'home');
  await assert.rejects(service.snapshotRuntime({ projectRoot: project, home }), { code: 'evidence_helper_build_failed' });
  const runtimes = await readdir(path.join(home, 'Library/Application Support/ObsidianAutomation/runtimes')).catch(() => []);
  assert.deepEqual(runtimes, []);
});

test('install accepts the job launchd already started when bootstrap reports an I/O error', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-spurious-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plistPath = await service.installService({
    config: config(), home, uid: 501,
    doctor: async () => ({ ok: true, checks: [] }),
    snapshot: async () => ({ cliPath: '/runtime/bin/obsidian-automation.js', projectRoot: '/runtime' }),
    run: async (command, args) => {
      const joined = args.join(' ');
      if (joined.startsWith('bootstrap')) throw Object.assign(new Error('Bootstrap failed: 5'), { code: 'command_failed' });
      return { stdout: `${service.launchAgentPath({ home })}\n/runtime/bin/obsidian-automation.js`, stderr: '' };
    },
  });
  assert.equal(typeof plistPath, 'string');
});

test('runtime pruning keeps the newest snapshots plus the active one', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-prune-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'Library/Application Support/ObsidianAutomation/runtimes');
  await mkdir(root, { recursive: true });
  const names = ['repo-a', 'repo-b', 'repo-c', 'repo-d', 'omp-keep'];
  for (const [index, name] of names.entries()) {
    const dir = path.join(root, name);
    await mkdir(dir);
    await writeFile(path.join(dir, 'marker'), name);
    const when = new Date(Date.now() - (names.length - index) * 60_000);
    await utimes(dir, when, when);
  }
  const removed = await service.pruneRuntimes({ home, keep: 2, active: path.join(root, 'repo-a') });
  assert.equal(removed.length, 1);
  const left = (await readdir(root)).sort();
  assert.deepEqual(left, ['omp-keep', 'repo-a', 'repo-c', 'repo-d']);
});

test('runtime pruning never touches a snapshot outside the repo- prefix', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'svc-prune-omp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'Library/Application Support/ObsidianAutomation/runtimes');
  await mkdir(path.join(root, 'omp-1234'), { recursive: true });
  for (const name of ['repo-1', 'repo-2', 'repo-3', 'repo-4']) await mkdir(path.join(root, name));
  await service.pruneRuntimes({ home, keep: 1 });
  const left = (await readdir(root)).sort();
  assert.equal(left.includes('omp-1234'), true);
  assert.equal(left.filter((name) => name.startsWith('repo-')).length, 1);
});
