import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dns from 'node:dns/promises';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultConfig, stateRoot as configStateRoot } from '../src/config.js';
import { runNotePublish, runNoteUpdate } from '../src/note-update.js';
import { processNote } from '../src/processor.js';
import {
  fetchVerifiedPublicInput,
  isQueueablePublicSource,
  publicClassificationMessages,
  queuePublicInput,
  readPublicInput,
} from '../src/public-input.js';
import { publicWebsiteUrl, robotsAllows } from '../src/public-web.js';
import { runCli, runSetup } from '../src/cli.js';
import { applyTransaction } from '../src/vault.js';

test('a new public website note is eligible for independently verified public classification', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'public-site-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault'), stateRoot = path.join(root, 'state');
  const config = { ...defaultConfig({ home: root }), vault_path: vault, local_only_folders: [] };
  for (const name of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, name), { recursive: true });
  const source = 'https://public.example.com/articles/example';
  const result = await runNotePublish({ config, stateRoot, relativePath: '00 수집함/example.md', source,
    replacementText: `---\nsource: ${source}\ncreated: 2025-01-01\n---\nPRIVATE_LOCAL_BODY\n`,
    activation: async () => ({ active: false }), apply: (options) => applyTransaction({ ...options, lockRoot: path.join(root, 'locks') }) });
  assert.equal(result.classification_input, 'queued');
});

function website(t, pages, { addresses = [{ address: '93.184.216.34', family: 4 }] } = {}) {
  const requests = [];
  t.mock.method(dns, 'lookup', async () => addresses);
  t.mock.method(https, 'request', (url, options, callback) => {
    requests.push({ url: url.href, headers: options.headers });
    const request = new EventEmitter();
    request.end = () => process.nextTick(() => {
      const fixture = pages[url.pathname] ?? { status: 404, body: '' };
      const response = new PassThrough();
      response.statusCode = fixture.status ?? 200;
      response.headers = { 'content-type': fixture.type ?? 'text/html; charset=utf-8', ...fixture.headers };
      callback(response);
      response.end(fixture.body);
    });
    request.destroy = () => request.emit('error', new Error('destroyed'));
    return request;
  });
  return requests;
}

test('publish and update classify independently fetched website text without local or candidate metadata', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'website-consumer-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault'), stateRoot = path.join(base, 'state');
  const config = { ...defaultConfig({ home: base }), vault_path: vault, local_only_folders: [],
    providers: { primary: 'openai', fallback: null, openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-6.1-terra', reasoning_effort: 'high', api_key: 'fixture' } } };
  for (const dir of ['00 수집함', '10 노트', '90 검토']) await mkdir(path.join(vault, dir), { recursive: true });
  const candidate = '---\ntitle: PRIVATE_CANDIDATE_TITLE\nsummary: PRIVATE_CANDIDATE_SUMMARY\ntags: [PRIVATE_CANDIDATE_TAG]\n---\nPRIVATE_CANDIDATE_BODY\n';
  await writeFile(path.join(vault, '10 노트', 'PRIVATE_CANDIDATE_NAME.md'), candidate);
  const source = 'https://public.example.com/article';
  const original = `---\nsource: ${source}\ncreated: 2025-01-01\nsource_title: PRIVATE_TITLE\nseed: PRIVATE_SEED\n---\nPRIVATE_BODY\n`;
  const updated = original.replace('PRIVATE_BODY', 'PRIVATE_UPDATED_BODY');
  const shared = { config, stateRoot, source, relativePath: '00 수집함/new.md', activation: async () => ({ active: false }),
    apply: (options) => applyTransaction({ ...options, lockRoot: path.join(base, 'locks') }) };
  assert.equal((await runNotePublish({ ...shared, replacementText: original })).classification_input, 'queued');
  assert.equal((await runNoteUpdate({ ...shared, expectedText: original, replacementText: updated })).classification_input, 'queued');
  const requests = website(t, {
    '/article': { body: '<html><body>PUBLIC_REMOTE_PROJECTION<details><summary>Visible</summary>PRIVATE_CLOSED_TOKEN</details><div hidden>PRIVATE_HIDDEN_TOKEN</div></body></html>' },
    '/': { body: '<html><body><a href=\"/article\">Article</a></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  let prompt;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    prompt = options.body;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ primary_topic: '개발 워크플로', secondary_topics: [], summary: '공개 근거', resource_form: '글', taxonomy_version: 'subject-v2' }) } }] }) };
  });
  const result = await processNote({ config, stateRoot, relativePath: shared.relativePath, dryRun: true });
  assert.equal(result.status, 'dry-run');
  assert.match(prompt, /PUBLIC_REMOTE_PROJECTION/u);
  for (const secret of ['PRIVATE_TITLE', 'PRIVATE_SEED', 'PRIVATE_UPDATED_BODY', 'PRIVATE_CANDIDATE', 'PRIVATE_CLOSED_TOKEN', 'PRIVATE_HIDDEN_TOKEN']) assert.equal(prompt.includes(secret), false);
  for (const request of requests) {
    assert.equal(Object.hasOwn(request.headers, 'authorization'), false);
    assert.equal(Object.hasOwn(request.headers, 'cookie'), false);
  }
  assert.equal(await readFile(path.join(vault, shared.relativePath), 'utf8'), updated);
  assert.equal(await readFile(path.join(vault, '10 노트', 'PRIVATE_CANDIDATE_NAME.md'), 'utf8'), candidate);
});

test('private network addresses are held before provider input', async (t) => {
  const requests = website(t, {}, { addresses: [{ address: '127.0.0.1', family: 4 }] });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code: 'public_source_unverifiable' });
  assert.equal(requests.length, 0);
});

