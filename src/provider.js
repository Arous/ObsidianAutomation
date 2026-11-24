import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isVerifiedPublicMessages } from './public-input.js';

export class ProviderError extends Error {
  constructor(code, cause) {
    super(code, { cause });
    this.code = code;
  }
}

function parseJsonContent(content) {
  if (typeof content !== 'string') throw new ProviderError('malformed_ai_response');
  const cleaned = content.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  try {
    const value = JSON.parse(cleaned);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('expected object');
    return value;
  } catch (error) {
    throw new ProviderError('malformed_ai_response', error);
  }
}

function requireLoopback(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    throw new ProviderError('unsafe_local_endpoint', error);
  }
  const hostname = url.hostname.toLocaleLowerCase().replace(/^\[|\]$/gu, '');
  if (!['http:', 'https:'].includes(url.protocol)
    || (hostname !== 'localhost' && hostname !== '::1' && !/^127(?:\.\d{1,3}){3}$/u.test(hostname))) {
    throw new ProviderError('unsafe_local_endpoint');
  }
}

const OMP_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const OMP_MAX_STDOUT = 1_000_000;
const OMP_FLAGS = ['-p', '--no-tools', '--no-skills', '--no-rules', '--no-context-files', '--no-session'];

// Only the exact approved destinations may receive verified public-source text.
// `omp` is accepted because its command must be an absolute path to the CLI and
// every other argument is fixed here, so configuration cannot inject a shell or
// redirect the prompt to an arbitrary program.
function authorizedDestination(providers) {
  if (!providers || providers.fallback != null) return null;
  if (providers.primary === 'openai') {
    const openai = providers.openai;
    if (openai?.base_url !== 'https://api.openai.com/v1'
      || openai?.model !== 'gpt-6.1-terra'
      || openai?.reasoning_effort !== 'high') return null;
    return { name: 'openai', config: openai };
  }
  if (providers.primary === 'omp') {
    const omp = providers.omp;
    if (!omp || typeof omp.command !== 'string' || !path.isAbsolute(omp.command)
      || path.basename(omp.command) !== 'omp') return null;
    // Model ids may carry more than one slash (opengateway/deepseek/deepseek-v4.1-flash-eco).
    if (typeof omp.model !== 'string' || !/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/iu.test(omp.model)) return null;
    if (!OMP_EFFORTS.has(omp.reasoning_effort)) return null;
    return { name: 'omp', config: omp };
  }
  return null;
}

// The CLI prints prose around the answer, so take the last complete object that parses.
function extractJsonObject(text) {
  const spans = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') { if (depth === 0) start = index; depth += 1; }
    else if (character === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) { spans.push([start, index + 1]); start = -1; }
    }
  }
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(text.slice(spans[index][0], spans[index][1]));
      if (value && !Array.isArray(value) && typeof value === 'object') return value;
    } catch { /* keep looking at earlier candidates */ }
  }
  throw new ProviderError('malformed_ai_response');
}

async function runOmpCli(config, messages, spawnImpl, timeoutMs) {
  const prompt = messages.map((message) => `${String(message.role).toUpperCase()}\n${message.content}`).join('\n\n');
  const file = path.join(tmpdir(), `obsidian-omp-${randomUUID()}.md`);
  await writeFile(file, prompt, { mode: 0o600, flag: 'wx' });
  try {
    const stdout = await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(config.command, [
          ...OMP_FLAGS,
          '--model', config.model,
          '--thinking', config.reasoning_effort,
          `@${file}`,
        ], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], shell: false, env: process.env });
      } catch (error) {
        reject(new ProviderError('provider_unreachable', error));
        return;
      }
      let settled = false, size = 0, output = '';
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback(value);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(reject, new ProviderError('provider_unreachable', new Error('omp timed out')));
      }, timeoutMs);
      timer.unref?.();
      child.on('error', (error) => finish(reject, new ProviderError('provider_unreachable', error)));
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        size += chunk.length;
        if (size > OMP_MAX_STDOUT) {
          child.kill('SIGKILL');
          finish(reject, new ProviderError('malformed_ai_response'));
          return;
        }
        output += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', () => {});
      child.on('close', (code) => {
        if (code === 0) finish(resolve, output);
        else finish(reject, new ProviderError('provider_unreachable', new Error(`omp exited ${code}`)));
      });
    });
    return { provider: 'omp', model: config.model, value: extractJsonObject(stdout) };
  } finally {
    await rm(file, { force: true });
  }
}

async function request(providerName, config, messages, fetchImpl, timeoutMs) {
  if (!config?.base_url || !config?.model) throw new ProviderError('provider_not_configured');
  if (providerName === 'local') requireLoopback(config.base_url);
  if (providerName === 'openai' && !config.api_key?.trim()) throw new ProviderError('provider_not_configured');
  const headers = { 'content-type': 'application/json' };
  if (config.api_key) headers.authorization = `Bearer ${config.api_key}`;

  let response;
  try {
    response = await fetchImpl(`${config.base_url.replace(/\/$/u, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: config.model, messages, reasoning_effort: config.reasoning_effort, response_format: { type: 'json_object' } }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    throw new ProviderError('provider_unreachable', error);
  }
  if (!response.ok) throw new ProviderError(`provider_http_${response.status}`);

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new ProviderError('malformed_ai_response', error);
  }
  return {
    provider: providerName,
    model: config.model,
    value: parseJsonContent(payload?.choices?.[0]?.message?.content),
  };
}

export async function completeJson({
  providers,
  messages,
  inputPolicy,
  localOnly = false,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  timeoutMs = 60_000,
  validate = () => {},
}) {
  const localDiagnostic = localOnly && inputPolicy === 'local_diagnostic'
    && messages?.length === 1 && messages[0]?.role === 'user'
    && messages[0]?.content === 'Return only an empty JSON object.';
  const localRequest = async () => {
    const result = await request('local', providers.local, messages, fetchImpl, timeoutMs);
    validate(result.value);
    return result;
  };
  if (localOnly) return localRequest();
  if (inputPolicy !== 'verified_public_source' || !isVerifiedPublicMessages(messages)) throw new ProviderError('input_not_authorized');

  const destination = authorizedDestination(providers);
  if (!destination) throw new ProviderError('provider_not_authorized');

  const result = destination.name === 'omp'
    ? await runOmpCli(destination.config, messages, spawnImpl, timeoutMs)
    : await request(destination.name, destination.config, messages, fetchImpl, timeoutMs);
  validate(result.value);
  return result;
}
