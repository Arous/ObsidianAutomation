import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyLinkedNotes, planLinkedNotes } from '../src/linked-notes.js';
import { runCli } from '../src/cli.js';

async function fixture(t, source = 'https://example.com/first\n\n![[image.png]]\n\n1. A user-authored idea.\n') {
  const directory = await mkdtemp(path.join(tmpdir(), 'linked-notes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'vault');
  await mkdir(root);
  await writeFile(path.join(root, 'Sources.md'), source);
  await writeFile(path.join(root, 'image.png'), 'original local bytes');
  const options = { sourceUri: 'obsidian://open?vault=vault&file=Sources', vaultRoot: root, stateRoot: path.join(directory, 'state') };
  return { directory, root, options, source, plan: () => planLinkedNotes(options) };
}

async function packetFor(f, planned, { blocked = [], suffix = '' } = {}) {
  const plan = JSON.parse(await readFile(planned.planPath, 'utf8'));
  const packet = {
    schemaVersion: 1, planId: plan.planId, basisDigest: plan.basisDigest,
    evidence: plan.resources.filter(({ id }) => plan.needsVisit.includes(id)).map((resource) => ({
      id: resource.id, inputHash: resource.inputHash, status: blocked.includes(resource.id) ? 'blocked' : 'read',
      accessedAt: '2026-09-29T12:00:00Z', requestedUrl: resource.target,
      finalUrl: resource.kind === 'remote' ? resource.target : null,
      attempts: [{ url: resource.target, method: resource.kind === 'remote' ? 'read' : 'local', outcome: blocked.includes(resource.id) ? 'Access denied' : 'Read actual content' }],
      content: blocked.includes(resource.id) ? '' : `Content for ${resource.id}${suffix}`,
      citations: blocked.includes(resource.id) ? [] : [{ id: 'q1', text: `Content for ${resource.id}` }],
      reason: blocked.includes(resource.id) ? 'Access denied' : '',
    })),
    analyses: plan.resources.filter(({ id }) => plan.needsAnalysis.includes(id)).map((resource) => ({
      id: resource.id, inputHash: resource.inputHash, title: resource.id,
      categoryIds: blocked.includes(resource.id) ? [] : ['business'], summary: blocked.includes(resource.id) ? 'Unavailable' : 'Source-supported analysis',
      findings: blocked.includes(resource.id) ? [] : [{ text: 'Supported claim', citationIds: ['q1'] }],
      application: '', limitations: blocked.includes(resource.id) ? 'Access denied' : '',
    })),
    categories: [{ id: 'business', label: '사업' }],
    outputs: [
      { path: 'Index.md', kind: 'markdown', content: `# Analysis${suffix}\n\n![[Sources - 분석/diagrams/map.svg]]\n` },
      { path: 'diagrams/map.svg', kind: 'svg', content: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="5" y="50">${plan.resources.length}</text></svg>` },
      { path: 'diagrams/map.html', kind: 'html', content: '<!doctype html><html><head><style>body {color: black}</style></head><body><svg><text>Diagram</text></svg></body></html>' },
    ],
  };
  for (const output of packet.outputs) output.unchangedReason = 'Reviewed smoke fixture: this output intentionally depicts only the unchanged count or fixed navigation.';
  const packetPath = path.join(f.directory, `packet-${plan.planId}.json`);
  await writeFile(packetPath, JSON.stringify(packet));
  return { plan, packet, packetPath, save: () => writeFile(packetPath, JSON.stringify(packet)), apply: (dryRun = false) => applyLinkedNotes({ planPath: planned.planPath, packetPath, dryRun }) };
}

test('full refresh preserves the original, no-op reruns write nothing, and additions retain manual notes', async (t) => {
  const f = await fixture(t);
  const first = await f.plan();
  assert.equal(first.resources.length, 3);
  const packet = await packetFor(f, first);
  const preview = await packet.apply(true);
  assert.equal(preview.changedTargets.length, 4);
  await assert.rejects(stat(path.join(f.root, 'Sources - 분석')), { code: 'ENOENT' });
  const applied = await packet.apply();
  assert.equal(applied.status, 'applied');
  assert.equal(await readFile(path.join(f.root, 'Sources.md'), 'utf8'), f.source);
  const target = path.join(f.root, 'Sources - 분석/Index.md');
  await appendFile(target, 'My personal annotation stays here.\n');
  const before = await readFile(target, 'utf8');
  const manifest = path.join(applied.jobDir, 'manifest.json');
  const manifestTime = (await stat(manifest)).mtimeMs;
  const targetTime = (await stat(target)).mtimeMs;
  const unchanged = await f.plan();
  assert.equal(unchanged.status, 'unchanged');
  assert.equal((await stat(manifest)).mtimeMs, manifestTime);
  assert.equal((await stat(target)).mtimeMs, targetTime);
  assert.equal(await readFile(target, 'utf8'), before);
  await appendFile(path.join(f.root, 'Sources.md'), '\nhttps://example.com/second\n');
  const next = await f.plan();
  assert.equal(next.needsVisit.length, 1);
  assert.equal(next.resources.find(({ target: value }) => value === 'https://example.com/first').id, first.resources[0].id);
  const nextPacket = await packetFor(f, next, { suffix: ' updated' });
  await nextPacket.apply();
  assert.match(await readFile(target, 'utf8'), /My personal annotation stays here\./u);
  assert.match(await readFile(path.join(f.root, 'Sources - 분석/diagrams/map.svg'), 'utf8'), />4</u);
  assert.equal(await readFile(path.join(f.root, 'Sources.md'), 'utf8'), `${f.source}\nhttps://example.com/second\n`);
});

test('changed local bytes are reanalyzed even when source is unchanged; remote refresh is explicit', async (t) => {
  const f = await fixture(t);
  await (await packetFor(f, await f.plan())).apply();
  await writeFile(path.join(f.root, 'image.png'), 'edited local bytes');
  const localChange = await f.plan();
  assert.deepEqual(localChange.needsVisit, [localChange.resources.find(({ kind }) => kind === 'local').id]);
  await (await packetFor(f, localChange)).apply();
  const remote = await planLinkedNotes({ ...f.options, refreshRemote: true });
  assert.deepEqual(remote.needsVisit, [remote.resources.find(({ kind }) => kind === 'remote').id]);
  const packet = await packetFor(f, remote, { blocked: remote.needsVisit });
  const result = await packet.apply();
  assert.equal(result.coverage.blocked, 1);
  const manifest = JSON.parse(await readFile(path.join(result.jobDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.resources[remote.needsVisit[0]].analysis.findings, []);
  assert.match(await readFile(path.join(f.root, 'Sources - 분석/99 출처 점검.md'), 'utf8'), /blocked/u);
  assert.equal((await f.plan()).status, 'unchanged');
});

test('duplicate normalized links retain occurrences and IDs do not depend on source line numbers', async (t) => {
  const f = await fixture(t, 'https://EXAMPLE.com:443/a\nhttps://example.com/a\n');
  const first = await f.plan();
  assert.equal(first.resources.length, 1);
  assert.equal(first.resources[0].occurrences.length, 2);
  await (await packetFor(f, first)).apply();
  await writeFile(path.join(f.root, 'Sources.md'), '\n\nhttps://EXAMPLE.com:443/a\nhttps://example.com/a\n');
  const moved = await f.plan();
  assert.equal(moved.resources[0].id, first.resources[0].id);
  assert.deepEqual(moved.needsVisit, []);
  assert.deepEqual(moved.needsAnalysis, []);
});

test('missing evidence and unsupported findings cannot be committed', async (t) => {
  const f = await fixture(t);
  const packet = await packetFor(f, await f.plan());
  const removed = packet.packet.evidence.pop();
  await packet.save();
  await assert.rejects(packet.apply(), { code: 'incomplete_coverage' });
  packet.packet.evidence.push(removed);
  packet.packet.analyses[0].findings[0].citationIds = ['invented'];
  await packet.save();
  await assert.rejects(packet.apply(), { code: 'unsupported_finding' });
  await assert.rejects(stat(path.join(f.root, 'Sources - 분석')), { code: 'ENOENT' });
});

test('source or output changes during analysis abort before any write', async (t) => {
  const f = await fixture(t);
  const stale = await packetFor(f, await f.plan());
  await appendFile(path.join(f.root, 'Sources.md'), '\nUser edited source.\n');
  await assert.rejects(stale.apply(), { code: 'stale_plan' });
  await assert.rejects(stat(path.join(f.root, 'Sources - 분석')), { code: 'ENOENT' });
  await writeFile(path.join(f.root, 'Sources.md'), f.source);
  await (await packetFor(f, await f.plan())).apply();
  const refresh = await packetFor(f, await planLinkedNotes({ ...f.options, refreshRemote: true }));
  await appendFile(path.join(f.root, 'Sources - 분석/Index.md'), 'Concurrent manual annotation\n');
  await assert.rejects(refresh.apply(), { code: 'stale_plan' });
  assert.match(await readFile(path.join(f.root, 'Sources - 분석/Index.md'), 'utf8'), /Concurrent manual annotation/u);
});

test('unrelated targets and edited generated blocks are never overwritten', async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'Sources - 분석'));
  await writeFile(path.join(f.root, 'Sources - 분석/Index.md'), 'Unrelated user note');
  const packet = await packetFor(f, await f.plan());
  await assert.rejects(packet.apply(), { code: 'target_collision' });
  assert.equal(await readFile(path.join(f.root, 'Sources - 분석/Index.md'), 'utf8'), 'Unrelated user note');
  await rm(path.join(f.root, 'Sources - 분석/Index.md'));
  await (await packetFor(f, await f.plan())).apply();
  const target = path.join(f.root, 'Sources - 분석/Index.md');
  await writeFile(target, (await readFile(target, 'utf8')).replace('# Analysis', '# My edited generated analysis'));
  await assert.rejects(f.plan(), { code: 'generated_content_modified' });
  assert.match(await readFile(target, 'utf8'), /My edited generated analysis/u);
});

test('binary contentPath assets are hashed exactly and cannot escape packet directory', async (t) => {
  const f = await fixture(t);
  const packet = await packetFor(f, await f.plan());
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');
  await writeFile(path.join(f.directory, 'diagram.png'), png);
  packet.packet.outputs.push({ path: 'diagrams/map.png', kind: 'png', contentPath: 'diagram.png' });
  await packet.save();
  await packet.apply();
  assert.deepEqual(await readFile(path.join(f.root, 'Sources - 분석/diagrams/map.png')), png);
  const refresh = await packetFor(f, await planLinkedNotes({ ...f.options, refreshRemote: true }));
  refresh.packet.outputs.push({ path: 'diagrams/map.png', kind: 'png', contentPath: '../outside.png' });
  const outside = path.join(path.dirname(f.directory), 'outside.png');
  await writeFile(outside, png);
  t.after(() => rm(outside, { force: true }));
  await refresh.save();
  await assert.rejects(refresh.apply(), { code: 'unsafe_content_path' });
});

test('explicit unregistered vault works through CLI without loading default config', async (t) => {
  const f = await fixture(t);
  const lines = [];
  const code = await runCli(['linked-notes', 'plan', '--source-uri', f.options.sourceUri, '--vault-root', f.root], {
    write: (line) => lines.push(line),
    deps: { load: () => { throw new Error('must not load default vault'); }, stateRoot: () => path.join(f.directory, 'cli-state') },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(lines[0]).resources.length, 3);
  assert.equal(await runCli(['linked-notes', 'plan', '--unknown'], { writeError: () => {} }), 2);
  await assert.rejects(planLinkedNotes({ ...f.options, sourceUri: 'obsidian://open?vault=wrong&file=Sources' }), { code: 'vault_name_path_mismatch' });
});

test('changed analysis requires an explicit reason for unchanged generated outputs', async (t) => {
  const f = await fixture(t);
  await (await packetFor(f, await f.plan())).apply();
  const refresh = await planLinkedNotes({ ...f.options, refreshRemote: true });
  const packet = await packetFor(f, refresh);
  packet.packet.evidence[0].content += ' Newly retrieved claim.';
  delete packet.packet.outputs[0].unchangedReason;
  await packet.save();
  await assert.rejects(packet.apply(), { code: 'unchanged_output_reason_required' });
  packet.packet.outputs[0].unchangedReason = 'The index only embeds the same category navigation; the new claim changes no navigation item.';
  await packet.save();
  const result = await packet.apply();
  const manifest = JSON.parse(await readFile(path.join(result.jobDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.outputs['Index.md'].analysisDigest, manifest.analysisDigest);
  assert.match(manifest.outputs['Index.md'].unchangedReason, /new claim/u);
});

test('a same-vault symlink cannot redirect the derivative directory or a declared asset', async (t) => {
  const f = await fixture(t);
  const unrelated = path.join(f.root, 'Unrelated');
  await mkdir(unrelated);
  await writeFile(path.join(unrelated, 'keep.md'), 'Keep this user note.');
  const directory = path.join(f.root, 'Sources - 분석');
  await symlink(unrelated, directory);
  await assert.rejects(f.plan(), { code: 'target_symlink' });
  assert.equal(await readFile(path.join(unrelated, 'keep.md'), 'utf8'), 'Keep this user note.');
  await rm(directory);
  const packet = await packetFor(f, await f.plan());
  await mkdir(directory);
  await symlink(unrelated, path.join(directory, 'diagrams'));
  await assert.rejects(packet.apply(), { code: 'target_symlink' });
  assert.equal(await readFile(path.join(unrelated, 'keep.md'), 'utf8'), 'Keep this user note.');
});

test('different share URLs keep provenance but group by reached canonical content URL', async (t) => {
  const f = await fixture(t, 'https://example.com/share/a\nhttps://example.com/share/b\n');
  const packet = await packetFor(f, await f.plan());
  packet.packet.evidence[0].finalUrl = 'https://example.com/post/1?xmt=tracking-a';
  packet.packet.evidence[1].finalUrl = 'https://example.com/post/1?xmt=tracking-b';
  await packet.save();
  const result = await packet.apply();
  assert.equal(result.coverage.resources, 2);
  assert.equal(result.coverage.canonicalResources, 1);
  assert.equal(result.coverage.occurrences, 2);
  assert.deepEqual(result.coverage.remote, { read: 2 });
});

test('equivalent encoded and reordered source URIs reuse the same explicit binding', async (t) => {
  const f = await fixture(t);
  const note = '원본 자료';
  await writeFile(path.join(f.root, `${note}.md`), f.source);
  const options = { ...f.options, sourceUri: `obsidian://open?vault=vault&file=${note}` };
  const planned = await planLinkedNotes(options);
  await (await packetFor(f, planned)).apply();
  const equivalent = `obsidian://open?file=${encodeURIComponent(`${note.normalize('NFD')}.md`)}&vault=%76ault`;
  const rerun = await planLinkedNotes({ sourceUri: equivalent, stateRoot: options.stateRoot });
  assert.equal(rerun.status, 'unchanged');
  assert.equal(rerun.jobId, planned.jobId);
});