test('undiscoverable or noindex website paths are held', async (t) => {
  website(t, {
    '/undiscoverable': { body: '<html><body>PUBLIC_BUT_UNLISTED</body></html>' },
    '/noindex': { body: '<html><head><meta name=\"robots\" content=\"noindex\"></head><body>NOINDEX</body></html>' },
    '/': { body: '<html><body>Home<a href="/noindex">article</a><div hidden><a href="/undiscoverable">unlisted</a></div></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/undiscoverable'), { code: 'public_source_unverifiable' });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/noindex'), { code: 'public_source_unverifiable' });
});

test('hidden document roots cannot disclose body text or authorize linked requests', async (t) => {
  for (const opener of ['<html hidden><body>', '<html><body hidden>', '<html aria-hidden="true"><body>', '<html><body popover>']) {
    await t.test(opener, async (t) => {
      const requests = website(t, {
        '/': { body: `${opener}<a href="/unlisted">PRIVATE_LINK</a>PRIVATE_BODY</body></html>` },
        '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
        '/unlisted': { body: '<html><body>UNLISTED</body></html>' },
      });
      await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/unlisted'), { code: 'public_source_unverifiable' });
      assert.equal(requests.some((request) => new URL(request.url).pathname === '/unlisted'), false);
      await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code: 'public_source_unverifiable' });
    });
  }
});

