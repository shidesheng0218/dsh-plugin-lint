import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMatrix } from '../src/matrix/run.js';
import { computeStatus } from '../src/matrix/freshness.js';
import { buildQueue, applyWriteVersions } from '../src/matrix/watch.js';

const repoRoot = new URL('..', import.meta.url);
const readRepoJson = (rel) => JSON.parse(readFileSync(new URL(rel, repoRoot), 'utf8'));

const PREVIOUS_PLACEHOLDER_NAMES = [
  'dsh-mnemon',
  'dsh-context',
  '@michengai/dsh-archive-manager',
  'dsh-code-interpreter',
  'dsh-web-search',
  'dsh-math-solver',
  'dsh-image-analyzer',
  'dsh-document-parser',
  'dsh-summarizer',
  'dsh-translator',
  'dsh-code-generator',
  'dsh-bug-finder',
  'dsh-data-visualizer',
  'dsh-sql-optimizer',
  'dsh-regex-tester',
  'dsh-json-formatter',
  'dsh-markdown-editor',
  'dsh-terminal-emulator',
  'dsh-todo-manager',
  'dsh-timer-utility',
];

test('Top 20 target file is an explicit unverified list of real pinned npm packages with a full placeholder audit', () => {
  const doc = readRepoJson('matrix/targets-top20-v2.json');
  assert.equal(doc.status, 'candidate-unverified');
  assert.equal(doc.verified, false);
  assert.equal(doc.count, 20);
  assert.equal(doc.targets.length, 20);
  assert.ok(doc.selection && typeof doc.selection.downloadsWindow?.start === 'string');
  assert.equal(doc.selection.poolSize, 50);

  const names = new Set();
  for (const target of doc.targets) {
    assert.equal(typeof target.name, 'string');
    assert.equal(names.has(target.name), false, `duplicate target ${target.name}`);
    names.add(target.name);
    assert.match(target.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `${target.name} must pin an exact version`);
    assert.match(target.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, `${target.name} must pin SRI integrity`);
    assert.ok(Number.isInteger(target.downloadsLastMonth) && target.downloadsLastMonth > 0);
  }

  const audit = doc.previousTargetsAudit;
  assert.ok(Array.isArray(audit));
  assert.deepEqual(audit.map((entry) => entry.name).sort(), [...PREVIOUS_PLACEHOLDER_NAMES].sort());
  const notFound = audit.filter((entry) => entry.disposition === 'not-found-on-npm');
  assert.equal(notFound.length, 11);
  for (const entry of notFound) assert.equal(entry.httpStatus, 404);
  for (const target of doc.targets) {
    assert.equal(audit.find((entry) => entry.name === target.name)?.disposition === 'not-found-on-npm', false);
  }
});

test('runMatrix pinned mode accepts every tracked Top 20 candidate pin', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-top20-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const doc = readRepoJson('matrix/targets-top20-v2.json');
  const resolved = [];
  const services = {
    resolveArtifact: async (target) => {
      resolved.push(target);
      return {
        name: target.name,
        requestedVersion: target.version,
        resolvedVersion: target.version,
        integrity: target.integrity,
        local: false,
      };
    },
    createProbeEnvironment: async () => ({ isolation: 'docker', async destroy() {} }),
    startStub: async () => ({ seen: [], server: { close() {} } }),
    probePackage: async ({ artifact, composition }) => ({
      outcome: 'completed',
      loadedVersion: artifact.resolvedVersion,
      durationMs: 1,
      entries: [],
      result: { status: 'active', composition, entries: [], awaitedServices: [], clientHalf: 'not-covered' },
      outputSha256: 'a'.repeat(64),
      reproduce: { command: `node scripts/probe-boot.mjs ${artifact.name}@${artifact.resolvedVersion}` },
    }),
  };
  const { summary } = await runMatrix({
    targets: doc.targets,
    targetMode: 'pinned',
    dshVersions: ['0.4.0-rc.1'],
    compositions: ['headless'],
    outDir: join(root, 'out'),
    cacheRoot: join(root, 'cache'),
    concurrency: 4,
    services,
  });
  assert.equal(resolved.length, 20);
  assert.equal(summary.total, 20);
  assert.equal(summary.completed, 20);
  assert.equal(summary.errors, 0);
});

test('versions.json pins current mainline and frontier DSH releases and keeps status/watch honest', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-versions-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const versionsPath = join(root, 'versions.json');
  copyFileSync(new URL('matrix/versions.json', repoRoot), versionsPath);
  const targetsPath = fileURLToPath(new URL('matrix/targets-top20-v2.json', repoRoot));

  const versionsDoc = JSON.parse(readFileSync(versionsPath, 'utf8'));
  assert.deepEqual(versionsDoc.versions.map((entry) => [entry.version, entry.channel]), [
    ['0.4.0-rc.1', 'mainline'],
    ['0.4.0-alpha.3', 'frontier'],
  ]);

  const written = applyWriteVersions(versionsPath, [{ version: '0.5.0-alpha.1', channel: 'frontier' }]);
  assert.equal(written.added, 1);

  mkdirSync(join(root, 'cells'));
  const status = await computeStatus({
    cellsDir: join(root, 'cells'),
    targetsPath,
    versionsPath,
    now: Date.parse('2026-12-28T00:00:00Z'),
  });
  assert.equal(status.plugins.targets, 20);
  assert.equal(status.plugins.covered, 0);
  assert.equal(status.plugins.missingTargets.length, 20);

  const fakeFetch = async (url) => {
    const name = decodeURIComponent(String(url).replace('https://registry.npmjs.org/', ''));
    const packument = name === '@deepseek-ai/dsh'
      ? { 'dist-tags': { latest: '0.4.0-rc.1', alpha: '0.4.0-alpha.3', next: '0.4.0-rc.1' }, time: {}, versions: {} }
      : { 'dist-tags': { latest: '9.0.0' }, versions: { '9.0.0': { dist: { integrity: 'sha512-next' } } } };
    return { ok: true, status: 200, json: async () => packument };
  };
  const queue = await buildQueue({
    versionsPath: fileURLToPath(new URL('matrix/versions.json', repoRoot)),
    targetsPath,
    cellsDir: join(root, 'absent-cells'),
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(queue.errors, []);
  assert.deepEqual(queue.newDshVersions, [], 'current dist-tags must already be pinned in versions.json');
  assert.equal(queue.suggestedTargets.length, 20);
});
