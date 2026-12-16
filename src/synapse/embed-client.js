import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bufferToInt8 } from './vectors.js';

const DEFAULT_WORKER_SCRIPT = fileURLToPath(new URL('./embed-worker.js', import.meta.url));

function codedError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function formatDocumentInput(title, text) {
  return `title: ${title || 'none'} | text: ${text}`;
}

export function formatQueryInput(query) {
  return `task: search result | query: ${query}`;
}

export function createEmbedClient({
  runtimeDir,
  modelPath,
  idleTimeoutMs = 60_000,
  maxTokens = 500,
  gpu = 'auto',
  workerScript = DEFAULT_WORKER_SCRIPT,
  spawnImpl = spawn,
  batchSize = 32,
  timeoutMs = 180_000,
} = {}) {
  let child = null;
  let readyPromise = null;
  let nextId = 1;
  let buffer = '';
  let stderrTail = '';
  const pending = new Map();

  const rejectAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const reset = () => {
    child = null;
    readyPromise = null;
    buffer = '';
  };

  const ensureStarted = async () => {
    if (readyPromise) return readyPromise;

    if (workerScript === DEFAULT_WORKER_SCRIPT) {
      if (!runtimeDir || !existsSync(path.join(runtimeDir, 'node_modules', 'node-llama-cpp'))) {
        throw codedError('synapse_runtime_missing', `node-llama-cpp runtime missing at ${runtimeDir}`);
      }
      if (!modelPath || !existsSync(modelPath)) {
        throw codedError('synapse_model_missing', `Embedding model missing at ${modelPath}`);
      }
    }

    readyPromise = new Promise((resolveReady, rejectReady) => {
      let settled = false;
      const args = [
        workerScript,
        '--runtime-dir', String(runtimeDir ?? ''),
        '--model', String(modelPath ?? ''),
        '--idle-ms', String(idleTimeoutMs),
        '--max-tokens', String(maxTokens),
        '--gpu', String(gpu),
      ];
      const proc = spawnImpl(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      proc.stdin?.on?.('error', () => {});
      child = proc;
      stderrTail = '';

      const startTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        reset();
        rejectReady(codedError('synapse_worker_timeout', `Embed worker startup timed out${stderrTail ? `: ${stderrTail}` : ''}`));
      }, timeoutMs);
      startTimer.unref?.();

      proc.stderr?.setEncoding('utf8');
      proc.stderr?.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-2048);
      });

      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!settled && Object.hasOwn(msg, 'ready')) {
            settled = true;
            clearTimeout(startTimer);
            if (msg.ready) resolveReady(msg);
            else {
              reset();
              rejectReady(codedError('synapse_worker_failed', msg.error ?? 'worker failed to initialize'));
            }
            continue;
          }
          if (msg.id != null && pending.has(msg.id)) {
            const entry = pending.get(msg.id);
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg);
            else entry.reject(codedError('synapse_worker_failed', msg.error ?? 'embed worker error'));
          }
        }
      });

      proc.on('error', (error) => {
        clearTimeout(startTimer);
        reset();
        if (!settled) {
          settled = true;
          rejectReady(error);
        }
        rejectAll(error);
      });

      proc.on('close', (code) => {
        clearTimeout(startTimer);
        reset();
        const err = codedError('synapse_worker_exited', `Embed worker exited with code ${code}${stderrTail ? `: ${stderrTail}` : ''}`);
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
        rejectAll(err);
      });
    });

    return readyPromise;
  };

  const send = async (op, payload = {}) => {
    await ensureStarted();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(codedError('synapse_worker_timeout', `Embed worker op ${op} timed out`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`);
    });
  };

  const embedDocuments = async (items, { onBatch = null } = {}) => {
    if (!items?.length) return [];
    const formatted = items.map((item) => (typeof item === 'string'
      ? item
      : formatDocumentInput(item.title, item.text)));
    const vectors = [];
    for (let i = 0; i < formatted.length; i += batchSize) {
      const batch = formatted.slice(i, i + batchSize);
      const res = await send('embed', { texts: batch });
      for (const b64 of res.vectors ?? []) {
        vectors.push(bufferToInt8(Buffer.from(b64, 'base64')));
      }
      if (onBatch) onBatch({ embedded: vectors.length, total: formatted.length });
    }
    return vectors;
  };

  const embedQuery = async (query) => {
    const [vec] = await embedDocuments([formatQueryInput(query)]);
    return vec;
  };

  const close = async () => {
    if (!child) return;
    const proc = child;
    try {
      const id = nextId++;
      await new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
          return;
        }
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          proc.removeListener?.('close', finish);
          resolve();
        };
        timer = setTimeout(finish, 1500);
        timer.unref?.();
        proc.once('close', finish);
        if (proc.stdin?.writable) {
          try {
            proc.stdin.write(`${JSON.stringify({ id, op: 'shutdown' })}\n`);
          } catch {
            finish();
          }
        } else {
          finish();
        }
      });
    } catch { /* ignore */ }
    if (child === proc) {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      reset();
    }
  };

  return { embedDocuments, embedQuery, close };
}
