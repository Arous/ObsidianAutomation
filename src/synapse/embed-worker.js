import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

import { int8ToBuffer, quantizeInt8 } from './vectors.js';

const writeJson = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

// Ensure no third-party console.log accidentally corrupts the stdout JSONL channel.
console.log = (...args) => console.error(...args);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith('--')) continue;
    args[flag.slice(2)] = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runtimeDir = args['runtime-dir'];
  const modelPath = args.model;
  const idleMs = Number(args['idle-ms'] ?? 60_000);
  const maxTokens = Number(args['max-tokens'] ?? 500);
  const gpuOpt = args.gpu === 'cpu' ? false : 'auto';

  if (!runtimeDir || !modelPath) {
    writeJson({ ready: false, error: 'missing --runtime-dir or --model' });
    process.exit(2);
  }

  const requireFromRuntime = createRequire(path.join(path.resolve(runtimeDir), 'package.json'));
  const llamaEntry = requireFromRuntime.resolve('node-llama-cpp');
  const mod = await import(pathToFileURL(llamaEntry).href);

  const llama = await mod.getLlama({
    gpu: gpuOpt,
    logLevel: mod.LlamaLogLevel?.error ?? 'error',
  });
  const model = await llama.loadModel({ modelPath: path.resolve(modelPath) });
  const ctx = await model.createEmbeddingContext({ contextSize: Math.max(512, maxTokens + 16) });

  let idleTimer = null;
  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearTimeout(idleTimer);
    try { await ctx.dispose?.(); } catch { /* ignore */ }
    try { await model.dispose?.(); } catch { /* ignore */ }
    try { await llama.dispose?.(); } catch { /* ignore */ }
    process.exit(code);
  };

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleMs > 0) {
      idleTimer = setTimeout(() => { void shutdown(0); }, idleMs);
    }
  };

  resetIdle();
  writeJson({ ready: true, gpu: llama.gpu ?? null });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    resetIdle();
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (error) {
      writeJson({ id: null, ok: false, error: `invalid_json: ${error.message}` });
      return;
    }
    const { id = null, op } = msg ?? {};
    try {
      if (op === 'ping') {
        writeJson({ id, ok: true });
        return;
      }
      if (op === 'shutdown') {
        writeJson({ id, ok: true });
        await shutdown(0);
        return;
      }
      if (op === 'embed') {
        const texts = Array.isArray(msg.texts) ? msg.texts : [];
        const vectors = [];
        for (const raw of texts) {
          const text = String(raw || ' ');
          let tokens = model.tokenize(text).slice(0, maxTokens);
          if (!tokens.length) tokens = model.tokenize(' ').slice(0, 1);
          const emb = await ctx.getEmbeddingFor(tokens);
          const quantized = quantizeInt8(Array.from(emb.vector));
          vectors.push(int8ToBuffer(quantized).toString('base64'));
        }
        writeJson({ id, ok: true, vectors });
        return;
      }
      writeJson({ id, ok: false, error: `unknown_op: ${String(op)}` });
    } catch (error) {
      writeJson({ id, ok: false, error: error?.message ?? 'worker_error' });
    }
  };

  rl.on('line', (line) => {
    chain = chain.then(() => handleLine(line));
  });
  rl.on('close', () => {
    chain = chain.then(() => shutdown(0));
  });
}

main().catch((error) => {
  writeJson({ ready: false, error: error?.message ?? String(error) });
  process.exit(1);
});