test('site sitemap makes an otherwise unlinked public article discoverable', async (t) => {
  website(t, {
    '/article': { body: '<html><body>SITEMAP_PUBLIC_TEXT</body></html>' },
    '/': { body: '<html><body>Home</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\nSitemap: https://public.example.com/sitemap.xml\n' },
    '/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>https://public.example.com/article</loc></url></urlset>' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/article');
  assert.equal(evidence.provenance.discovery, 'site-sitemap');
  assert.equal(evidence.text, 'SITEMAP_PUBLIC_TEXT');
});

test('redirects to a private endpoint and token-bearing source URLs are held', async (t) => {
  const requests = website(t, {
    '/': { status: 302, headers: { location: 'https://127.0.0.1/internal' }, body: '' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code: 'public_source_unverifiable' });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/?token=secret'), { code: 'public_source_unverifiable' });
  assert.equal(requests.length, 1);
});

test('a script-only public page uses the publisher description rather than scripts', async (t) => {
  website(t, {
    '/': { body: '<html><head><meta name=\"description\" content=\"PUBLIC_DESCRIPTION\"></head><body><script>PRIVATE_SCRIPT</script></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.equal(evidence.text, 'PUBLIC_DESCRIPTION');
});

test('CSS-hidden link does not authorize requesting an otherwise undisclosed path', async (t) => {
  const requests = website(t, {
    '/': { body: '<html><head><style>.secret{display:none}</style></head><body><a class="secret" href="/private">x</a></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
    '/private': { body: '<html><body>PRIVATE_REMOTE_TEXT</body></html>' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/private'), { code: 'public_source_unverifiable' });
  assert.equal(requests.some((request) => new URL(request.url).pathname === '/private'), false);
});

test('stylesheet-hidden content is not sent as a visible public projection', async (t) => {
  website(t, {
    '/': { body: '<html><head><link rel="stylesheet" href="/site.css"><meta name="description" content="PUBLISHER_DESCRIPTION"></head><body><div class="secret">PRIVATE_REMOTE_TEXT</div></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.equal(evidence.text, 'PUBLISHER_DESCRIPTION');
});

test('closed details do not disclose content or authorize links; open details and summary do', async (t) => {
  const requests = website(t, {
    '/': { body: '<html><body>VISIBLE<details><summary><a href="/summary">SUMMARY</a></summary>SECRET<a href="/closed">CLOSED</a><details open><summary>NESTED</summary>NESTED_SECRET</details></details><details open><summary>OPEN_SUMMARY</summary>OPEN_TEXT<a href="/open">OPEN_LINK</a></details></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
    '/closed': { body: '<html><body>NOT_DISCLOSED</body></html>' },
    '/open': { body: '<html><body>OPEN_ARTICLE</body></html>' },
    '/summary': { body: '<html><body>SUMMARY_ARTICLE</body></html>' },
  });
  const root = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.match(root.text, /VISIBLE.*SUMMARY.*OPEN_TEXT/u);
  assert.doesNotMatch(root.text, /SECRET|CLOSED|NESTED/u);
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/closed'), { code: 'public_source_unverifiable' });
  assert.equal(requests.some(({ url }) => new URL(url).pathname === '/closed'), false);
  assert.equal((await fetchVerifiedPublicInput('https://public.example.com/open')).text, 'OPEN_ARTICLE');
  assert.equal((await fetchVerifiedPublicInput('https://public.example.com/summary')).text, 'SUMMARY_ARTICLE');
});

test('closed native containers and ambiguous base URLs do not disclose targets', async (t) => {
  const requests = website(t, {
    '/': { body: '<html><head><base href="https://other.example.com/"></head><body><dialog>PRIVATE_DIALOG<a href="/dialog">x</a></dialog><div popover>PRIVATE_POPOVER</div><a href="/base-target">base link</a></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
    '/base-target': { body: '<html><body>NOT_DISCLOSED</body></html>' },
  });
  const root = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.doesNotMatch(root.text, /PRIVATE_DIALOG|PRIVATE_POPOVER/u);
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/base-target'), { code: 'public_source_unverifiable' });
  assert.equal(requests.some(({ url }) => new URL(url).pathname === '/base-target'), false);
});

test('unresolved static markup uses publisher description and sitemap', async (t) => {
  website(t, {
    '/': { body: '<html><head><meta name="description" content="PUBLISHER"></head><body><details name="group" open><summary>More</summary>UNRESOLVED</details></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'Sitemap: https://public.example.com/sitemap.xml\n' },
    '/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>https://public.example.com/article</loc></url></urlset>' },
    '/article': { body: '<html><body>SITEMAP_ARTICLE</body></html>' },
  });
  assert.equal((await fetchVerifiedPublicInput('https://public.example.com/')).text, 'PUBLISHER');
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/article');
  assert.equal(evidence.provenance.discovery, 'site-sitemap');
  assert.equal(evidence.text, 'SITEMAP_ARTICLE');
});

test('setup previews a newly published public source through the actual processor', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'setup-public-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault'), stateRoot = configStateRoot({ home: base });
  const config = { ...defaultConfig({ home: base }), vault_path: vault, vault_name: 'fixture', local_only_folders: [] };
  for (const dir of Object.values(config.paths)) await mkdir(path.join(vault, dir), { recursive: true });
  const source = 'https://public.example.com/';
  const text = `---\nsource: ${source}\ncreated: 2025-01-01\n---\nPRIVATE_SETUP_BODY\n`;
  await runNotePublish({ config, stateRoot, relativePath: '00 수집함/setup.md', source, replacementText: text,
    activation: async () => ({ active: false }), apply: (options) => applyTransaction({ ...options, lockRoot: path.join(base, 'locks') }) });
  website(t, {
    '/': { body: '<html><body>PUBLIC_SETUP_PROJECTION</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body);
    assert.equal(request.model, 'gpt-6.1-terra');
    assert.equal(request.reasoning_effort, 'high');
    assert.equal(options.body.includes('PRIVATE_SETUP_BODY'), false);
    calls++;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ primary_topic: '개발 워크플로', secondary_topics: [], summary: '공개 근거', resource_form: '글', taxonomy_version: 'subject-v2' }) } }] }) };
  });
  const result = await runSetup({ home: base, ask: async ({ defaultValue }) => defaultValue, write: () => {},
    deps: { load: async () => config, discover: async () => [], promptKey: async () => {}, withSecrets: async (value) => ({ ...value, providers: { ...value.providers, openai: { ...value.providers.openai, api_key: 'fixture' } } }), doctor: async () => ({ ok: true, checks: [] }) } });
  assert.equal(result, 0);
  assert.equal(calls, 1);
  assert.equal(await readFile(path.join(vault, '00 수집함/setup.md'), 'utf8'), text);
});

test('first setup publishes to the selected unsaved vault, previews, and cancels without saving activation', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'setup-first-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'selected-vault');
  await mkdir(vault);
  const replacement = path.join(base, 'publication.md');
  const source = 'https://public.example.com/';
  const text = `---\nsource: ${source}\ncreated: 2025-01-01\n---\nPRIVATE_FIRST_SETUP\n`;
  await writeFile(replacement, text);
  website(t, {
    '/': { body: '<html><body>PUBLIC_SETUP</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls++;
    assert.equal(options.body.includes('PRIVATE_FIRST_SETUP'), false);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ primary_topic: '개발 워크플로', secondary_topics: [], summary: '공개', resource_form: '글', taxonomy_version: 'subject-v2' }) } }] }) };
  });
  const answers = { vault_path: vault, vault_name: 'selected-vault', publish_path: '00 수집함/new.md', publish_source: source, publish_replacement_file: replacement, approve_install: 'no' };
  const result = await runCli(['setup'], { home: base, write: () => {}, deps: {
    ask: async ({ id, defaultValue }) => answers[id] ?? defaultValue,
    discover: async () => [], promptKey: async () => {}, doctor: async () => ({ ok: true, checks: [] }),
    withSecrets: async (value) => ({ ...value, providers: { ...value.providers, openai: { ...value.providers.openai, api_key: 'fixture' } } }),
    notePublish: (options) => runNotePublish({ ...options, activation: async () => ({ active: false }) }),
  } });
  assert.equal(result, 0);
  assert.equal(calls, 1);
  assert.equal(await readFile(path.join(vault, '00 수집함/new.md'), 'utf8'), text);
  await assert.rejects(readFile(path.join(configStateRoot({ home: base }), 'config.json')), { code: 'ENOENT' });
});

