import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalSourceIdentity,
  extractArxivId,
  extractYoutubeVideoId,
  parseGithubUrl,
} from '../src/url-normalize.js';

test('extractYoutubeVideoId accepts watch, youtu.be, shorts, and live URLs and strips tracking params', () => {
  const id = 'dQw4w9WgXcQ';
  const expected = { videoId: id, canonicalUrl: `https://www.youtube.com/watch?v=${id}` };
  for (const url of [
    `https://youtube.com/watch?v=${id}`,
    `https://youtube.com/watch/?v=${id}`,
    `https://www.youtube.com/watch?v=${id}&t=42&si=abc123&feature=youtu.be`,
    `https://m.youtube.com/watch?v=${id}&list=PL123&pp=ygUI`,
    `https://youtu.be/${id}?si=sharetoken&utm_source=x`,
    `https://youtube.com/shorts/${id}?feature=share`,
    `https://www.youtube.com/shorts/${id}`,
    `https://youtube.com/live/${id}?utm_medium=social`,
  ]) {
    assert.deepEqual(extractYoutubeVideoId(url), expected, url);
  }
});

test('extractYoutubeVideoId rejects non-https, credentials, port, hash, or invalid IDs', () => {
  for (const url of [
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=10',
    'https://youtu.be/dQw4w9WgXcQ#frag',
    'https://www.youtube.com/watch?v=too_short',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=other123456',
    'https://www.youtube.com/watch//?v=dQw4w9WgXcQ',
    'https://www.youtube.com/channel/UC12345678901',
    'not a url',
  ]) {
    assert.equal(extractYoutubeVideoId(url), null, url);
  }
});

test('extractArxivId handles abs, pdf, html, and huggingface papers URLs', () => {
  assert.deepEqual(extractArxivId('https://arxiv.org/abs/2606.14885'), {
    id: '2606.14885',
    baseId: '2606.14885',
    canonicalUrl: 'https://arxiv.org/abs/2606.14885',
  });
  assert.deepEqual(extractArxivId('https://arxiv.org/pdf/2606.14885v2.pdf'), {
    id: '2606.14885v2',
    baseId: '2606.14885',
    canonicalUrl: 'https://arxiv.org/abs/2606.14885v2',
  });
  assert.deepEqual(extractArxivId('https://arxiv.org/html/2606.14885v1'), {
    id: '2606.14885v1',
    baseId: '2606.14885',
    canonicalUrl: 'https://arxiv.org/abs/2606.14885v1',
  });
  assert.deepEqual(extractArxivId('https://huggingface.co/papers/2606.14885'), {
    id: '2606.14885',
    baseId: '2606.14885',
    canonicalUrl: 'https://arxiv.org/abs/2606.14885',
  });
  for (const invalid of [
    'http://arxiv.org/abs/2606.14885',
    'https://arxiv.org/abs/2606.14885?foo=1',
    'https://arxiv.org/abs/2606.14885#sec1',
    'https://user@arxiv.org/abs/2606.14885',
    'https://arxiv.org:444/abs/2606.14885',
    'https://huggingface.co/models/2606.14885',
  ]) {
    assert.equal(extractArxivId(invalid), null, invalid);
  }
});

test('parseGithubUrl parses repo, blob, tree, and release URLs safely', () => {
  assert.deepEqual(parseGithubUrl('https://github.com/Owner/Repo.git'), {
    owner: 'Owner',
    repo: 'Repo',
    kind: 'repo',
  });
  assert.deepEqual(parseGithubUrl('https://github.com/Owner/Repo/blob/main/docs/guide.md'), {
    owner: 'Owner',
    repo: 'Repo',
    kind: 'blob',
    ref: 'main',
    filePath: 'docs/guide.md',
  });
  assert.deepEqual(parseGithubUrl('https://github.com/Owner/Repo/tree/v2.0'), {
    owner: 'Owner',
    repo: 'Repo',
    kind: 'tree',
    ref: 'v2.0',
  });
  assert.deepEqual(parseGithubUrl('https://github.com/Owner/Repo/tree/main/packages/core/'), {
    owner: 'Owner',
    repo: 'Repo',
    kind: 'tree',
    ref: 'main',
    filePath: 'packages/core',
  });
  assert.deepEqual(parseGithubUrl('https://github.com/Owner/Repo/releases/tag/v1.4.0'), {
    owner: 'Owner',
    repo: 'Repo',
    kind: 'release',
    tag: 'v1.4.0',
  });

  for (const invalid of [
    'https://github.com/-bad/Repo',
    'https://github.com/Owner/..',
    'https://github.com/Owner/Repo/blob/-ref/file.md',
    'https://github.com/Owner/Repo/blob/main/../secret.md',
    'https://github.com/Owner/Repo/tree/main/%2e%2e/secret',
    'https://github.com/Owner/Repo/tree/main//sub',
    'https://github.com/Owner/Repo/releases/tag/-v1',
    'https://github.com/Owner/Repo/releases/tag/..',
    'https://github.com/Owner/Repo?tab=readme',
    'https://github.com/Owner/Repo#readme',
    'https://github.com/Owner/Repo/issues/12',
    'http://github.com/Owner/Repo',
  ]) {
    assert.equal(parseGithubUrl(invalid), null, invalid);
  }
});

test('canonicalSourceIdentity normalizes duplicates across YouTube, arXiv, GitHub, and standard URLs', () => {
  const ytWatch = canonicalSourceIdentity('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30');
  const ytShort = canonicalSourceIdentity('https://youtu.be/dQw4w9WgXcQ?si=token');
  const ytShorts = canonicalSourceIdentity('https://youtube.com/shorts/dQw4w9WgXcQ?feature=share');
  const ytLive = canonicalSourceIdentity('https://youtube.com/live/dQw4w9WgXcQ');
  assert.equal(ytWatch, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(ytShort, ytWatch);
  assert.equal(ytShorts, ytWatch);
  assert.equal(ytLive, ytWatch);

  const axAbs = canonicalSourceIdentity('https://arxiv.org/abs/2606.14885v1');
  const axPdf = canonicalSourceIdentity('https://arxiv.org/pdf/2606.14885v2.pdf');
  const axHtml = canonicalSourceIdentity('https://arxiv.org/html/2606.14885');
  const hfPaper = canonicalSourceIdentity('https://huggingface.co/papers/2606.14885');
  assert.equal(axAbs, 'https://arxiv.org/abs/2606.14885');
  assert.equal(axPdf, axAbs);
  assert.equal(axHtml, axAbs);
  assert.equal(hfPaper, axAbs);

  assert.equal(
    canonicalSourceIdentity('https://github.com/Owner/Repo/'),
    'https://github.com/owner/repo',
  );
  assert.equal(
    canonicalSourceIdentity('http://GITHUB.COM/OWNER/repo.git#readme'),
    'https://github.com/owner/repo',
  );
  assert.equal(
    canonicalSourceIdentity('https://github.com/Owner/Repo/tree/main/src/?utm_source=x&tab=code#L10'),
    'https://github.com/owner/repo/tree/main/src?tab=code',
  );

  assert.equal(
    canonicalSourceIdentity('https://Example.COM/post?utm_campaign=spring&page=2&fbclid=1&gclid=2&si=3#comments'),
    'https://example.com/post?page=2',
  );
});
