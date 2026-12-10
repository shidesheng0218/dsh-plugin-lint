import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportPublicArtifact } from '../src/matrix/export.js';
import { createCell } from '../src/matrix/cell.js';
import { writeCell } from '../src/matrix/cells.js';
import { cellInput } from './matrix-helpers.js';
import { refreshPublicMatrix, maybeRefreshInBackground, DEFAULT_MAX_AGE_MS } from '../panel/host/sync.js';

async function publicFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-panel-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cellsDir = join(root, 'input-cells');
  writeCell(cellsDir, createCell(cellInput({ composition: 'headless' })));
  writeCell(cellsDir, createCell(cellInput({ composition: 'web' })));
  const conflictsPath = join(root, 'conflicts.json');
  writeFileSync(conflictsPath, JSON.stringify({ schemaVersion: 2, tools: [], slots: [], routes: [], verified: { tools: [], slots: [], routes: [] }, errors: [] }));
  const source = join(root, 'public');
  await exportPublicArtifact({ cellsDir, conflictsPath, outDir: source, runId: 'panel-test', generatedAt: '2026-10-02T00:00:00.000Z', expectedCells: 2 });
  return { root, source };
}

test('refreshPublicMatrix syncs a verified artifact into the cache dir', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'cache');
  const result = await refreshPublicMatrix({ cacheDir, source });
  assert.equal(result.ok, true);
  assert.equal(existsSync(join(cacheDir, 'index', 'latest.json')), true);
  assert.equal(existsSync(join(cacheDir, 'manifest.json')), true);
});

test('refreshPublicMatrix never throws on a sync failure', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-panel-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await refreshPublicMatrix({ cacheDir: join(root, 'cache'), source: join(root, 'does-not-exist') });
  assert.equal(result.ok, false);
  assert.ok(result.reason);
});

test('refreshPublicMatrix reports no-cache-dir when no profile is available', async () => {
  const result = await refreshPublicMatrix({ cacheDir: undefined });
  assert.deepEqual(result, { ok: false, reason: 'no-cache-dir' });
});

test('maybeRefreshInBackground skips a fresh cache', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-panel-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheDir = join(root, 'cache');
  // Seed a just-generated manifest so the age check short-circuits.
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString() }));
  let fetched = false;
  const outcome = maybeRefreshInBackground({
    cacheDir,
    source: join(root, 'unused'),
    now: Date.now(),
    fetchImpl: async () => { fetched = true; throw new Error('must not be called'); },
  });
  assert.equal(outcome.started, false);
  assert.equal(outcome.reason, 'fresh');
  assert.equal(fetched, false);
});

test('maybeRefreshInBackground refreshes a stale or missing cache and reports via onDone', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'cache');
  // A stale manifest (older than maxAgeMs) must trigger a refresh.
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, 'manifest.json'), JSON.stringify({ generatedAt: new Date(Date.now() - DEFAULT_MAX_AGE_MS - 1000).toISOString() }));
  let observed;
  const outcome = maybeRefreshInBackground({ cacheDir, source, onDone: (result) => { observed = result; } });
  assert.equal(outcome.started, true);
  await outcome.promise;
  assert.equal(observed.ok, true);
  assert.equal(existsSync(join(cacheDir, 'index', 'latest.json')), true);
});

test('maybeRefreshInBackground does not start when there is no cache dir', () => {
  const outcome = maybeRefreshInBackground({ cacheDir: undefined });
  assert.deepEqual(outcome, { started: false, reason: 'no-cache-dir' });
});


test('refreshPublicMatrix resolves a cache path occupied by a file without exposing its path', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'private-cache');
  writeFileSync(cacheDir, 'keep');
  const result = await refreshPublicMatrix({ cacheDir, source });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'MATRIX_CACHE_UNWRITABLE');
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.equal(readFileSync(cacheDir, 'utf8'), 'keep');
});

test('refreshPublicMatrix resolves injected cache permission denial', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'cache');
  const original = fs.mkdirSync;
  fs.mkdirSync = (path, options) => {
    if (path === cacheDir) throw Object.assign(new Error(`denied ${cacheDir}`), { code: 'EACCES' });
    return original(path, options);
  };
  syncBuiltinESMExports();
  try {
    const result = await refreshPublicMatrix({ cacheDir, source });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'MATRIX_CACHE_UNWRITABLE');
    assert.equal(JSON.stringify(result).includes(root), false);
  } finally {
    fs.mkdirSync = original;
    syncBuiltinESMExports();
  }
});

test('background cache preparation failure resolves and is delivered to onDone', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'cache');
  writeFileSync(cacheDir, 'keep');
  let observed;
  const outcome = maybeRefreshInBackground({ cacheDir, source, onDone: (result) => { observed = result; } });
  assert.equal(outcome.started, true);
  const result = await outcome.promise;
  assert.equal(result.reason, 'MATRIX_CACHE_UNWRITABLE');
  assert.deepEqual(observed, result);
});

test('background observers cannot create an unhandled rejection', async (t) => {
  const { root, source } = await publicFixture(t);
  const outcome = maybeRefreshInBackground({
    cacheDir: join(root, 'cache'), source,
    onDone: async () => { throw new Error('observer failed'); },
  });
  assert.equal((await outcome.promise).ok, true);
  await new Promise((resolve) => setImmediate(resolve));
});

test('refresh failures preserve the last snapshot and distinguish offline, HTTP and integrity errors', async (t) => {
  const { root, source } = await publicFixture(t);
  const cacheDir = join(root, 'cache');
  assert.equal((await refreshPublicMatrix({ cacheDir, source })).ok, true);
  const before = readFileSync(join(cacheDir, 'index/latest.json'), 'utf8');
  const cases = [
    ['offline', { source: 'https://example.test/', fetchImpl: async () => { throw new Error(`offline ${root}`); } }, 'sync-failed'],
    ['HTTP 404', { source: 'https://example.test/', fetchImpl: async () => ({ ok: false, status: 404 }) }, 'MATRIX_SOURCE_UNAVAILABLE'],
  ];
  writeFileSync(join(source, 'aggregate.json'), '{}');
  cases.push(['hash mismatch', { source }, 'ARTIFACT_INTEGRITY_MISMATCH']);
  for (const [name, options, reason] of cases) {
    const result = await refreshPublicMatrix({ cacheDir, ...options });
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, reason, name);
    assert.equal(JSON.stringify(result).includes(root), false, name);
    assert.equal(readFileSync(join(cacheDir, 'index/latest.json'), 'utf8'), before, name);
  }
});