test('setup does not authorize an existing inbox note without publication lineage', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'setup-legacy-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const vault = path.join(base, 'vault');
  const config = { ...defaultConfig({ home: base }), vault_path: vault, vault_name: 'fixture', local_only_folders: [] };
  for (const dir of Object.values(config.paths)) await mkdir(path.join(vault, dir), { recursive: true });
  const text = '---\nsource: https://public.example.com/\ncreated: 2025-01-01\n---\nPRIVATE_EXISTING_BODY\n';
  await writeFile(path.join(vault, '00 수집함/legacy.md'), text);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected provider call'); });
  const result = await runSetup({ home: base, ask: async ({ defaultValue }) => defaultValue, write: () => {},
    deps: { load: async () => config, discover: async () => [], promptKey: async () => {}, withSecrets: async (value) => value, doctor: async () => ({ ok: true, checks: [] }) } });
  assert.equal(result, 1);
  assert.equal(calls, 0);
  assert.equal(await readFile(path.join(vault, '00 수집함/legacy.md'), 'utf8'), text);
});

function githubFixture(t) {
  const seen = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    seen.push({ url: String(url), headers: { ...(options.headers ?? {}) } });
    if (String(url).endsWith('/readme')) {
      const content = Buffer.from('# Fixture\n\nREADME_BODY_TEXT\n').toString('base64');
      return { ok: true, text: async () => JSON.stringify({ encoding: 'base64', content, sha: 'a'.repeat(40) }) };
    }
    return { ok: true, text: async () => JSON.stringify({ private: false, visibility: 'public', full_name: 'Owner/Repo' }) };
  };
  t.after(() => { globalThis.fetch = savedFetch; });
  return seen;
}

test('a configured GitHub token authenticates only the repository verification requests', async (t) => {
  const seen = githubFixture(t);
  const evidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo', { token: 'ghp_fixture' });
  assert.match(evidence.text, /README_BODY_TEXT/u);
  assert.equal(seen.length, 2);
  for (const request of seen) {
    assert.equal(request.headers.authorization, 'Bearer ghp_fixture');
    assert.equal(request.url.startsWith('https://api.github.com/repos/Owner/Repo'), true);
  }
});

test('an unauthenticated GitHub read sends no authorization header', async (t) => {
  const seen = githubFixture(t);
  await fetchVerifiedPublicInput('https://github.com/Owner/Repo');
  assert.equal(seen.length, 2);
  for (const request of seen) assert.equal(Object.hasOwn(request.headers, 'authorization'), false);
});

test('presentation-only markup still yields classification text', async (t) => {
  const styled = `<html><body><div style="color:red" onclick="track()">${'STYLED_PUBLIC_TEXT '.repeat(20)}</div>`
    + '<script>var tracked = 1;</script><table><tr><td>TABLE_CELL_TEXT</td></tr></table>'
    + '<div hidden>HIDDEN_INSIDE_STYLED</div></body></html>';
  website(t, {
    '/styled': { body: styled },
    '/': { body: '<html><body><a href="/styled">styled</a></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/styled');
  assert.match(evidence.text, /STYLED_PUBLIC_TEXT/u);
  assert.match(evidence.text, /TABLE_CELL_TEXT/u);
  assert.equal(evidence.text.includes('var tracked'), false);
  assert.equal(evidence.text.includes('HIDDEN_INSIDE_STYLED'), false);
});

test('a visible link inside presentation-only markup still authorizes its path', async (t) => {
  website(t, {
    '/styled-article': { body: `<html><body><div style="color:red">${'ARTICLE_PUBLIC_TEXT '.repeat(20)}</div></body></html>` },
    '/': { body: '<html><body><nav style="display:flex"><a href="/styled-article">article</a></nav></body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/styled-article');
  assert.match(evidence.text, /ARTICLE_PUBLIC_TEXT/u);
});

test('a GitHub blob URL verifies the pinned file instead of the repository readme', async (t) => {
  const seen = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes('/contents/')) {
      return { ok: true, text: async () => JSON.stringify({
        type: 'file', encoding: 'base64', sha: 'b'.repeat(40),
        content: Buffer.from('# Feature flags\n\nBLOB_FILE_BODY\n').toString('base64'),
      }) };
    }
    return { ok: true, text: async () => JSON.stringify({ private: false, visibility: 'public', full_name: 'Owner/Repo' }) };
  };
  t.after(() => { globalThis.fetch = savedFetch; });

  const evidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo/blob/main/docs/flags.md');
  assert.match(evidence.text, /BLOB_FILE_BODY/u);
  assert.equal(evidence.provenance.kind, 'github-public-file');
  assert.equal(evidence.provenance.path, 'docs/flags.md');
  assert.equal(seen.length, 2);
  assert.match(seen[1], /\/contents\/docs\/flags\.md\?ref=main$/u);
});

test('a blob URL with a traversing path is not treated as a repository file', async (t) => {
  const savedFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('unexpected'); };
  t.after(() => { globalThis.fetch = savedFetch; });
  await assert.rejects(fetchVerifiedPublicInput('https://github.com/Owner/Repo/blob/main/../secret.md'), { code: 'public_source_unverifiable' });
  assert.equal(calls, 0);
});

test('a large public README is truncated for classification instead of rejected', async (t) => {
  const body = `# Huge\n\n${'X'.repeat(200_000)}\n`;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).endsWith('/readme')
    ? { ok: true, text: async () => JSON.stringify({ encoding: 'base64', content: Buffer.from(body).toString('base64'), sha: 'c'.repeat(40) }) }
    : { ok: true, text: async () => JSON.stringify({ private: false, visibility: 'public', full_name: 'Owner/Repo' }) });
  t.after(() => { globalThis.fetch = savedFetch; });
  const evidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo');
  assert.equal(evidence.text.length, 40_000);
});

