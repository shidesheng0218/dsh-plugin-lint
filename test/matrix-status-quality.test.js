import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeStatus, formatStatus } from '../src/matrix/freshness.js';
import { writeCell } from '../src/matrix/cells.js';
import { createCell } from '../src/matrix/cell.js';
import { validateCell } from '../src/matrix/schema.js';
import { buildObservationIdentity } from '../src/matrix/cache.js';
import { cellInput, completedObservation } from './matrix-helpers.js';

const NOW = Date.parse('2026-12-28T00:00:00.000Z');
const MATRIX_BIN = fileURLToPath(new URL('../bin/dsh-plugin-matrix.mjs', import.meta.url));

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-status-quality-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
  return path;
}

function writeV2(cellsDir, {
  name, version = '1.0.0', dsh, composition = 'headless', status = 'active',
  at = '2026-12-27T00:00:00.000Z', outcome = 'completed', trust = 'self-reported', identity = false,
}) {
  const observation = outcome === 'error'
    ? {
        outcome: 'error',
        durationMs: 5,
        error: { code: 'DOCKER_UNAVAILABLE', message: 'daemon token=secretvalue unreachable' },
        reproduce: { command: `node scripts/probe-boot.mjs ${name}@${version} --dsh ${dsh}` },
      }
    : {
        ...completedObservation(),
        loadedVersion: version,
        result: { ...completedObservation().result, status, composition },
      };
  const cell = createCell(cellInput({
    artifact: { name, requestedVersion: version, resolvedVersion: version, integrity: 'sha512-fixture', local: false },
    dsh: { version: dsh, source: 'npm', composition },
    composition,
    observation,
    at,
    ...(identity ? { observationIdentity: buildObservationIdentity({ tools: true, backend: 'docker' }) } : {}),
  }));
  if (trust === 'verified') {
    cell.run.trust = 'verified';
    cell.run.verification = { workflow: 'ci', runId: 'run-1', url: 'https://example.test/runs/1', probeVersion: cell.probe.version };
  }
  assert.equal(validateCell(cell).ok, true, 'test fixture must be valid v2');
  writeCell(cellsDir, cell);
  return cell;
}

function writeLegacy(cellsDir, file, { name, version = '1.0.0', dsh, composition = 'headless', status = 'active', at }) {
  writeJson(join(cellsDir, file), {
    schemaVersion: 1,
    plugin: { name, version, integrity: 'sha512-old', local: false },
    dsh: { version: dsh, source: 'npm', profile: composition },
    probe: { tool: 'legacy', mode: composition },
    run: { durationMs: 10, trust: 'verified', ...(at !== undefined ? { at } : {}) },
    result: { status, composition, entries: [], clientHalf: 'not-covered' },
    evidence: { note: 'legacy' },
  });
}

function buildMixedCorpus(t) {
  const root = workspace(t);
  const cellsDir = join(root, 'cells');
  writeV2(cellsDir, { name: 'a', dsh: '0.4.0', composition: 'headless', trust: 'verified', at: '2026-12-27T00:00:00.000Z', identity: true });
  writeV2(cellsDir, { name: 'a', dsh: '0.4.0', composition: 'web', trust: 'self-reported', at: '2026-12-27T00:00:00.000Z' });
  writeV2(cellsDir, { name: 'b', dsh: '0.4.0', composition: 'headless', trust: 'verified', at: '2026-12-01T00:00:00.000Z' });
  writeV2(cellsDir, { name: 'b', dsh: '0.4.0', composition: 'web', outcome: 'error', at: '2026-12-26T00:00:00.000Z' });
  writeLegacy(cellsDir, 'legacy-1.json', { name: 'c', dsh: '0.2.0-rc.2', composition: 'headless', at: '2026-11-01T00:00:00.000Z' });
  writeLegacy(cellsDir, 'legacy-2.json', { name: 'c', dsh: '0.2.0-rc.2', composition: 'headless' });
  writeV2(cellsDir, { name: 'd', dsh: '0.5.0-future', composition: 'headless', trust: 'self-reported', at: '2026-12-29T00:00:00.000Z' });
  writeFileSync(join(cellsDir, 'broken.json'), '{not-json');

  const targetsPath = writeJson(join(root, 'targets.json'), {
    targets: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'ghost' }],
  });
  const versionsPath = writeJson(join(root, 'versions.json'), {
    versions: [
      { version: '0.4.0', channel: 'mainline', note: '' },
      { version: '0.2.0-rc.2', channel: 'frontier', note: '' },
    ],
  });
  return { root, cellsDir, targetsPath, versionsPath };
}

