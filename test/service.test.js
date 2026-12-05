import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as service from '../src/service.js';

function config() {
  return { activation_approved_at: '2026-08-21T00:00:00.000Z' };
}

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