test('an arXiv abstract URL is verified through the publisher Atom API', async (t) => {
  const seen = [];
  const entry = `<entry><id>http://arxiv.org/abs/2606.14885v1</id>
    <title>Dr-DCI: Scaling Direct Corpus Interaction</title>
    <summary>Agents pull documents into a workspace.</summary>
    <category term="cs.AI"/><category term="cs.CL"/></entry>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">${entry}</feed>`;
  const fetchImpl = async (url) => { seen.push(String(url)); return { ok: true, text: async () => atom }; };
  const evidence = await fetchVerifiedPublicInput('https://arxiv.org/abs/2606.14885', { fetchImpl });
  assert.equal(evidence.provenance.kind, 'arxiv-abstract');
  assert.equal(evidence.provenance.id, '2606.14885');
  assert.match(evidence.text, /Direct Corpus Interaction/u);
  assert.match(evidence.text, /Categories: cs\.AI, cs\.CL/u);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^https:\/\/export\.arxiv\.org\/api\/query\?id_list=2606\.14885$/u);
});

test('arXiv verification rejects an abstract whose identifier does not match the request', async (t) => {
  const atom = '<feed><entry><id>http://arxiv.org/abs/9999.99999v1</id><title>T</title><summary>S</summary></entry></feed>';
  const seen = [];
  const fetchImpl = async (url) => { seen.push(String(url)); return { ok: true, text: async () => atom }; };
  await assert.rejects(fetchVerifiedPublicInput('https://arxiv.org/abs/2606.14885', { fetchImpl }), { code: 'public_source_unverifiable' });
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^https:\/\/export\.arxiv\.org\/api\/query\?id_list=2606\.14885$/u);
});