test('status separates recorded, valid v2, verified, recommendation-eligible, legacy, infra errors and damaged files', async (t) => {
  const { root, cellsDir, targetsPath, versionsPath } = buildMixedCorpus(t);
  const report = await computeStatus({ cellsDir, targetsPath, versionsPath, now: NOW, staleDays: 14 });

  assert.equal(report.schemaVersion, 1);
  assert.equal(report.quality.recorded, 7);
  assert.equal(report.quality.damaged, 1);
  assert.equal(report.quality.legacy, 2);
  assert.equal(report.quality.infrastructureErrors, 1);
  assert.equal(report.quality.validV2Completed, 4);
  assert.equal(report.quality.identityBound, 1);
  assert.equal(report.quality.verified, 2);
  assert.equal(report.quality.selfReported, 2);
  assert.equal(report.quality.recommendationEligible, 2);
  assert.deepEqual(report.quality.freshness, { fresh: 3, stale: 2, unknown: 2 });
  assert.equal(report.quality.legacy + report.quality.infrastructureErrors + report.quality.validV2Completed, report.quality.recorded);
  assert.equal(report.quality.freshness.fresh + report.quality.freshness.stale + report.quality.freshness.unknown, report.quality.recorded);

  assert.equal(report.plugins.targets, 5);
  assert.equal(report.plugins.covered, 4, 'v1 covered keeps recorded-name meaning for compatibility');
  assert.equal(report.plugins.recorded, 4);
  assert.equal(report.plugins.validV2, 3, 'a, b, d have valid v2 completed; legacy-only c does not');
  assert.equal(report.plugins.recommendationEligible, 2, 'only a and b have recommendation-eligible cells; future d is not eligible');
  assert.deepEqual(report.plugins.missingTargets, ['ghost']);
  assert.deepEqual(report.plugins.withoutValidV2.sort(), ['c', 'ghost']);
  assert.deepEqual(report.plugins.legacyOnly, ['c']);

  const byVersion = Object.fromEntries(report.versions.map((v) => [v.version, v]));
  const v04 = byVersion['0.4.0'];
  assert.equal(v04.channel, 'mainline');
  assert.equal(v04.cells, 4);
  assert.equal(v04.active, 3);
  assert.equal(v04.errors, 1);
  assert.equal(v04.newestAt, '2026-12-27T00:00:00.000Z');
  assert.equal(v04.ageDays, 1);
  assert.equal(v04.stale, false, 'legacy newest-based field stays as auxiliary info');
  assert.deepEqual(v04.missingCompositions, []);
  assert.deepEqual(v04.missingValidCompositions, []);
  assert.equal(v04.quality.verified, 2);
  assert.equal(v04.quality.selfReported, 1);
  assert.equal(v04.quality.recommendationEligible, 2);
  assert.deepEqual(v04.quality.freshness, { fresh: 3, stale: 1, unknown: 0 }, 'new cell does not hide the 27d stale verified cell');
  assert.deepEqual(v04.quality.compositions.headless.freshness, { fresh: 1, stale: 1, unknown: 0 });
  assert.equal(v04.quality.compositions.headless.recommendationEligible, 2);
  assert.deepEqual(v04.quality.compositions.web.freshness, { fresh: 2, stale: 0, unknown: 0 });
  assert.equal(v04.quality.compositions.web.infrastructureErrors, 1);

  const v02 = byVersion['0.2.0-rc.2'];
  assert.equal(v02.channel, 'frontier');
  assert.equal(v02.quality.legacy, 2);
  assert.equal(v02.quality.validV2Completed, 0);
  assert.equal(v02.quality.verified, 0);
  assert.equal(v02.quality.recommendationEligible, 0);
  assert.deepEqual(v02.quality.freshness, { fresh: 0, stale: 1, unknown: 1 });
  assert.deepEqual(v02.missingCompositions, ['web']);
  assert.deepEqual(v02.missingValidCompositions, ['headless', 'web'], 'legacy records do not count as valid v2 composition coverage');

  const reasons = report.diagnostics.timestampIssues.map((entry) => entry.reason).sort();
  assert.deepEqual(reasons, ['future-timestamp', 'missing-or-invalid-timestamp']);
  assert.equal(report.diagnostics.damagedFiles.length, 1);
  assert.equal(report.diagnostics.damagedFiles[0].path, 'broken.json');
  assert.equal(JSON.stringify(report.diagnostics).includes(root), false, 'diagnostics must not leak absolute local paths');
  assert.ok(Array.isArray(report.limits) && report.limits.length >= 4);

  const rendered = formatStatus(report);
  assert.match(rendered, /recorded 7/);
  assert.match(rendered, /valid v2 completed 4/);
  assert.match(rendered, /legacy 2/);
  assert.match(rendered, /fresh 3 · stale 2 · unknown 2/);
});

