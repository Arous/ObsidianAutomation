import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import * as provider from '../src/provider.js';

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function configs(baseUrl) {
  return {
    primary: 'openai',
    fallback: 'local',
    openai: { base_url: `${baseUrl}/openai/v1`, model: 'gpt-test', api_key: 'secret' },
    local: { base_url: `${baseUrl}/local/v1`, model: 'local-test' },
  };
}

for (const failure of [401, 429, 503, 'malformed']) {
  test(`OpenAI ${failure} falls back only to the configured local provider`, async () => {
    const calls = [];
    await withServer((request, response) => {
      calls.push(request.url);
      response.setHeader('content-type', 'application/json');
      if (request.url.startsWith('/openai/')) {
        if (failure === 'malformed') {
          response.end(JSON.stringify({ choices: [{ message: { content: '{not-json' } }] }));
        } else {
          response.statusCode = failure;
          response.end(JSON.stringify({ error: { message: 'sensitive upstream response' } }));
        }
      } else {
        response.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ title: '로컬 결과' }) } }],
        }));
      }
    }, async (baseUrl) => {
      const result = await provider.completeJson({
        providers: configs(baseUrl),
        messages: [{ role: 'user', content: '본문' }],
      });
      assert.deepEqual(result, { provider: 'local', model: 'local-test', value: { title: '로컬 결과' } });
    });
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^\/openai\/v1\/chat\/completions$/);
    assert.match(calls[1], /^\/local\/v1\/chat\/completions$/);
  });
}

test('local_only sends no request to OpenAI', async () => {
  const calls = [];
  await withServer((request, response) => {
    calls.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"title":"비공개"}' } }] }));
  }, async (baseUrl) => {
    const result = await provider.completeJson({
      providers: configs(baseUrl),
      localOnly: true,
      messages: [{ role: 'user', content: '비공개 본문' }],
    });
    assert.equal(result.provider, 'local');
  });
  assert.deepEqual(calls, ['/local/v1/chat/completions']);
});

test('a structurally invalid primary response falls back before classification', async () => {
  const calls = [];
  await withServer((request, response) => {
    calls.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      choices: [{ message: { content: request.url.startsWith('/openai/') ? '{}' : '{"title":"로컬"}' } }],
    }));
  }, async (baseUrl) => {
    const result = await provider.completeJson({
      providers: configs(baseUrl),
      messages: [],
      validate: (value) => {
        if (!value.title) throw new Error('missing title');
      },
    });
    assert.equal(result.provider, 'local');
  });
  assert.equal(calls.length, 2);
});

test('local_only rejects non-loopback endpoints before sending a request', async () => {
  let calls = 0;
  const providers = configs('https://example.com');
  providers.local.base_url = 'https://example.com/v1';
  await assert.rejects(provider.completeJson({
    providers,
    localOnly: true,
    messages: [{ role: 'user', content: 'private' }],
    fetchImpl: async () => { calls += 1; },
  }), { code: 'unsafe_local_endpoint' });
  assert.equal(calls, 0);
});

test('local requests reject redirects so private bodies cannot leave loopback', async () => {
  const providers = configs('http://127.0.0.1:1234');
  const result = await provider.completeJson({
    providers,
    localOnly: true,
    messages: [],
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      return new Response('{"choices":[{"message":{"content":"{}"}}]}');
    },
  });
  assert.equal(result.provider, 'local');
});

test('a missing OpenAI key falls back without sending the body to OpenAI', async () => {
  const providers = configs('http://127.0.0.1:1234');
  delete providers.openai.api_key;
  const calls = [];
  const result = await provider.completeJson({
    providers,
    messages: [{ role: 'user', content: 'body' }],
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response('{"choices":[{"message":{"content":"{}"}}]}');
    },
  });
  assert.equal(result.provider, 'local');
  assert.deepEqual(calls, ['http://127.0.0.1:1234/local/v1/chat/completions']);
});

test('OpenAI requests include the configured reasoning effort', async () => {
  const providers = configs('http://127.0.0.1:1234');
  providers.fallback = null;
  providers.openai.reasoning_effort = 'high';
  let body;

  await provider.completeJson({
    providers,
    messages: [{ role: 'user', content: 'body' }],
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return new Response('{"choices":[{"message":{"content":"{}"}}]}');
    },
  });

  assert.equal(body.reasoning_effort, 'high');
});