test('an oversized root page falls back to the publisher description', async (t) => {
  const filler = 'X'.repeat(1_100_000);
  website(t, {
    '/': { body: `<html><head><meta name="description" content="BIG_PAGE_DESCRIPTION"></head><body>${filler}</body></html>` },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.equal(evidence.text, 'BIG_PAGE_DESCRIPTION');
  assert.equal(evidence.provenance.truncated, true);
});

test('an oversized page without a description stays unavailable', async (t) => {
  const filler = 'X'.repeat(1_100_000);
  website(t, {
    '/': { body: `<html><head></head><body>${filler}</body></html>` },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code: 'public_source_too_large' });
});

test('a note that opts in may read a stylesheet page while hidden containers stay excluded', async (t) => {
  const body = `<html><head><link rel="stylesheet" href="/site.css"></head><body>`
    + `<div class="hero" style="display:flex">${'RELAXED_PUBLIC_TEXT '.repeat(20)}</div>`
    + '<div hidden>HIDDEN_STILL_EXCLUDED</div></body></html>';
  website(t, {
    '/': { body: '<html><body><a href="/styled">article</a></body></html>' },
    '/styled': { body },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/styled'), { code: 'public_source_unverifiable' });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/styled', { relaxed: true });
  assert.match(evidence.text, /RELAXED_PUBLIC_TEXT/u);
  assert.equal(evidence.text.includes('HIDDEN_STILL_EXCLUDED'), false);
  assert.equal(evidence.provenance.relaxed, true);
});

test('relaxed discovery needs robots permission and still refuses a disallowed path', async (t) => {
  website(t, {
    '/': { body: '<html><body><a href="/other">other</a></body></html>' },
    '/walkthrough': { body: '<html><body>WALKTHROUGH_TEXT</body></html>' },
    '/private': { body: '<html><body>PRIVATE_TEXT</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\nDisallow: /private\n' },
  });
  const allowed = await fetchVerifiedPublicInput('https://public.example.com/walkthrough', { relaxed: true });
  assert.match(allowed.text, /WALKTHROUGH_TEXT/u);
  assert.equal(allowed.provenance.discovery, 'robots-allow');
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/private', { relaxed: true }), { code: 'public_source_unverifiable' });
});

test('a relaxed note reads a path whose site root moved to another host', async (t) => {
  website(t, {
    '/': { status: 302, headers: { location: 'https://www.example.com/product' }, body: '' },
    '/product': { body: '<html><body>PRODUCT_PAGE</body></html>' },
    '/docs/sub-agents': { body: `<html><body><div style="color:red">${'DOCS_BODY_TEXT '.repeat(20)}</div></body></html>` },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://code.claude.com/docs/sub-agents', { relaxed: true });
  assert.match(evidence.text, /DOCS_BODY_TEXT/u);
  assert.equal(evidence.provenance.discovery, 'robots-allow');
});

test('the same moved root stays blocked when robots refuses the path', async (t) => {
  website(t, {
    '/': { status: 302, headers: { location: 'https://www.example.com/product' }, body: '' },
    '/product': { body: '<html><body>PRODUCT_PAGE</body></html>' },
    '/docs/private': { body: '<html><body>PRIVATE_DOCS</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /docs/private\n' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://code.claude.com/docs/private', { relaxed: true }), { code: 'public_source_unverifiable' });
});

for (const [encoding, compress] of [['gzip', gzipSync], ['br', brotliCompressSync]]) {
  test(`a server that answers ${encoding} despite the identity request is still read`, async (t) => {
    const headers = { 'content-encoding': encoding };
    website(t, {
      '/': { headers, body: compress('<html><body><a href="/article">Article</a></body></html>') },
      '/robots.txt': { type: 'text/plain', headers, body: compress('User-agent: *\nAllow: /\nDisallow: /private\n') },
      '/article': { headers, body: compress('<html><body>압축된 공개 본문</body></html>') },
      '/private': { headers, body: compress('<html><body>PRIVATE_TEXT</body></html>') },
    });
    assert.match((await fetchVerifiedPublicInput('https://public.example.com/article')).text, /압축된 공개 본문/u);
    await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/private', { relaxed: true }), { code: 'public_source_unverifiable' });
  });
}

test('corrupt, unknown, and oversized compressed responses are held', async (t) => {
  const home = gzipSync('<html><body>PUBLIC_TEXT</body></html>');
  for (const [name, headers, body, code] of [
    ['corrupt', { 'content-encoding': 'gzip' }, 'not gzip', 'public_source_unverifiable'],
    ['cut off', { 'content-encoding': 'gzip' }, home.subarray(0, home.length - 12), 'public_source_unverifiable'],
    ['unknown', { 'content-encoding': 'zstd' }, home, 'public_source_unverifiable'],
    ['stacked', { 'content-encoding': 'gzip, gzip' }, gzipSync(home), 'public_source_unverifiable'],
    ['bomb', { 'content-encoding': 'gzip' }, gzipSync(Buffer.alloc(50_000_000, 'X')), 'public_source_too_large'],
  ]) {
    await t.test(name, async (t) => {
      website(t, { '/': { headers, body }, '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' } });
      await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code });
    });
  }
});

test('a web page served in place of robots.txt means no rules, not a refusal', async (t) => {
  const app = '<!DOCTYPE html>\n<html><body>PUBLIC_APP <a href="/listed">listed</a></body></html>';
  website(t, {
    '/': { body: app },
    '/robots.txt': { body: app },
    '/listed': { body: '<html><body>LISTED_TEXT</body></html>' },
    '/unlisted': { body: '<html><body>UNLISTED_TEXT</body></html>' },
  });
  assert.match((await fetchVerifiedPublicInput('https://public.example.com/')).text, /PUBLIC_APP/u);
  assert.match((await fetchVerifiedPublicInput('https://public.example.com/listed')).text, /LISTED_TEXT/u);
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/unlisted'), { code: 'public_source_unverifiable' });
});

test('rules are still obeyed when robots.txt is mislabelled as HTML', async (t) => {
  website(t, {
    '/': { body: '<html><body><a href="/private">private</a></body></html>' },
    '/robots.txt': { body: 'User-agent: *\nDisallow: /private\n' },
    '/private': { body: '<html><body>PRIVATE_TEXT</body></html>' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/private'), { code: 'public_source_unverifiable' });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/private', { relaxed: true }), { code: 'public_source_unverifiable' });
});

test('robots.txt of any other type is still held', async (t) => {
  website(t, {
    '/': { body: '<html><body>PUBLIC_TEXT</body></html>' },
    '/robots.txt': { type: 'application/json', body: '{}' },
  });
  await assert.rejects(fetchVerifiedPublicInput('https://public.example.com/'), { code: 'public_source_unverifiable' });
});

test('robotsAllows follows RFC 9309 user-agent groups, longest match, wildcards, and end anchors', () => {
  const otherBotBlock = [
    '# comment',
    'User-agent: Bytespider',
    'User-agent: CCBot',
    'User-agent: GPTBot',
    'User-agent: SemrushBot',
    'Disallow: /',
    '',
    'User-agent: *',
    'Allow: /',
  ].join('\n');
  assert.equal(robotsAllows(otherBotBlock, '/article'), true);

  assert.equal(robotsAllows('User-agent: *\nDisallow: /\n', '/article'), false);
  assert.equal(robotsAllows('User-agent: obsidian\nAllow: /\nUser-agent: *\nDisallow: /\n', '/article'), false);
  assert.equal(robotsAllows(`User-agent: *\nDisallow: /${'*'.repeat(100)}blocked$\n`, `/${'a'.repeat(100)}open`), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /a***blocked$\n', '/abcblocked'), false);

  const specificOverridesWildcard = [
    'User-agent: ObsidianAutomation',
    'Allow: /',
    '',
    'User-agent: *',
    'Disallow: /',
  ].join('\n');
  assert.equal(robotsAllows(specificOverridesWildcard, '/article'), true);

  const specificDisallow = [
    'User-agent: obsidianautomation/1.0',
    'Disallow: /secret',
    '',
    'User-agent: *',
    'Allow: /',
  ].join('\n');
  assert.equal(robotsAllows(specificDisallow, '/secret/note'), false);
  assert.equal(robotsAllows(specificDisallow, '/public'), true);

  const specificityAndAnchor = [
    'User-agent: *',
    'Disallow: /docs',
    'Allow: /docs/public',
    'Disallow: /*.pdf$',
    'Allow: /a',
    'Disallow: /a',
  ].join('\n');
  assert.equal(robotsAllows(specificityAndAnchor, '/docs/private'), false);
  assert.equal(robotsAllows(specificityAndAnchor, '/docs/public/intro'), true);
  assert.equal(robotsAllows(specificityAndAnchor, '/docs/public/paper.pdf'), true);
  assert.equal(robotsAllows(specificityAndAnchor, '/files/paper.pdf'), false);
  assert.equal(robotsAllows(specificityAndAnchor, '/files/paper.pdf2'), true);
  assert.equal(robotsAllows(specificityAndAnchor, '/a'), true);
});

test('fetchVerifiedPublicInput allows site when robots.txt blocks unrelated bots but allows wildcard', async (t) => {
  website(t, {
    '/': { body: '<html><body>PUBLIC_AFTER_ROBOTS</body></html>' },
    '/robots.txt': { type: 'text/plain', body: 'User-agent: Bytespider\nDisallow: /\n\nUser-agent: *\nAllow: /\n' },
  });
  const evidence = await fetchVerifiedPublicInput('https://public.example.com/');
  assert.equal(evidence.text, 'PUBLIC_AFTER_ROBOTS');
});

test('GitHub tree URL prefers subpath README and falls back to repo README plus description', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith('/contents/packages/core/README.md?ref=main')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          type: 'file',
          encoding: 'base64',
          sha: 'd'.repeat(40),
          content: Buffer.from('# Core Package\n\nSUBTREE_README_BODY\n').toString('base64'),
        }),
      };
    }
    if (String(url).includes('/contents/missing/README.md')) {
      return { ok: false, text: async () => '' };
    }
    if (String(url).endsWith('/readme')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          encoding: 'base64',
          sha: 'e'.repeat(40),
          content: Buffer.from('# Root\n\nROOT_FALLBACK_README\n').toString('base64'),
        }),
      };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({
        private: false,
        visibility: 'public',
        full_name: 'Owner/Repo',
        description: 'REPO_DESCRIPTION_TEXT',
      }),
    };
  };

  const subEvidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo/tree/main/packages/core', { fetchImpl });
  assert.equal(subEvidence.provenance.kind, 'github-public-tree');
  assert.equal(subEvidence.provenance.path, 'packages/core');
  assert.match(subEvidence.text, /SUBTREE_README_BODY/u);

  const fallbackEvidence = await fetchVerifiedPublicInput('https://github.com/Owner/Repo/tree/main/missing', { fetchImpl });
  assert.equal(fallbackEvidence.provenance.kind, 'github-public-tree');
  assert.match(fallbackEvidence.text, /REPO_DESCRIPTION_TEXT/u);
  assert.match(fallbackEvidence.text, /ROOT_FALLBACK_README/u);
});