test('empty directory, error-only composition and text/JSON parity are explicit', async (t) => {
  const root = workspace(t);
  const emptyDir = join(root, 'empty');
  mkdirSync(emptyDir, { recursive: true });
  const targetsPath = writeJson(join(root, 'targets.json'), { targets: [{ name: 'x' }] });
  const emptyReport = await computeStatus({ cellsDir: emptyDir, targetsPath, now: NOW });
  assert.equal(emptyReport.quality.recorded, 0);
  assert.equal(emptyReport.quality.damaged, 0);
  assert.equal(emptyReport.diagnostics.empty, true);
  assert.deepEqual(emptyReport.versions, []);
  assert.match(formatStatus(emptyReport), /no readable cells/i);

  const errDir = join(root, 'err-only');
  writeV2(errDir, { name: 'x', dsh: '0.4.0', composition: 'headless', outcome: 'error', at: '2026-12-27T00:00:00.000Z' });
  const errReport = await computeStatus({ cellsDir: errDir, targetsPath, now: NOW, staleDays: 14 });
  assert.equal(errReport.plugins.covered, 1);
  assert.equal(errReport.plugins.recorded, 1);
  assert.equal(errReport.plugins.validV2, 0);
  assert.deepEqual(errReport.plugins.withoutValidV2, ['x']);
  assert.deepEqual(errReport.plugins.legacyOnly, [], 'error v2 is infrastructure error, not legacy');
  assert.deepEqual(errReport.versions[0].missingCompositions, ['web']);
  assert.deepEqual(errReport.versions[0].missingValidCompositions, ['headless', 'web']);
  assert.equal(errReport.quality.infrastructureErrors, 1);
  assert.equal(errReport.quality.freshness.fresh, 1);

  const text = formatStatus(errReport);
  assert.match(text, /0\.4\.0/);
  assert.match(text, /recorded/);
  assert.match(text, /fresh/);
  assert.match(text, /stale/);
  assert.match(text, /legacy/);
  assert.match(text, /recommendation-eligible/);
});

test('CLI status --json and text match computeStatus quality semantics', (t) => {
  const root = workspace(t);
  const cellsDir = join(root, 'cells');
  const atFresh = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  writeV2(cellsDir, { name: 'cli-a', dsh: '0.4.0', composition: 'headless', trust: 'verified', at: atFresh });
  writeLegacy(cellsDir, 'old.json', { name: 'cli-b', dsh: '0.4.0', composition: 'web', at: atFresh });
  const targetsPath = writeJson(join(root, 'targets.json'), { targets: [{ name: 'cli-a' }, { name: 'cli-b' }] });

  const jsonRun = spawnSync(process.execPath, [MATRIX_BIN, 'status', '--cells', cellsDir, '--targets', targetsPath, '--json'], { encoding: 'utf8' });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const json = JSON.parse(jsonRun.stdout);
  assert.equal(json.quality.recorded, 2);
  assert.equal(json.quality.legacy, 1);
  assert.equal(json.quality.validV2Completed, 1);
  assert.equal(json.plugins.validV2, 1);

  const textRun = spawnSync(process.execPath, [MATRIX_BIN, 'status', '--cells', cellsDir, '--targets', targetsPath], { encoding: 'utf8' });
  assert.equal(textRun.status, 0, textRun.stderr);
  assert.match(textRun.stdout, /0\.4\.0/);
  assert.match(textRun.stdout, /legacy/);
  assert.equal(relative(root, cellsDir), 'cells');
});

