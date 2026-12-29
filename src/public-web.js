import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const fail = (code) => Object.assign(new Error(code), { code });
const MAX_BYTES = 1_000_000;

// Only ordinary, credential-free HTTPS URLs can be considered for anonymous fetching.
// Query strings and fragments may carry bearer tokens and are deliberately not used.
export function publicWebsiteUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || net.isIP(host.replace(/^\[|\]$/gu, '')) || !host.includes('.')
    || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/u.test(host)) return null;
  return url;
}

// A tiny public-suffix list is enough to recognise that a redirect only moved between
// hosts of the same publisher; anything unknown falls back to the last two labels.
const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'or.jp', 'ne.jp', 'co.kr', 'or.kr', 'com.au', 'net.au',
  'org.au', 'com.br', 'com.cn', 'com.tw', 'co.in', 'co.nz', 'com.mx', 'com.sg', 'com.tr', 'co.za',
  'github.io', 'vercel.app', 'pages.dev', 'workers.dev', 'netlify.app', 'herokuapp.com', 'blogspot.com',
]);

function registrableDomain(hostname) {
  const labels = hostname.toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return MULTI_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

function publicAddress(address) {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

// Some CDN edges answer with a compressed body even though the request asks for identity.
const DECODERS = new Map([['gzip', gunzipSync], ['br', brotliDecompressSync]]);

function decodeContent(response) {
  const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return response.body;
  const decode = DECODERS.get(encoding);
  if (!decode) throw fail('public_source_unverifiable');
  if (response.truncated) throw fail('public_source_too_large');
  try {
    return decode(response.body, { maxOutputLength: MAX_BYTES });
  } catch (error) {
    throw fail(error.code === 'ERR_BUFFER_TOO_LARGE' ? 'public_source_too_large' : 'public_source_unverifiable');
  }
}

async function request(url, { requestImpl, lookupImpl } = {}) {
  const lookupFn = lookupImpl ?? dns.lookup;
  const requestFn = requestImpl ?? https.request;
  let addresses;
  try { addresses = await lookupFn(url.hostname, { all: true, family: 4 }); } catch { throw fail('public_source_unavailable'); }
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw fail('public_source_unverifiable');
  const address = addresses[0].address;
  return new Promise((resolve, reject) => {
    const req = requestFn(url, {
      method: 'GET', family: 4, autoSelectFamily: false,
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      headers: { accept: 'text/html, text/plain;q=0.8', 'accept-encoding': 'identity', 'user-agent': 'ObsidianAutomation/1.0' },
      timeout: 20000,
    }, (res) => {
      const length = Number(res.headers['content-length']);
      if (Number.isFinite(length) && length > MAX_BYTES) { res.destroy(); reject(fail('public_source_too_large')); return; }
      const chunks = [];
      let size = 0, truncated = false;
      res.on('data', (chunk) => {
        if (truncated) return;
        const remaining = MAX_BYTES - size;
        if (chunk.length > remaining) {
          // Keep what fits and let the caller fall back to publisher-supplied metadata;
          // a truncated body is still enough to read the document head.
          chunks.push(chunk.subarray(0, remaining));
          size = MAX_BYTES;
          truncated = true;
          res.destroy();
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      res.on('error', () => reject(fail('public_source_unavailable')));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated }));
      res.on('close', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => reject(fail('public_source_unavailable')));
    req.end();
  });
}

async function get(value, { sameOrigin = false, samePath = false, relatedOrigin = false, requestImpl, lookupImpl } = {}) {
  let url = publicWebsiteUrl(value);
  if (!url) throw fail('public_source_unverifiable');
  const origin = url.origin, pathname = url.pathname.replace(/\/$/u, '');
  const domain = registrableDomain(url.hostname);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await request(url, { requestImpl, lookupImpl });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirects === 3 || typeof response.headers.location !== 'string') throw fail('public_source_unverifiable');
      try { url = publicWebsiteUrl(new URL(response.headers.location, url)); } catch { url = null; }
      // A relaxed note may follow a redirect between hosts of the same publisher
      // (code.claude.com -> www.claude.com) but never to an unrelated domain.
      const sameDestination = relatedOrigin && registrableDomain(url.hostname) === domain;
      if (!url || (sameOrigin && url.origin !== origin && !sameDestination)
        || (samePath && url.pathname.replace(/\/$/u, '') !== pathname)) throw fail('public_source_unverifiable');
      continue;
    }
    const bytes = decodeContent(response);
    let body;
    try {
      // A truncated capture can end mid-character; replacement characters are fine here
      // because only the document head is used.
      body = response.truncated
        ? new TextDecoder('utf-8').decode(bytes)
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { throw fail('public_source_unverifiable'); }
    return { ...response, url, body };
  }
  throw fail('public_source_unverifiable');
}

function parseRobotsGroups(body) {
  const groups = [];
  let current = null;
  for (const rawLine of body.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!current || current.hasDirective) {
        current = { agents: [], rules: [], hasDirective: false };
        groups.push(current);
      }
      if (value) current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      current.hasDirective = true;
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
    } else if (field !== 'sitemap') {
      current.hasDirective = true;
    }
  }
  return groups;
}

