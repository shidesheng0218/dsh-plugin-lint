import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportPublicArtifact, verifyPublicArtifact } from '../src/matrix/export.js';
import { syncMatrix as syncCli } from '../src/matrix/sync.js';
import { syncMatrix as syncPanel } from '../panel/host/matrix-sync.js';
import { createCell, recommendationEligible } from '../src/matrix/cell.js';
import { readCells, writeCell } from '../src/matrix/cells.js';
import { planUpgrade } from '../src/upgrade/planner.js';
import { sha256 } from '../src/shared/hash.js';
import { loadMatrix } from '../panel/host/matrix.js';
import { createPayload } from '../panel/host/payload.js';
import { validatePanelPayload } from '../panel/shared/payload.js';
import { renderSite } from '../src/matrix/site.js';
import { artifact123, cellInput, completedObservation, v1ActiveVerified } from './matrix-helpers.js';

const CONFLICTS = { schemaVersion: 2, tools: [], slots: [], routes: [], verified: { tools: [], slots: [], routes: [] }, errors: [] };
const MATRIX_BIN = fileURLToPath(new URL('../bin/dsh-plugin-matrix.mjs', import.meta.url));

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-partial-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
  return path;
}

function completedFixture({ name = 'demo', dsh = '0.4.0', composition = 'headless', verified = false, version = '1.0.0' } = {}) {
  const at = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const cell = createCell(cellInput({
    artifact: { name, requestedVersion: version, resolvedVersion: version, integrity: 'sha512-part', local: false },
    dsh: { version: dsh, source: 'npm', composition },
    composition,
    at,
    observation: {
      ...completedObservation(),
      loadedVersion: version,
      result: { ...completedObservation().result, status: 'active', composition },
    },
  }));
  if (verified) {
    cell.run.trust = 'verified';
    cell.run.verification = { workflow: 'ci', runId: 'run-1', url: 'https://example.test/runs/1', probeVersion: cell.probe.version };
  }
  return cell;
}

function errorFixture({ name = 'other-plugin', dsh = '0.4.0', composition = 'web', code = 'DOCKER_TIMEOUT', message = 'probe timed out' } = {}) {
  return createCell(cellInput({
    artifact: { ...artifact123(), name },
    dsh: { version: dsh, source: 'npm', composition },
    composition,
    at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    observation: {
      outcome: 'error',
      durationMs: 10,
      error: { code, message },
      reproduce: { command: `node scripts/probe-boot.mjs ${name} --dsh ${dsh}` },
    },
  }));
}

function setupCorpus(t) {
  const root = workspace(t);
  const cellsDir = join(root, 'cells');
  const conflictsPath = writeJson(join(root, 'conflicts.json'), CONFLICTS);
  const profileDir = join(root, 'profile');
  writeJson(join(profileDir, 'package.json'), {
    name: 'profile', private: true,
    dsh: { profile: { composition: 'headless', bundles: ['demo'] } },
  });
  writeJson(join(profileDir, 'node_modules', 'demo', 'package.json'), { name: 'demo', version: '1.0.0' });
  return { root, cellsDir, conflictsPath, profileDir };
}

function countStatusTally(aggregate) {
  return Object.values(aggregate.versions).reduce(
    (sum, byStatus) => sum + Object.values(byStatus).reduce((a, b) => a + b, 0), 0,
  );
}

test('strict export refuses error cells with EXPORT_INCOMPLETE and preserves existing artifact', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeCell(cellsDir, completedFixture({ composition: 'web' }));
  writeCell(cellsDir, errorFixture());

  const outDir = join(root, 'public');
  // Seed a valid existing artifact using a separate clean dir.
  const cleanCells = join(root, 'clean-cells');
  writeCell(cleanCells, completedFixture({ composition: 'headless' }));
  writeCell(cleanCells, completedFixture({ composition: 'web' }));
  await exportPublicArtifact({ cellsDir: cleanCells, conflictsPath, outDir, runId: 'original-run', expectedCells: 2 });
  assert.equal((await verifyPublicArtifact({ dir: outDir })).ok, true);

  await assert.rejects(
    exportPublicArtifact({ cellsDir, conflictsPath, outDir, runId: 'strict-attempt', expectedCells: 3 }),
    (error) => {
      assert.equal(error.code, 'EXPORT_INCOMPLETE');
      assert.match(error.message, /1 error/);
      assert.match(error.message, /--allow-partial|allowPartial/);
      return true;
    },
  );
  const preserved = await verifyPublicArtifact({ dir: outDir });
  assert.equal(preserved.ok, true);
  assert.equal(JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')).runId, 'original-run', 'failed export must not clobber last good artifact');
});