test('GitHub release URL verifies release metadata and falls back to repo README when release body is empty', async () => {
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.endsWith('/releases/tags/v1.2.0')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          name: 'Release 1.2',
          tag_name: 'v1.2.0',
          body: 'RELEASE_NOTES_BODY',
        }),
      };
    }
    if (target.endsWith('/releases/tags/v1.0.0')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          name: 'Release 1.0',
          tag_name: 'v1.0.0',
          body: '   ',
        }),
      };
    }
    if (target.endsWith('/readme')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          encoding: 'base64',
          sha: 'f'.repeat(40),
          content: Buffer.from('# Repo\n\nREADME_FALLBACK_FOR_RELEASE\n').toString('base64'),
        }),
      };
    }
    return {
      ok: true,
      text: async () => JSON.stringify({
        private: false,
        visibility: 'public',
        full_name: 'Owner/Repo',
        description: 'PUBLIC_REPO_DESC',
      }),
    };
  };

  const withBody = await fetchVerifiedPublicInput('https://github.com/Owner/Repo/releases/tag/v1.2.0', { fetchImpl });
  assert.equal(withBody.provenance.kind, 'github-public-release');
  assert.equal(withBody.provenance.tag, 'v1.2.0');
  assert.match(withBody.text, /Owner\/Repo/u);
  assert.match(withBody.text, /PUBLIC_REPO_DESC/u);
  assert.match(withBody.text, /Release 1\.2/u);
  assert.match(withBody.text, /RELEASE_NOTES_BODY/u);

  const emptyBody = await fetchVerifiedPublicInput('https://github.com/Owner/Repo/releases/tag/v1.0.0', { fetchImpl });
  assert.equal(emptyBody.provenance.kind, 'github-public-release');
  assert.match(emptyBody.text, /README_FALLBACK_FOR_RELEASE/u);
});

