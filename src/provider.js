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
  localOnly = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 60_000,
  validate = () => {},
}) {
  const checked = async (name) => {
    const result = await request(name, providers[name], messages, fetchImpl, timeoutMs);
    validate(result.value);
    return result;
  };
  if (localOnly) return checked('local');

  const primaryName = providers.primary;
  try {
    return await checked(primaryName);
  } catch (primaryError) {
    if (providers.fallback !== 'local' || primaryName === 'local') throw primaryError;
    return checked('local');
  }
}
