import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCell } from '../src/matrix/cell.js';
import { writeCell, readCells } from '../src/matrix/cells.js';
import { runMatrix } from '../src/matrix/run.js';
import { computeStatus } from '../src/matrix/freshness.js';
import { exportPublicArtifact, verifyPublicArtifact } from '../src/matrix/export.js';
import { verifyMatrix } from '../src/matrix/verify.js';
import { renderSite } from '../src/matrix/site.js';
import { buildIndex } from '../src/matrix/index.js';
import { buildObservationIdentity } from '../src/matrix/cache.js';
import { artifact123, cellInput, completedObservation } from './matrix-helpers.js';

const CONFLICTS = { schemaVersion: 2, tools: [], slots: [], routes: [], verified: { tools: [], slots: [], routes: [] }, errors: [] };

test('runner, schema, status, verify, export and site handle identity and legacy-key v2 cells side by side consistently', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-b2-consistency-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cellsDir = join(root, 'cells');
  const cacheRoot = join(root, 'cache');

  const identity = buildObservationIdentity({ tools: true, backend: 'docker' });
  const withId = createCell(cellInput({
    observationIdentity: identity,
    at: '2026-12-27T00:00:00.000Z',
  }));
  const legacyKeyV2 = createCell(cellInput({
    observation: { ...completedObservation(), result: { ...completedObservation().result, tools: undefined } },
    at: '2026-12-20T00:00:00.000Z',
  }));

  assert.equal(withId.probe.isolation, legacyKeyV2.probe.isolation);
  assert.notEqual(withId.cacheKey, legacyKeyV2.cacheKey);
  writeCell(cacheRoot, withId);
  writeCell(cacheRoot, legacyKeyV2);
  writeCell(cellsDir, withId);
  writeCell(cellsDir, legacyKeyV2);

  const reads = readCells(cellsDir);
  assert.equal(reads.length, 2, 'two distinct cache keys for the same target coexist on disk');
  assert.equal(reads.every((entry) => entry.ok && entry.kind === 'v2'), true);

  const status = await computeStatus({
    cellsDir,
    targetsPath: writeTargets(root, ['demo']),
    now: Date.parse('2026-12-28T00:00:00.000Z'),
  });
  assert.equal(status.quality.recorded, 2);
  assert.equal(status.quality.validV2Completed, 2);
  assert.equal(status.quality.identityBound, 1);

  const conflictsPath = join(root, 'conflicts.json');
  writeFileSync(conflictsPath, JSON.stringify(CONFLICTS));
  const outDir = join(root, 'public');
  await exportPublicArtifact({
    cellsDir, conflictsPath, outDir, runId: 'mixed', generatedAt: '2026-12-28T00:00:00.000Z', expectedCells: 2,
  });
  assert.deepEqual(await verifyPublicArtifact({ dir: outDir }), { ok: true, errors: [] });

  const exportedReads = readCells(join(outDir, 'cells')).filter((entry) => entry.kind === 'v2');
  assert.equal(exportedReads.length, 2);
  const exportedWithId = exportedReads.find((entry) => entry.cell.cacheKey === withId.cacheKey)?.cell;
  const exportedLegacy = exportedReads.find((entry) => entry.cell.cacheKey === legacyKeyV2.cacheKey)?.cell;
  assert.deepEqual(exportedWithId.probe.identity, identity, 'export preserves observation identity');
  assert.equal(exportedLegacy.probe.identity, undefined, 'export does not fabricate identity on legacy-key v2');

  const index = JSON.parse(readFileSync(join(outDir, 'index', 'latest.json'), 'utf8'));
  const html = renderSite(index);
  assert.match(html, /demo/);

  const verified = await verifyMatrix({
    cellsDir,
    all: true,
    probe: async (cell) => ({ outcome: 'completed', result: { status: cell.result.status } }),
  });
  assert.equal(verified.checked, 2);
  assert.equal(verified.confirmed, 2);

  const runResult = await runMatrix({
    targets: [{ name: 'demo', version: '1.2.3', integrity: 'sha512-abc' }],
    targetMode: 'pinned',
    dshVersions: ['0.2.0-rc.2'],
    compositions: ['headless'],
    outDir: join(root, 'rerun-out'),
    cacheRoot,
    useTools: true,
    services: {
      resolveArtifact: async () => artifact123(),
      createProbeEnvironment: async () => ({ isolation: 'docker', async destroy() {} }),
      startStub: async () => ({ seen: [], server: { close() {} } }),
      probePackage: async () => { throw new Error('matching identity cell must be reused from cache'); },
    },
  });
  assert.equal(runResult.summary.cached, 1, 'identity-bound cache hit avoids re-probing');
  assert.equal(runResult.summary.legacyCacheIgnored, 0, 'no legacy re-probe happened when identity cache hit');

  let reProbes = 0;
  const mismatchRun = await runMatrix({
    targets: [{ name: 'demo', version: '1.2.3', integrity: 'sha512-abc' }],
    targetMode: 'pinned',
    dshVersions: ['0.2.0-rc.2'],
    compositions: ['headless'],
    outDir: join(root, 'rerun-mismatch'),
    cacheRoot,
    useTools: false,
    services: {
      resolveArtifact: async () => artifact123(),
      createProbeEnvironment: async () => ({ isolation: 'docker', async destroy() {} }),
      startStub: async () => ({ seen: [], server: { close() {} } }),
      probePackage: async ({ composition }) => {
        reProbes += 1;
        return completedObservation();
      },
    },
  });
  assert.equal(mismatchRun.summary.cached, 0);
  assert.equal(mismatchRun.summary.legacyCacheIgnored, 1, 're-probe triggered by skipping legacy cache is explained');
  assert.equal(reProbes, 1);
});

function writeTargets(root, names) {
  const path = join(root, 'targets.json');
  writeFileSync(path, JSON.stringify({ targets: names.map((name) => ({ name })) }));
  return path;
}