test('arxiv.org/html and huggingface.co/papers verify through the arXiv Atom API', async () => {
  const seen = [];
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2606.14885v1</id>
    <title>Unified Paper Title</title><summary>Unified Paper Summary</summary><category term="cs.LG"/></entry></feed>`;
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return { ok: true, text: async () => atom };
  };

  const htmlEvidence = await fetchVerifiedPublicInput('https://arxiv.org/html/2606.14885v1', { fetchImpl });
  assert.equal(htmlEvidence.provenance.kind, 'arxiv-abstract');
  assert.equal(htmlEvidence.provenance.id, '2606.14885v1');
  assert.match(htmlEvidence.text, /Unified Paper Title/u);

  const hfEvidence = await fetchVerifiedPublicInput('https://huggingface.co/papers/2606.14885', { fetchImpl });
  assert.equal(hfEvidence.provenance.kind, 'arxiv-abstract');
  assert.equal(hfEvidence.provenance.id, '2606.14885');
  assert.match(hfEvidence.text, /Unified Paper Summary/u);
  assert.deepEqual(seen, [
    'https://export.arxiv.org/api/query?id_list=2606.14885v1',
    'https://export.arxiv.org/api/query?id_list=2606.14885',
  ]);
});

test('YouTube URLs queue cleanly and verify through oEmbed while non-YouTube query URLs remain rejected', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'youtube-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const stateRoot = path.join(root, 'state');
  const config = { ...defaultConfig({ home: root }), vault_path: vault, local_only_folders: [] };
  await mkdir(path.join(vault, '00 수집함'), { recursive: true });

  const youtubeUrls = [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12',
    'https://youtu.be/dQw4w9WgXcQ?si=share123',
    'https://youtube.com/shorts/dQw4w9WgXcQ',
    'https://youtube.com/live/dQw4w9WgXcQ',
  ];

  for (let i = 0; i < youtubeUrls.length; i++) {
    const source = youtubeUrls[i];
    assert.equal(isQueueablePublicSource(source), true);
    const relativePath = `00 수집함/yt-${i}.md`;
    const text = `---\nsource: ${source}\ncreated: 2025-01-01\n---\nLOCAL_NOTE\n`;
    await writeFile(path.join(vault, relativePath), text);
    assert.equal((await queuePublicInput({ config, stateRoot, relativePath, source, text }))?.version, 3);
    const queued = await readPublicInput({ config, stateRoot, relativePath });
    assert.equal(queued?.source, source);
  }

  assert.equal(publicWebsiteUrl('https://public.example.com/?token=secret'), null);
  assert.equal(isQueueablePublicSource('https://public.example.com/?token=secret'), false);
  const badPath = '00 수집함/bad-query.md';
  const badText = '---\nsource: https://public.example.com/?token=secret\n---\nLOCAL\n';
  await writeFile(path.join(vault, badPath), badText);
  assert.equal(await queuePublicInput({
    config,
    stateRoot,
    relativePath: badPath,
    source: 'https://public.example.com/?token=secret',
    text: badText,
  }), null);

  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), redirect: options.redirect });
    return {
      ok: true,
      text: async () => JSON.stringify({ title: 'Test Video Title', author_name: 'Test Channel' }),
    };
  };

  for (const source of youtubeUrls) {
    const evidence = await fetchVerifiedPublicInput(source, { fetchImpl });
    assert.equal(evidence.provenance.kind, 'youtube-oembed');
    assert.equal(evidence.provenance.video_id, 'dQw4w9WgXcQ');
    assert.equal(
      evidence.text,
      'YouTube Video: Test Video Title\nChannel: Test Channel\nURL: https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    const messages = publicClassificationMessages(evidence, []);
    assert.equal(messages.length, 2);
  }
  assert.equal(seen.length, youtubeUrls.length);
  for (const call of seen) {
    assert.equal(
      call.url,
      'https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ&format=json',
    );
    assert.equal(call.redirect, 'error');
  }

  await assert.rejects(
    fetchVerifiedPublicInput('https://youtu.be/dQw4w9WgXcQ', {
      fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ title: 'No Author' }) }),
    }),
    { code: 'public_source_unverifiable' },
  );
});
