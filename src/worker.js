import { watch } from 'node:fs';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { parseNote } from './note.js';
import { resolveSafeVaultPath } from './paths.js';

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const toPosix = (value) => value.split(path.sep).join('/');

export async function waitForStable(filePath, {
  intervalMs = 2_000,
  statFile = stat,
  delay = pause,
} = {}) {
  let previous = await statFile(filePath);
  for (;;) {
    await delay(intervalMs);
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

async function readPrefix(filePath, maxBytes) {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(1, Math.min(maxBytes, 102_400)));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function processable(config, relativePath) {
  if (relativePath === config.paths.inbox || relativePath.startsWith(`${config.paths.inbox}/`)) return true;
  const inNotes = relativePath === config.paths.notes || relativePath.startsWith(`${config.paths.notes}/`);
  const inReview = relativePath === config.paths.review || relativePath.startsWith(`${config.paths.review}/`);
  let text;
  try {
    const filePath = await resolveSafeVaultPath(config.vault_path, relativePath);
    if ((await stat(filePath)).size > config.max_note_bytes) {
      return inNotes && /\bclassification_[a-z_]+\s*:/u.test(await readPrefix(filePath, config.max_note_bytes));
    }
    text = await readFile(filePath, 'utf8');
  } catch {
    return false;
  }
  let data;
  try {
    data = parseNote(text).data;
  } catch {
    return relativePath.startsWith(`${config.paths.notes}/`) && /\bclassification_[a-z_]+\s*:/u.test(text);
  }
  if (inNotes) {
    return data.classification_version != null || data.content_hash != null || data.classification_status != null;
  }
  if (inReview) {
    return ['approved', 'retry', 'retrying'].includes(data.classification_status);
  }
  return false;
}

export async function scanPaths(config) {
  const groups = await Promise.all([
    walkMarkdown(config.vault_path, config.paths.inbox),
    walkMarkdown(config.vault_path, config.paths.notes),
    walkMarkdown(config.vault_path, config.paths.review),
  ]);
  const paths = [...new Set(groups.flat())];
  const selected = await Promise.all(paths.map(async (relativePath) => (
    (await processable(config, relativePath)) ? relativePath : null
  )));
  return selected.filter(Boolean);
}

export function createWorker({
  config,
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
  let active = false;
  let interval;
  let closed = false;

  function idleNow() {
    return !active && queue.length === 0 && timers.size === 0 && settling.size === 0;
  }

  function notifyIdle() {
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
    Promise.resolve(stability(absolute, { intervalMs: stabilityMs }))
      .then(() => {
        if (!closed && !queued.has(relativePath)) {
          queued.add(relativePath);
          queue.push(relativePath);
        }
      })
      .catch((error) => onError(error, relativePath))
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
      for (const relativePath of await scanPaths(config)) api.enqueue(relativePath);
    },

    async start() {
      for (const relativeDirectory of [config.paths.inbox, config.paths.notes, config.paths.review]) {
        const absoluteDirectory = await resolveSafeVaultPath(config.vault_path, relativeDirectory);
        try {
          const watcher = watchFactory(absoluteDirectory, { recursive: true }, (_event, filename) => {
            if (!filename) return void api.scan().catch(onError);
            const relativePath = `${relativeDirectory}/${toPosix(String(filename))}`;
            void processable(config, relativePath)
              .then((yes) => { if (yes) api.enqueue(relativePath); })
              .catch((error) => onError(error, relativePath));
          });
          watcher.on?.('error', (error) => onError(error, relativeDirectory));
          watchers.push(watcher);
        } catch (error) {
          onError(error, relativeDirectory);
        }
      }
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
      if (interval) clearInterval(interval);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const watcher of watchers) watcher.close();
      notifyIdle();
    },
  };
  return api;
}