test('damaged diagnostics strip the cellsDir prefix even when it sits under a /Users/<name> path', async (t) => {
  const root = workspace(t);
  const cellsDir = join(root, 'Users', 'alice', 'profile-cells');
  mkdirSync(cellsDir, { recursive: true });
  writeFileSync(join(cellsDir, 'broken.json'), '{bad');
  const targetsPath = writeJson(join(root, 'targets.json'), { targets: [] });
  const report = await computeStatus({ cellsDir, targetsPath, now: NOW });
  assert.equal(report.quality.damaged, 1);
  assert.equal(report.diagnostics.damagedFiles.length, 1);
  const diagText = JSON.stringify(report.diagnostics);
  assert.equal(diagText.includes(root), false, 'diagnostics must not retain absolute root path prefix');
  assert.equal(diagText.includes('alice'), false, 'diagnostics must not retain username path segment');
  assert.equal(report.diagnostics.damagedFiles[0].path, 'broken.json');
});

test('status rejects invalid staleDays in API and CLI and keeps untargeted/legacyOnly text visible', async (t) => {
  const root = workspace(t);
  const cellsDir = join(root, 'cells');
  writeV2(cellsDir, { name: 'extra-plugin', dsh: '0.4.0', composition: 'headless' });
  writeLegacy(cellsDir, 'legacy.json', { name: 'old-only', dsh: '0.4.0', composition: 'headless', at: '2026-12-20T00:00:00.000Z' });
  const targetsPath = writeJson(join(root, 'targets.json'), { targets: [{ name: 'old-only' }] });

  for (const bad of [NaN, Infinity, -1, '14']) {
    await assert.rejects(computeStatus({ cellsDir, targetsPath, staleDays: bad }), (error) => error.code === 'STATUS_INPUT_INVALID');
  }
  const cliBad = spawnSync(process.execPath, [MATRIX_BIN, 'status', '--cells', cellsDir, '--targets', targetsPath, '--stale-days', 'abc'], { encoding: 'utf8' });
  assert.equal(cliBad.status, 2);
  assert.match(cliBad.stderr, /STATUS_INPUT_INVALID/);

  const report = await computeStatus({ cellsDir, targetsPath, now: NOW });
  assert.deepEqual(report.plugins.untargetedCells, ['extra-plugin']);
  assert.deepEqual(report.plugins.legacyOnly, ['old-only']);
  const text = formatStatus(report);
  assert.match(text, /untargeted: extra-plugin/);
  assert.match(text, /legacy-only: old-only/);
});

test('timestampIssues redact path-like legacy fields in JSON and text output', async (t) => {
  const root = workspace(t);
  const cellsDir = join(root, 'cells');
  writeLegacy(cellsDir, 'bad-at.json', { name: 'path-at', dsh: '0.4.0', composition: 'headless', at: '/Users/alice/secret/timestamp.txt' });
  const report = await computeStatus({ cellsDir, targetsPath: join(root, 'missing-targets.json'), now: NOW });
  assert.equal(report.diagnostics.timestampIssues.length, 1);
  assert.equal(report.diagnostics.timestampIssues[0].reason, 'missing-or-invalid-timestamp');
  assert.equal(JSON.stringify(report.diagnostics).includes('alice'), false);
  const text = formatStatus(report);
  assert.equal(text.includes('/Users/alice'), false, 'text must not echo path-like legacy run.at verbatim');
  assert.equal(text.includes('alice'), false);
});