test('damaged and legacy v1 files are rejected in both strict and partial mode', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeFileSync(join(cellsDir, 'corrupt.json'), '{broken-json');

  await assert.rejects(
    exportPublicArtifact({ cellsDir, conflictsPath, outDir: join(root, 'strict-damaged'), runId: 'r' }),
    (error) => error.code === 'EXPORT_INPUT_INVALID',
  );
  await assert.rejects(
    exportPublicArtifact({ cellsDir, conflictsPath, outDir: join(root, 'partial-damaged'), runId: 'r', allowPartial: true }),
    (error) => error.code === 'EXPORT_INPUT_INVALID',
  );
  assert.equal(existsSync(join(root, 'partial-damaged')), false);

  const legacyDir = join(root, 'legacy-cells');
  writeJson(join(legacyDir, 'legacy.json'), v1ActiveVerified());
  await assert.rejects(
    exportPublicArtifact({ cellsDir: legacyDir, conflictsPath, outDir: join(root, 'partial-legacy'), runId: 'r', allowPartial: true }),
    (error) => error.code === 'EXPORT_INPUT_INVALID',
  );
});

test('partial export emits only completed cells, reconciles omissions and never feeds the recommendation chain', async (t) => {
  const { root, cellsDir, conflictsPath, profileDir } = setupCorpus(t);
  const verifiedCell = completedFixture({ name: 'demo', composition: 'headless', verified: true });
  writeCell(cellsDir, verifiedCell);
  writeCell(cellsDir, completedFixture({ name: 'other-plugin', composition: 'headless', verified: false }));
  writeCell(cellsDir, errorFixture({
    name: 'err-a', composition: 'headless', code: 'DOCKER_TIMEOUT',
    message: 'failed at /Users/alice/work/run.sh with token=supersecrettoken',
  }));
  writeCell(cellsDir, errorFixture({ name: 'err-b', composition: 'web', code: 'REGISTRY_UNREACHABLE' }));

  // Baseline: a strict complete export of just the verified cell DOES recommend demo.
  const strictOnlyDir = join(root, 'strict-only-cells');
  writeCell(strictOnlyDir, verifiedCell);
  const strictOut = join(root, 'strict-public');
  await exportPublicArtifact({
    cellsDir: strictOnlyDir, conflictsPath, outDir: strictOut, runId: 'strict-complete', expectedCells: 1, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  const baselinePlan = await planUpgrade({ profileDir, matrixDir: strictOut, from: '0.4.0', to: '0.4.0', composition: 'headless' });
  assert.equal(baselinePlan.summary.compatible, 1, 'baseline verified cell is recommendation-eligible in a complete artifact');

  const partialOut = join(root, 'partial-public');
  await exportPublicArtifact({
    cellsDir, conflictsPath, outDir: partialOut, runId: 'partial-run', expectedCells: 4, allowPartial: true, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.deepEqual(await verifyPublicArtifact({ dir: partialOut }), { ok: true, errors: [] });

  const manifest = JSON.parse(readFileSync(join(partialOut, 'manifest.json'), 'utf8'));
  assert.equal(manifest.cellCount, 2);
  assert.equal(manifest.expectedCells, 4);
  assert.deepEqual(manifest.partial, {
    enabled: true,
    expectedCells: 4,
    exportedCells: 2,
    omittedErrorCells: 2,
    notRunCells: 0,
    recommendationEligible: false,
  });

  const omissions = JSON.parse(readFileSync(join(partialOut, 'index', 'omissions.json'), 'utf8'));
  assert.equal(omissions.schemaVersion, 1);
  assert.equal(omissions.mode, 'partial');
  assert.equal(omissions.recommendationEligible, false);
  assert.equal(omissions.errors.length, 2);
  assert.deepEqual(omissions.errors.map((entry) => entry.code).sort(), ['DOCKER_TIMEOUT', 'REGISTRY_UNREACHABLE']);
  const omissionsText = readFileSync(join(partialOut, 'index', 'omissions.json'), 'utf8');
  assert.equal(omissionsText.includes('supersecrettoken'), false, 'omission error text must redact tokens');
  assert.equal(omissionsText.includes('/Users/alice'), false, 'omission error text must redact local home paths');

  const omissionArtifact = manifest.artifacts.find((artifact) => artifact.path === 'index/omissions.json');
  assert.ok(omissionArtifact, 'omissions file must be in manifest artifacts');
  const omissionBytes = readFileSync(join(partialOut, 'index', 'omissions.json'));
  assert.equal(omissionArtifact.sha256, sha256(omissionBytes));
  assert.equal(omissionArtifact.bytes, omissionBytes.length);

  const exportedReads = readCells(join(partialOut, 'cells'));
  const exportedCells = exportedReads.filter((entry) => entry.kind === 'v2').map((entry) => entry.cell);
  assert.equal(exportedCells.length, 2);
  assert.equal(exportedCells.some((cell) => cell.run.outcome === 'error'), false, 'error cells are omitted from cells/');
  for (const cell of exportedCells) {
    assert.equal(cell.partial, true);
    assert.equal(cell.recommendationEligible, false);
    assert.equal(recommendationEligible(cell), false);
  }

  const index = JSON.parse(readFileSync(join(partialOut, 'index', 'latest.json'), 'utf8'));
  assert.equal(index.source.partial, true);
  assert.deepEqual(index.source.partialCounts, {
    expectedCells: 4, exportedCells: 2, omittedErrorCells: 2, notRunCells: 0,
  });
  const indexCellCount = index.plugins.reduce((n, p) => n + p.versions.reduce((m, v) => m + v.cells.length, 0), 0);
  assert.equal(indexCellCount, 2);
  const aggregate = JSON.parse(readFileSync(join(partialOut, 'aggregate.json'), 'utf8'));
  assert.equal(countStatusTally(aggregate), 2, 'aggregate counts reconcile with manifest.cellCount, not expectedCells');

  const partialHtml = renderSite(index);
  assert.match(partialHtml, /Partial matrix snapshot/);
  assert.match(partialHtml, /2 of 4 expected cells/);
  const strictIndexForSite = JSON.parse(readFileSync(join(strictOut, 'index', 'latest.json'), 'utf8'));
  assert.doesNotMatch(renderSite(strictIndexForSite), /Partial matrix snapshot/);

  const loadedPanelMatrix = loadMatrix({
    indexPath: join(partialOut, 'index', 'latest.json'),
    aggregatePath: join(partialOut, 'aggregate.json'),
  });
  assert.deepEqual(loadedPanelMatrix.partial, {
    expectedCells: 4, exportedCells: 2, omittedErrorCells: 2, notRunCells: 0,
  });
  const panelPayload = createPayload({
    profile: { dir: profileDir, bundles: [{ name: 'demo', version: '1.0.0' }], dshVersion: '0.4.0', composition: 'headless' },
    matrix: loadedPanelMatrix,
    checkedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.deepEqual(panelPayload.matrix.partial, loadedPanelMatrix.partial);
  assert.equal(validatePanelPayload(panelPayload).ok, true);
  assert.equal(validatePanelPayload({ ...panelPayload, matrix: { ...panelPayload.matrix, partial: 'not-an-object' } }).ok, false);

  const loadedStrictPanelMatrix = loadMatrix({
    indexPath: join(strictOut, 'index', 'latest.json'),
    aggregatePath: join(strictOut, 'aggregate.json'),
  });
  assert.equal(Object.hasOwn(loadedStrictPanelMatrix, 'partial'), false, 'strict loadMatrix output shape stays unchanged');

  const partialPlan = await planUpgrade({ profileDir, matrixDir: partialOut, from: '0.4.0', to: '0.4.0', composition: 'headless' });
  assert.equal(partialPlan.summary.compatible, 0, 'partial artifact never yields compatible recommendations');
  assert.equal(partialPlan.summary.untested, 1);
  assert.equal(partialPlan.categories.untested[0].name, 'demo');
  assert.equal(partialPlan.installCommand, null);

  // Original source cells remain untouched (source verified cell stays eligible on its own).
  const sourceVerified = readCells(cellsDir).map((entry) => entry.cell).find((cell) => cell.cacheKey === verifiedCell.cacheKey);
  assert.equal(sourceVerified.partial, undefined);
  assert.equal(recommendationEligible(sourceVerified), true);

  const cliSyncDir = join(root, 'synced-cli');
  await syncCli({ source: partialOut, outDir: cliSyncDir });
  assert.deepEqual(await verifyPublicArtifact({ dir: cliSyncDir }), { ok: true, errors: [] });
  assert.equal(existsSync(join(cliSyncDir, 'index', 'omissions.json')), true);

  const panelSyncDir = join(root, 'synced-panel');
  await syncPanel({ source: partialOut, outDir: panelSyncDir });
  assert.equal(existsSync(join(panelSyncDir, 'index', 'omissions.json')), true);
});

test('partial mode with zero omissions produces strict output; expectedCells below available cells is rejected', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeCell(cellsDir, completedFixture({ composition: 'web' }));

  const outDir = join(root, 'complete-out');
  await exportPublicArtifact({ cellsDir, conflictsPath, outDir, runId: 'complete', expectedCells: 2, allowPartial: true });
  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.partial, undefined);
  assert.equal(existsSync(join(outDir, 'index', 'omissions.json')), false);
  assert.deepEqual(await verifyPublicArtifact({ dir: outDir }), { ok: true, errors: [] });

  await assert.rejects(
    exportPublicArtifact({ cellsDir, conflictsPath, outDir: join(root, 'bad-count'), runId: 'bad', expectedCells: 1, allowPartial: true }),
    (error) => error.code === 'EXPORT_CELL_COUNT_MISMATCH',
  );
});

function rewriteWithHashes(dir, mutate) {
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  mutate(manifest, dir, (rel) => {
    const p = join(dir, rel);
    const bytes = readFileSync(p);
    const entry = manifest.artifacts.find((artifact) => artifact.path === rel);
    assert.ok(entry, `artifact ${rel} must exist in manifest`);
    entry.bytes = bytes.length;
    entry.sha256 = sha256(bytes);
  });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

test('verifyPublicArtifact rejects partial laundering and tampering even with recomputed artifact hashes', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeCell(cellsDir, errorFixture({ name: 'err-1', composition: 'web' }));
  const baseDir = join(root, 'partial-base');
  await exportPublicArtifact({
    cellsDir, conflictsPath, outDir: baseDir, runId: 'partial-tamper', expectedCells: 3, allowPartial: true, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.equal((await verifyPublicArtifact({ dir: baseDir })).ok, true);

  const cases = [
    ['strip manifest.partial to launder into strict', (dir) => rewriteWithHashes(dir, (m) => { delete m.partial; })],
    ['flip partial.recommendationEligible to true', (dir) => rewriteWithHashes(dir, (m) => { m.partial.recommendationEligible = true; })],
    ['lie about omittedErrorCells in manifest.partial', (dir) => rewriteWithHashes(dir, (m) => { m.partial.omittedErrorCells = 0; })],
    ['clear index.source.partial with updated hash', (dir) => rewriteWithHashes(dir, (m, d, hash) => {
      const p = join(d, 'index/latest.json');
      const index = JSON.parse(readFileSync(p, 'utf8'));
      index.source.partial = false;
      writeFileSync(p, JSON.stringify(index, null, 2) + '\n');
      hash('index/latest.json');
    })],
    ['re-enable recommendationEligible on a published cell', (dir) => rewriteWithHashes(dir, (m, d, hash) => {
      const cellsRel = readdirSync(join(d, 'cells', 'demo')).flatMap((v) => readdirSync(join(d, 'cells', 'demo', v)).map((f) => join('cells/demo', v, f)));
      const rel = cellsRel[0];
      const p = join(d, rel);
      const cell = JSON.parse(readFileSync(p, 'utf8'));
      cell.recommendationEligible = true;
      writeFileSync(p, JSON.stringify(cell, null, 2) + '\n');
      hash(rel);
    })],
    ['drop an omission error entry without updating counts', (dir) => rewriteWithHashes(dir, (m, d, hash) => {
      const p = join(d, 'index/omissions.json');
      const omissions = JSON.parse(readFileSync(p, 'utf8'));
      omissions.errors.pop();
      writeFileSync(p, JSON.stringify(omissions, null, 2) + '\n');
      hash('index/omissions.json');
    })],
    ['manifest.partial present with enabled false', (dir) => rewriteWithHashes(dir, (m) => { m.partial = { enabled: false }; })],
    ['disagreeing partialCounts in index.source', (dir) => rewriteWithHashes(dir, (m, d, hash) => {
      const p = join(d, 'index/latest.json');
      const index = JSON.parse(readFileSync(p, 'utf8'));
      index.source.partialCounts = { ...index.source.partialCounts, omittedErrorCells: 99 };
      writeFileSync(p, JSON.stringify(index, null, 2) + '\n');
      hash('index/latest.json');
    })],
    ['smuggled legacy v1 file in cells/ declared in manifest', (dir) => rewriteWithHashes(dir, (m, d) => {
      const rel = 'cells/smuggled-legacy.json';
      const bytes = Buffer.from(JSON.stringify(v1ActiveVerified(), null, 2) + '\n');
      writeFileSync(join(d, rel), bytes);
      m.artifacts.push({ path: rel, bytes: bytes.length, sha256: sha256(bytes) });
      m.artifacts.sort((a, b) => a.path.localeCompare(b.path));
    })],
    ['smuggled run-manifest file inside cells/ subdir', (dir) => rewriteWithHashes(dir, (m, d) => {
      const rel = 'cells/nested/run-manifest.json';
      mkdirSync(join(d, 'cells/nested'), { recursive: true });
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, fake: true }) + '\n');
      writeFileSync(join(d, rel), bytes);
      m.artifacts.push({ path: rel, bytes: bytes.length, sha256: sha256(bytes) });
      m.artifacts.sort((a, b) => a.path.localeCompare(b.path));
    })],
  ];

  for (const [label, apply] of cases) {
    const dir = join(root, label.replace(/[^a-z0-9]+/gi, '-'));
    cpSync(baseDir, dir, { recursive: true });
    apply(dir);
    const result = await verifyPublicArtifact({ dir });
    assert.equal(result.ok, false, `tampering case must be rejected: ${label}`);
  }

  // Strict artifact must also reject a forged index.source.partial flag.
  const { root: r2, cellsDir: c2, conflictsPath: cf2 } = setupCorpus(t);
  writeCell(c2, completedFixture({ composition: 'headless' }));
  const strictDir = join(r2, 'strict-artifact');
  await exportPublicArtifact({ cellsDir: c2, conflictsPath: cf2, outDir: strictDir, runId: 's', expectedCells: 1 });
  rewriteWithHashes(strictDir, (m, d, hash) => {
    const p = join(d, 'index/latest.json');
    const index = JSON.parse(readFileSync(p, 'utf8'));
    index.source = { ...index.source, partial: true };
    writeFileSync(p, JSON.stringify(index, null, 2) + '\n');
    hash('index/latest.json');
  });
  assert.equal((await verifyPublicArtifact({ dir: strictDir })).ok, false, 'strict artifact cannot carry partial source marker');
});

test('CLI export supports --allow-partial and strict mode fails closed with exit 2', (t) => {
  const { cellsDir, conflictsPath, root } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeCell(cellsDir, errorFixture({ name: 'cli-err', composition: 'web' }));
  const strictOut = join(root, 'cli-strict');
  const strictRun = spawnSync(process.execPath, [
    MATRIX_BIN, 'export', '--cells', cellsDir, '--conflicts', conflictsPath, '--out', strictOut, '--run-id', 'cli', '--expected-cells', '2',
  ], { encoding: 'utf8' });
  assert.equal(strictRun.status, 2);
  assert.match(strictRun.stderr, /EXPORT_INCOMPLETE/);
  assert.equal(existsSync(strictOut), false);

  const partialOut = join(root, 'cli-partial');
  const partialRun = spawnSync(process.execPath, [
    MATRIX_BIN, 'export', '--cells', cellsDir, '--conflicts', conflictsPath, '--out', partialOut, '--run-id', 'cli', '--expected-cells', '2', '--allow-partial',
  ], { encoding: 'utf8' });
  assert.equal(partialRun.status, 0, partialRun.stderr);
  assert.match(partialRun.stdout, /partial/i);
  assert.match(partialRun.stdout, /not recommendation-eligible/i);
  const manifest = JSON.parse(readFileSync(join(partialOut, 'manifest.json'), 'utf8'));
  assert.equal(manifest.partial.enabled, true);

  const badExpected = spawnSync(process.execPath, [
    MATRIX_BIN, 'export', '--cells', cellsDir, '--conflicts', conflictsPath, '--out', join(root, 'cli-bad-exp'), '--run-id', 'cli', '--expected-cells', 'abc', '--allow-partial',
  ], { encoding: 'utf8' });
  assert.equal(badExpected.status, 2);
  assert.match(badExpected.stderr, /EXPORT_CELL_COUNT_MISMATCH/);
  assert.doesNotMatch(badExpected.stderr, /MATRIX_DATA_FAILED/);

  const help = spawnSync(process.execPath, [MATRIX_BIN, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--allow-partial/);
});

test('partial export with zero completed and only infrastructure errors produces a verifiable non-recommending artifact', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, errorFixture({ name: 'only-err-a', composition: 'headless' }));
  writeCell(cellsDir, errorFixture({ name: 'only-err-b', composition: 'web' }));
  const outDir = join(root, 'all-error-partial');
  await exportPublicArtifact({
    cellsDir, conflictsPath, outDir, runId: 'all-errors', expectedCells: 2, allowPartial: true, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.deepEqual(await verifyPublicArtifact({ dir: outDir }), { ok: true, errors: [] });
  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.cellCount, 0);
  assert.equal(manifest.partial.exportedCells, 0);
  assert.equal(manifest.partial.omittedErrorCells, 2);
  assert.equal(manifest.partial.notRunCells, 0);
  assert.equal(manifest.partial.recommendationEligible, false);
  assert.equal(readCells(join(outDir, 'cells')).length, 0);
  assert.deepEqual(readCells(join(outDir, 'cells')).filter((e) => e.kind === 'v2'), []);

  await syncCli({ source: outDir, outDir: join(root, 'all-error-synced') });
  assert.equal((await verifyPublicArtifact({ dir: join(root, 'all-error-synced') })).ok, true);
});

test('expectedCells must be a non-negative integer upfront in both strict and partial modes', async (t) => {
  const { root, cellsDir, conflictsPath } = setupCorpus(t);
  writeCell(cellsDir, completedFixture({ composition: 'headless' }));
  writeCell(cellsDir, errorFixture({ composition: 'web' }));
  for (const bad of [NaN, Infinity, -1, 2.5, '2', null]) {
    for (const allowPartial of [false, true]) {
      const outDir = join(root, 'bad-expected-' + String(bad) + '-' + allowPartial);
      await assert.rejects(
        exportPublicArtifact({ cellsDir, conflictsPath, outDir, runId: 'r', expectedCells: bad, allowPartial }),
        (error) => error.code === 'EXPORT_CELL_COUNT_MISMATCH',
      );
      assert.equal(existsSync(outDir), false);
    }
  }
});

test('partial export covers notRun-only (zero errors) and omitted expectedCells cases', async (t) => {
  const { root, conflictsPath, profileDir } = setupCorpus(t);
  const dirA = join(root, 'cells-notrun');
  writeCell(dirA, completedFixture({ composition: 'headless', verified: true }));
  const outA = join(root, 'out-notrun');
  await exportPublicArtifact({
    cellsDir: dirA, conflictsPath, outDir: outA, runId: 'notrun', expectedCells: 2, allowPartial: true, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.deepEqual(await verifyPublicArtifact({ dir: outA }), { ok: true, errors: [] });
  const manifestA = JSON.parse(readFileSync(join(outA, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifestA.partial, {
    enabled: true, expectedCells: 2, exportedCells: 1, omittedErrorCells: 0, notRunCells: 1, recommendationEligible: false,
  });
  const omissionsA = JSON.parse(readFileSync(join(outA, 'index/omissions.json'), 'utf8'));
  assert.deepEqual(omissionsA.errors, []);
  const planA = await planUpgrade({ profileDir, matrixDir: outA, from: '0.4.0', to: '0.4.0', composition: 'headless' });
  assert.equal(planA.summary.compatible, 0, 'notRun omissions also block recommendation');

  const dirB = join(root, 'cells-no-expected');
  writeCell(dirB, completedFixture({ composition: 'headless' }));
  writeCell(dirB, errorFixture({ composition: 'web' }));
  const outB = join(root, 'out-no-expected');
  await exportPublicArtifact({
    cellsDir: dirB, conflictsPath, outDir: outB, runId: 'noexp', allowPartial: true, generatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.deepEqual(await verifyPublicArtifact({ dir: outB }), { ok: true, errors: [] });
  const manifestB = JSON.parse(readFileSync(join(outB, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifestB.partial, {
    enabled: true, expectedCells: 2, exportedCells: 1, omittedErrorCells: 1, notRunCells: 0, recommendationEligible: false,
  });
  assert.equal(manifestB.expectedCells, 2);
});
