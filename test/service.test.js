import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
    run: async (command, args) => { calls.push([command, args]); },
  });
  const plist = await readFile(plistPath, 'utf8');
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/u);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/u);
  assert.match(plist, /<string>\/opt\/node-24\/bin\/node<\/string>/u);
  assert.match(plist, /<string>worker<\/string>/u);
  assert.equal((plist.match(/<string>\/dev\/null<\/string>/gu) ?? []).length, 2);
  assert.deepEqual(calls.at(-1), ['launchctl', ['bootstrap', 'gui/501', plistPath]]);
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
