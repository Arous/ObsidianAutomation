import { watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { resolveSafeVaultPath } from './paths.js';
import { stateRoot as defaultStateRoot } from './config.js';
import { readPublicInput } from './public-input.js';

function abortError() {
  const error = new Error('stability check aborted');
  error.name = 'AbortError';
  error.code = 'aborted';
  return error;
}

const isAborted = (error) => error?.name === 'AbortError';

const pause = (milliseconds, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(abortError());
    return;
  }
  const cancel = () => {
    clearTimeout(timer);
    reject(abortError());
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', cancel);
    resolve();
  }, milliseconds);
  signal?.addEventListener('abort', cancel, { once: true });
});
const toPosix = (value) => value.split(path.sep).join('/');

export async function waitForStable(filePath, {
  intervalMs = 2_000,
  statFile = stat,
  delay = pause,
  signal,
} = {}) {
  signal?.throwIfAborted?.();
  let previous = await statFile(filePath);
  for (;;) {
    await delay(intervalMs, signal);
    signal?.throwIfAborted?.();
    const current = await statFile(filePath);
    if (current.size === previous.size && current.mtimeMs === previous.mtimeMs) return;
    previous = current;
  }
}

async function walkMarkdown(root, relativeDirectory) {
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
  await visit(await resolveSafeVaultPath(root, relativeDirectory));
  return results;
}


async function processable(config, relativePath, stateRoot) {
  const within = (value, root) => typeof root === 'string' && (value === root || value.startsWith(`${root}/`));
  const folded = relativePath.normalize('NFC').toLowerCase();
  if (![config.paths.inbox, config.paths.notes].some((root) => within(relativePath, root))
    || within(folded, config.paths.review.normalize('NFC').toLowerCase())
    || (config.local_only_folders ?? []).some((root) => within(folded, root.normalize('NFC').toLowerCase()))) return false;
  const record = await readPublicInput({ config, stateRoot, relativePath });
  if (!record) return false;
  try {
    const info = await stat(await resolveSafeVaultPath(config.vault_path, relativePath));
    return info.isFile() && info.size === record.size && info.mtimeMs === record.mtime_ms;
  } catch { return false; }
}

export async function scanPaths(config, { stateRoot = defaultStateRoot() } = {}) {
  const groups = await Promise.all([config.paths.inbox, config.paths.notes].map((root) => walkMarkdown(config.vault_path, root)));
  const paths = [...new Set(groups.flat())];
  const selected = await Promise.all(paths.map(async (relativePath) => (
    (await processable(config, relativePath, stateRoot)) ? relativePath : null
  )));
  return selected.filter(Boolean);
}

export function createWorker({
  config,
  stateRoot = defaultStateRoot(),
  process,
  watchFactory = watch,
  stability = waitForStable,
  stabilityMs = config.stability_seconds * 1_000,
  onError = () => {},
}) {
  const queue = [];
  const queued = new Set();
  const timers = new Map();
  const settling = new Set();
  const watchers = [];
  const idleWaiters = [];
  const activeWaiters = [];
  const controller = new AbortController();
  let active = false;
  let interval;
  let closed = false;

  function idleNow() {
    return !active && queue.length === 0 && timers.size === 0 && settling.size === 0;
  }

  function notifyIdle() {
    if (active) return;
    for (const resolve of activeWaiters.splice(0)) resolve();
    if (!idleNow()) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  async function drain() {
    if (active || closed) return;
    const relativePath = queue.shift();
    if (!relativePath) return notifyIdle();
    queued.delete(relativePath);
    active = true;
    try {
      const result = await process(relativePath);
      if (result?.status === 'rescheduled') api.enqueue(relativePath);
    } catch (error) {
      onError(error, relativePath);
    } finally {
      active = false;
      if (queue.length) void drain();
      else notifyIdle();
    }
  }

  function settle(relativePath) {
    timers.delete(relativePath);
    if (closed || settling.has(relativePath) || queued.has(relativePath)) return notifyIdle();
    settling.add(relativePath);
    const absolute = path.join(config.vault_path, relativePath);
    Promise.resolve(stability(absolute, { intervalMs: stabilityMs, signal: controller.signal }))
      .then(() => {
        if (!closed && !queued.has(relativePath)) {
          queued.add(relativePath);
          queue.push(relativePath);
        }
      })
      .catch((error) => {
        if (!isAborted(error)) onError(error, relativePath);
      })
      .finally(() => {
        settling.delete(relativePath);
        if (queue.length) void drain();
        else notifyIdle();
      });
  }

  const api = {
    enqueue(relativePath) {
      if (closed || typeof relativePath !== 'string' || !relativePath.toLocaleLowerCase().endsWith('.md')) return;
      if (timers.has(relativePath) || settling.has(relativePath) || queued.has(relativePath)) return;
      timers.set(relativePath, setTimeout(() => settle(relativePath), 0));
    },

    async scan() {
      for (const relativePath of await scanPaths(config, { stateRoot })) api.enqueue(relativePath);
    },

    async start() {
      if (closed) return api;
      for (const relativeDirectory of [config.paths.inbox, config.paths.notes, config.paths.review]) {
        const absoluteDirectory = await resolveSafeVaultPath(config.vault_path, relativeDirectory);
        if (closed) return api;
        try {
          const watcher = watchFactory(absoluteDirectory, { recursive: true }, (_event, filename) => {
            if (!filename) return void api.scan().catch(onError);
            const relativePath = `${relativeDirectory}/${toPosix(String(filename))}`;
            void processable(config, relativePath, stateRoot)
              .then((yes) => { if (yes) api.enqueue(relativePath); })
              .catch((error) => onError(error, relativePath));
          });
          watcher.on?.('error', (error) => onError(error, relativeDirectory));
          watchers.push(watcher);
        } catch (error) {
          onError(error, relativeDirectory);
        }
      }
      if (closed) return api;
      interval = setInterval(() => void api.scan().catch(onError), config.scan_interval_minutes * 60_000);
      interval.unref?.();
      await api.scan();
      return api;
    },

    idle() {
      if (idleNow()) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },

    close() {
      closed = true;
      clearInterval(interval);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      controller.abort();
      for (const watcher of watchers) watcher.close();
      notifyIdle();
    },

    async closeAndWait() {
      api.close();
      queue.length = 0;
      queued.clear();
      notifyIdle();
      if (active) await new Promise((resolve) => activeWaiters.push(resolve));
    },
  };
  return api;
}