function robotsPatternMatches(pattern, pathname) {
  const anchored = pattern.endsWith('$');
  const core = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = core.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*+/gu, '.*');
  return new RegExp(`^${escaped}${anchored ? '$' : ''}`, 'u').test(pathname);
}

export function robotsAllows(body, pathname) {
  const groups = parseRobotsGroups(body);
  const specific = groups.filter((group) => group.agents.some((agent) => agent === 'obsidianautomation' || agent === 'obsidianautomation/1.0'));
  const selected = specific.length ? specific : groups.filter((group) => group.agents.includes('*'));
  if (!selected.length) return true;

  let bestLength = -1;
  let allowed = true;
  for (const group of selected) {
    for (const rule of group.rules) {
      if (!robotsPatternMatches(rule.pattern, pathname)) continue;
      const length = rule.pattern.length;
      if (length > bestLength || (length === bestLength && rule.allow)) {
        bestLength = length;
        allowed = rule.allow;
      }
    }
  }
  return allowed;
}

// Single-page apps answer every unknown path, robots.txt included, with their HTML shell.
// That page carries no rules, so it reads as an absent file; rules inside a mislabelled
// robots.txt are still parsed and obeyed.
function robotsPermit(robots, pathname) {
  if (robots.status === 404 || robots.status === 410) return true;
  return robots.status === 200
    && /^text\/(?:plain|html)(?:\s*;|$)/iu.test(robots.headers['content-type'] ?? '')
    && robotsAllows(robots.body, pathname);
}

const duplicateAttribute = Symbol('duplicate attribute');

function attributes(tag) {
  const result = new Map();
  const rest = tag.replace(/^<\s*\/?\s*[^\s/>]+/u, '');
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  for (const match of rest.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    if (result.has(name)) result.set(duplicateAttribute, true);
    else result.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return result;
}

function tags(html) {
  const result = [];
  for (let i = 0; i < html.length;) {
    const start = html.indexOf('<', i);
    if (start < 0) break;
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      if (end < 0) throw fail('public_source_unverifiable');
      result.push({ start, end: end + 3, name: '!', closing: false, attrs: new Map() }); i = end + 3; continue;
    }
    let end = start + 1, quote = '';
    for (; end < html.length; end++) {
      const c = html[end];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (end === html.length) throw fail('public_source_unverifiable');
    const raw = html.slice(start, end + 1);
    const match = /^<\s*(\/?)\s*([a-z][a-z0-9:-]*)/iu.exec(raw);
    const name = match?.[2].toLowerCase() ?? '!';
    result.push({ start, end: end + 1, name, closing: Boolean(match?.[1]), attrs: attributes(raw), selfClosing: /\/\s*>$/u.test(raw) });
    i = end + 1;
    if (['script', 'style', 'textarea', 'title'].includes(name) && !match?.[1]) {
      const close = new RegExp(`<\\/\\s*${name}\\s*>`, 'igu');
      close.lastIndex = i;
      const found = close.exec(html);
      if (!found) throw fail('public_source_unverifiable');
      result.push({ start: found.index, end: close.lastIndex, name, closing: true, attrs: new Map() });
      i = close.lastIndex;
    }
  }
  return result;
}

const excluded = new Set(['head', 'title', 'script', 'style', 'template', 'noscript', 'form', 'textarea', 'select', 'datalist', 'iframe', 'svg', 'canvas', 'object', 'audio', 'video']);
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function hiddenTag(tag) {
  const attrs = tag.attrs;
  return excluded.has(tag.name) || attrs.has('hidden') || attrs.has('popover')
    || (tag.name === 'dialog' && !attrs.has('open')) || attrs.get('aria-hidden')?.toLowerCase() === 'true'
    || /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(attrs.get('style') ?? '');
}

function presentationUnresolved(parsed) {
  return parsed.some((tag) => !tag.closing && (
    tag.name === 'style' || tag.name === 'script' || tag.attrs.has('style') || tag.attrs.has(duplicateAttribute)
    || ['iframe', 'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'table'].includes(tag.name)
    || (tag.name === 'details' && tag.attrs.has('name'))
    || (tag.name === 'link' && /(?:^|\s)stylesheet(?:\s|$)/iu.test(tag.attrs.get('rel') ?? ''))
    || [...tag.attrs.keys()].some((key) => typeof key === 'string' && key.startsWith('on'))
  ));
}

// Project only explicitly nested static markup; ambiguous markup uses fallback.
function staticProjection(html, parsed) {
  if (presentationUnresolved(parsed)) return { text: '', links: [] };
  if (parsed.some((tag) => !tag.closing && (tag.name === 'html' || tag.name === 'body') && hiddenTag(tag))) return { text: '', links: [] };
  const stack = [], links = [];
  let insideBody = false, sawBody = false, endedBody = false, position = 0, text = '';
  const blocked = () => stack.some((item, index) => item.hidden
    || (item.closedDetails && !stack[index + 1]?.summary));
  for (const tag of parsed) {
    if (insideBody && !blocked()) text += ` ${html.slice(position, tag.start)}`;
    position = tag.end;
    if (tag.name === 'body') {
      if (!tag.closing && !sawBody) { insideBody = true; sawBody = true; continue; }
      if (tag.closing && insideBody && stack.length === 0) { insideBody = false; endedBody = true; continue; }
      return { text: '', links: [] };
    }
    if (!insideBody || tag.name === '!') continue;
    if (tag.closing) {
      if (!stack.length || stack.at(-1).name !== tag.name) return { text: '', links: [] };
      stack.pop();
      continue;
    }
    if (tag.selfClosing && !voidTags.has(tag.name)) return { text: '', links: [] };
    const parent = stack.at(-1);
    if ((tag.name === 'a' && stack.some((item) => item.name === 'a'))
      || (parent?.name === 'p' && /^(?:address|article|aside|blockquote|div|dl|fieldset|footer|form|h[1-6]|header|hr|menu|nav|ol|p|pre|section|table|ul)$/u.test(tag.name))) return { text: '', links: [] };
    let summary = false;
    if (parent?.name === 'details' && tag.name === 'summary' && !parent.seenSummary) {
      parent.seenSummary = true;
      summary = true;
    }
    const hidden = hiddenTag(tag) || stack.some((item, index) => item.hidden
      || (item.closedDetails && !stack[index + 1]?.summary && !(index === stack.length - 1 && summary)));
    if (tag.name === 'a' && !hidden && tag.attrs.has('href')) links.push(tag.attrs.get('href'));
    if (!voidTags.has(tag.name)) stack.push({
      name: tag.name, hidden, summary, closedDetails: tag.name === 'details' && !tag.attrs.has('open'), seenSummary: false,
    });
  }
  if (!sawBody || !endedBody || stack.length) return { text: '', links: [] };
  return { text, links };
}

// Class-based visibility is undecidable from markup alone, so a page that carries
// a stylesheet never gets the tolerant projection.
function stylesheetPresent(parsed) {
  return parsed.some((tag) => !tag.closing && (tag.name === 'style'
    || (tag.name === 'link' && /(?:^|\s)stylesheet(?:\s|$)/iu.test(tag.attrs.get('rel') ?? ''))));
}

// A hidden document root withholds the whole document, whatever the inner markup says.
function hiddenRoot(parsed) {
  return parsed.some((tag) => !tag.closing && (tag.name === 'html' || tag.name === 'body') && hiddenTag(tag));
}

// `relaxed` lets an explicitly opted-in note read a stylesheet page; a hidden document root
// still withholds the whole document either way.
const looseEligible = (parsed, relaxed = false) => (relaxed || !stylesheetPresent(parsed)) && !hiddenRoot(parsed);

function looseLinks(html) {
  let projected = html;
  for (let pass = 0; pass < 2; pass++) {
    for (const pattern of hiddenBlocks) projected = projected.replace(pattern, ' ');
  }
  projected = projected.replace(nonTextBlocks, ' ');
  const links = [];
  for (const match of projected.matchAll(/<a\b[^>]*>/giu)) {
    const attrs = attributes(match[0]);
    if (attrs.has(duplicateAttribute)) continue;
    const href = attrs.get('href');
    if (href && !href.includes('&')) links.push(href);
  }
  return links;
}

function visibleLinks(html, parsed) {
  if (parsed.some((tag) => !tag.closing && tag.name === 'base' && tag.attrs.has('href'))) return [];
  const strict = staticProjection(html, parsed).links.filter((href) => !href.includes('&'));
  if (strict.length || !looseEligible(parsed)) return strict;
  // Inline presentation still hides nothing from a reader, so a visible anchor keeps
  // authorizing its path; hidden containers were removed before this scan.
  return looseLinks(html);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (whole, value) => {
    if (!value.startsWith('#')) return ENTITIES[value.toLowerCase()] ?? whole;
    const code = value[1].toLowerCase() === 'x' ? Number.parseInt(value.slice(2), 16) : Number.parseInt(value.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
  });
}

const nonTextBlocks = /<!--[\s\S]*?-->|<(script|style|noscript|template|svg|canvas|iframe|object|audio|video|head)\b[^>]*>[\s\S]*?<\/\1\s*>/giu;
const hiddenBlocks = [
  /<(details)\b(?![^>]*\bopen\b)[^>]*>[\s\S]*?<\/\1\s*>/giu,
  /<(?:div|span|section|p|li|td|th|nav|aside|header|footer|form|label|a|details)\b[^>]*?(?:\shidden\b|aria-hidden\s*=\s*["']?true|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))[^>]*>[\s\S]*?<\/(?:div|span|section|p|li|td|th|nav|aside|header|footer|form|label|a|details)\s*>/giu,
];
const blockBoundary = /<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/giu;
const LOOSE_TEXT_MINIMUM = 250;

// Inline styles, event handlers and tables make the strict projection bail out,
// but classification still needs readable prose. Hidden containers are dropped
// first, so presentation attributes cannot widen what leaves the machine.
function looseText(html) {
  let projected = html;
  for (let pass = 0; pass < 2; pass++) {
    for (const pattern of hiddenBlocks) projected = projected.replace(pattern, ' ');
  }
  projected = projected.replace(nonTextBlocks, ' ').replace(blockBoundary, '\n').replace(/<[^>]*>/gu, ' ');
  return decodeEntities(projected).replace(/\s+/gu, ' ').trim();
}

function visibleText(html, parsed, { relaxed = false } = {}) {
  let text = decodeEntities(staticProjection(html, parsed).text).replace(/\s+/gu, ' ').trim();
  if (!text && looseEligible(parsed, relaxed)) {
    const fallback = looseText(html);
    if (fallback.length >= LOOSE_TEXT_MINIMUM) text = fallback;
  }
  if (!text) {
    // A JavaScript-rendered site may have no visible server-rendered body.
    // Publisher-supplied description metadata is still an anonymous source projection.
    const descriptions = [];
    let inHead = false, templateDepth = 0;
    for (const tag of parsed) {
      if (tag.name === 'head') { inHead = !tag.closing; continue; }
      if (!inHead) continue;
      if (tag.name === 'template') { templateDepth = Math.max(0, templateDepth + (tag.closing ? -1 : 1)); continue; }
      if (!templateDepth && tag.name === 'meta' && !tag.closing
        && /^(?:description|og:description)$/iu.test(tag.attrs.get('name') ?? tag.attrs.get('property') ?? '')) {
        const content = tag.attrs.get('content')?.trim();
        if (content) descriptions.push(content);
      }
    }
    text = [...new Set(descriptions)].join(' ');
  }
  if (!text) throw fail('public_source_unverifiable');
  return text.slice(0, 40000);
}

function checkPage(page) {
  if (page.status !== 200 || !/^text\/html(?:\s*;|$)/iu.test(page.headers['content-type'] ?? '')
    || /(?:^|[,\s])(?:noindex|none)(?:$|[,\s])/iu.test(page.headers['x-robots-tag'] ?? '')
    || page.headers['www-authenticate']) throw fail('public_source_unverifiable');
  const parsed = tags(page.body);
  for (const tag of parsed) {
    if (tag.name === 'meta' && /^(?:robots|googlebot)$/iu.test(tag.attrs.get('name') ?? '') && /(?:^|[,\s])(?:noindex|none)(?:$|[,\s])/iu.test(tag.attrs.get('content') ?? '')) throw fail('public_source_unverifiable');
  }
  return parsed;
}

async function sitemapIncludes(robots, target, { requestImpl, lookupImpl } = {}) {
  const pending = [...robots.body.matchAll(/^\s*sitemap\s*:\s*(\S+)\s*$/gimu)]
    .map((match) => ({ value: match[1], depth: 0 }));
  const seen = new Set();
  while (pending.length && seen.size < 8) {
    const { value, depth } = pending.shift();
    const url = publicWebsiteUrl(value);
    if (!url || url.origin !== target.origin || seen.has(url.href)) continue;
    seen.add(url.href);
    let sitemap;
    try { sitemap = await get(url, { sameOrigin: true, samePath: true, requestImpl, lookupImpl }); } catch { continue; }
    if (sitemap.url.origin !== target.origin || sitemap.status !== 200
      || !/^(?:application|text)\/(?:xml|[^;]+\+xml)(?:\s*;|$)/iu.test(sitemap.headers['content-type'] ?? '')) continue;
    const xml = sitemap.body.replace(/<!--[\s\S]*?-->/gu, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '');
    const index = /<sitemapindex(?:\s|>)/iu.test(xml);
    const element = index ? 'sitemap' : 'url';
    if (!index && !/<urlset(?:\s|>)/iu.test(xml)) continue;
    const entries = new RegExp(`<${element}(?:\\s[^>]*)?>\\s*<loc>\\s*([^<]+)\\s*<\\/loc>`, 'giu');
    for (const match of xml.matchAll(entries)) {
      const candidate = publicWebsiteUrl(match[1].trim().replace(/&amp;/gu, '&'));
      if (!candidate || candidate.origin !== target.origin) continue;
      if (!index && candidate.href.replace(/\/$/u, '') === target.href.replace(/\/$/u, '')) return true;
      if (index && depth < 1) pending.push({ value: candidate.href, depth: depth + 1 });
    }
  }
  return false;
}

// Oversized pages cannot be parsed, but the publisher's own description is still an
// anonymous projection of the source, exactly like the JavaScript-only fallback.
function descriptionOnly(html) {
  const values = [];
  for (const match of html.matchAll(/<meta\b[^>]*>/giu)) {
    const attrs = attributes(match[0]);
    if (attrs.has(duplicateAttribute)) continue;
    const name = (attrs.get('name') ?? attrs.get('property') ?? '').toLowerCase();
    if (name !== 'description' && name !== 'og:description') continue;
    const content = attrs.get('content')?.trim();
    if (content) values.push(decodeEntities(content).replace(/\s+/gu, ' ').trim());
  }
  const text = [...new Set(values)].join(' ');
  if (!text) throw fail('public_source_too_large');
  return text.slice(0, 40000);
}

export async function fetchPublicWebsite(source, { relaxed = false, requestImpl, lookupImpl } = {}) {
  const transport = { requestImpl, lookupImpl };
  const target = publicWebsiteUrl(source);
  if (!target) throw fail('public_source_unverifiable');
  const isRoot = target.pathname === '/';
  let home = null;
  try {
    home = await get(new URL('/', target), { sameOrigin: !isRoot, samePath: true, relatedOrigin: relaxed, ...transport });
  } catch (error) {
    if (!relaxed) throw error;
  }
  if (!home) {
    // The site root moved to another host, so an opted-in note authorises the requested path
    // from that origin's own robots file instead of a root that no longer advertises it.
    const robots = await get(new URL('/robots.txt', target), { sameOrigin: true, samePath: true, ...transport });
    if (!robotsPermit(robots, target.pathname)) throw fail('public_source_unverifiable');
    const page = await get(target, { sameOrigin: true, samePath: true, relatedOrigin: relaxed, ...transport });
    const parsed = checkPage(page);
    return { text: visibleText(page.body, parsed, { relaxed }), provenance: { kind: 'anonymous-public-website', origin: page.url.origin, discovery: 'robots-allow', relaxed: true } };
  }
  if (home.truncated) {
    if (!isRoot) throw fail('public_source_too_large');
    return { text: descriptionOnly(home.body), provenance: { kind: 'anonymous-public-website', origin: home.url.origin, discovery: 'site-root', truncated: true } };
  }
  const homeTags = checkPage(home);
  const robots = await get(new URL('/robots.txt', home.url), { sameOrigin: true, samePath: true, ...transport });
  if (!robotsPermit(robots, target.pathname)) throw fail('public_source_unverifiable');
  let discovery = 'site-root';
  if (!isRoot) {
    const linked = visibleLinks(home.body, homeTags).some((href) => {
      let candidate;
      try { candidate = publicWebsiteUrl(new URL(href, home.url)); } catch { return false; }
      return candidate?.href.replace(/\/$/u, '') === target.href.replace(/\/$/u, '');
    });
    if (linked) discovery = 'site-root-link';
    else if (robots.status === 200 && await sitemapIncludes(robots, target, transport)) discovery = 'site-sitemap';
    else if (relaxed && robotsAllows(robots.body ?? '', target.pathname)) discovery = 'robots-allow';
    else throw fail('public_source_unverifiable');
  }
  const page = isRoot ? home : await get(target, { sameOrigin: true, samePath: true, relatedOrigin: relaxed, ...transport });
  const parsed = isRoot ? homeTags : checkPage(page);
  return { text: visibleText(page.body, parsed, { relaxed }), provenance: { kind: 'anonymous-public-website', origin: page.url.origin, discovery, ...(relaxed ? { relaxed: true } : {}) } };
}
