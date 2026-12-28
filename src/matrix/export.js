import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { ToolError } from '../shared/errors.js';
import { PROBE_VERSION } from '../shared/version.js';
import { stableStringify, sha256 } from '../shared/hash.js';
import { readCells, writeCell } from './cells.js';
import { buildIndex } from './index.js';
import { buildManifest } from './manifest.js';
import { validateCell, validateIndex, validateManifest } from './schema.js';
import { sanitizeCellForPublish, sanitizeForPublish, sanitizeText } from './sanitize.js';
import { recommendationEligible } from './cell.js';

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

function filesUnder(dir) {
  const files = [];
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(relative(dir, path).replace(/\\/g, '/'));
    }
  }
  walk(dir);
  return files.sort();
}

function buildAggregate(index, sourceRunId) {
  const aggregate = {
    schemaVersion: 2,
    generatedAt: index.generatedAt,
    sourceRunId,
    dshVersions: index.dshVersions,
    plugins: index.plugins.length,
    versions: {},
  };
  for (const plugin of index.plugins) {
    for (const version of plugin.versions) {
      for (const cell of version.cells) {
        if (!aggregate.versions[cell.dsh]) aggregate.versions[cell.dsh] = {};
        aggregate.versions[cell.dsh][cell.status] = (aggregate.versions[cell.dsh][cell.status] || 0) + 1;
      }
    }
  }
  return aggregate;
}

export async function exportPublicArtifact({ cellsDir, conflictsPath, outDir, runId, generatedAt = new Date().toISOString(), expectedCells, allowPartial = false }) {
  if (expectedCells !== undefined && (!Number.isSafeInteger(expectedCells) || expectedCells < 0)) {
    throw new ToolError('EXPORT_CELL_COUNT_MISMATCH', 'expectedCells must be a non-negative safe integer when provided.');
  }
  const reads = readCells(cellsDir);
  const invalid = reads.filter((entry) => !entry.ok);
  if (invalid.length > 0) throw new ToolError('EXPORT_INPUT_INVALID', `Cannot read ${invalid.length} cell file(s).`);
  if (reads.some((entry) => entry.kind === 'legacy-v1')) throw new ToolError('EXPORT_INPUT_INVALID', 'Legacy cells cannot be republished as v2 evidence.');
  const v2Entries = reads.filter((entry) => entry.kind === 'v2');
  const completedEntries = v2Entries.filter((entry) => entry.cell.run?.outcome === 'completed');
  const errorEntries = v2Entries.filter((entry) => entry.cell.run?.outcome === 'error');
  if (completedEntries.length + errorEntries.length !== v2Entries.length) {
    throw new ToolError('EXPORT_INPUT_INVALID', 'Only completed or infrastructure-error v2 cells are recognized.');
  }
  const totalAvailable = completedEntries.length + errorEntries.length;
  if (!allowPartial && errorEntries.length > 0) {
    throw new ToolError('EXPORT_INCOMPLETE', `Strict export refuses ${errorEntries.length} error cell(s) alongside ${completedEntries.length} completed cell(s); pass allowPartial (CLI --allow-partial) to publish a partial artifact with an explicit omission ledger.`);
  }
  if (expectedCells !== undefined && expectedCells < totalAvailable) {
    throw new ToolError('EXPORT_CELL_COUNT_MISMATCH', `Expected ${expectedCells} cells is smaller than ${totalAvailable} available cell(s); refusing to drop cells silently.`);
  }
  const notRunCells = expectedCells !== undefined ? expectedCells - totalAvailable : 0;
  const targetCount = expectedCells ?? totalAvailable;
  const isPartial = allowPartial && (errorEntries.length > 0 || notRunCells > 0);
  if (!isPartial && expectedCells !== undefined && completedEntries.length !== expectedCells) {
    throw new ToolError('EXPORT_CELL_COUNT_MISMATCH', `Expected ${expectedCells} cells, found ${completedEntries.length}.`);
  }
  const cells = completedEntries.map((entry) => {
    const clean = sanitizeCellForPublish(entry.cell);
    if (isPartial) {
      clean.partial = true;
      clean.recommendationEligible = false;
    }
    return clean;
  });
  if (!runId) throw new ToolError('EXPORT_INPUT_INVALID', 'runId is required.');
  if (!existsSync(conflictsPath)) throw new ToolError('EXPORT_INPUT_INVALID', 'The computed conflicts artifact is required.');
  const conflicts = sanitizeForPublish(readJson(conflictsPath));
  if (conflicts.schemaVersion !== 2) throw new ToolError('EXPORT_INPUT_INVALID', 'Conflicts must use schema v2.');
  const index = buildIndex(cells, {
    generatedAt,
    source: {
      runId,
      conflicts,
      ...(isPartial ? {
        partial: true,
        partialCounts: {
          expectedCells: targetCount,
          exportedCells: cells.length,
          omittedErrorCells: errorEntries.length,
          notRunCells,
        },
      } : {}),
    },
  });
  const aggregate = buildAggregate(index, runId);
  const sourceManifest = reads.find((entry) => entry.kind === 'run-manifest')?.manifest;
  const parent = dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, '.export-'));
  try {
    mkdirSync(join(staging, 'cells'), { recursive: true });
    for (const cell of cells) writeCell(join(staging, 'cells'), cell);
    writeJson(join(staging, 'index', 'latest.json'), index);
    writeJson(join(staging, 'index', 'conflicts.json'), conflicts);
    writeJson(join(staging, 'aggregate.json'), aggregate);
    if (isPartial) {
      writeJson(join(staging, 'index', 'omissions.json'), {
        schemaVersion: 1,
        mode: 'partial',
        generatedAt,
        expectedCells: targetCount,
        exportedCells: cells.length,
        omittedErrorCells: errorEntries.length,
        notRunCells,
        recommendationEligible: false,
        errors: errorEntries.map((entry) => ({
          cacheKey: entry.cell.cacheKey,
          plugin: entry.cell.plugin.name,
          dsh: entry.cell.dsh.version,
          composition: entry.cell.dsh.composition,
          code: String(entry.cell.run.error?.code || 'PROBE_FAILED'),
          message: sanitizeText(String(entry.cell.run.error?.message || 'The probe could not complete.')),
          at: entry.cell.run.at,
        })).sort((a, b) => a.cacheKey.localeCompare(b.cacheKey)),
      });
    }
    const artifacts = filesUnder(staging).map((path) => {
      const bytes = readFileSync(join(staging, path));
      return { path, bytes: bytes.length, sha256: sha256(bytes) };
    });
    const manifest = buildManifest({
      runId,
      generatedAt,
      probeVersion: PROBE_VERSION,
      inputs: { targetMode: sourceManifest?.targetMode || 'pinned', expectedCells: targetCount, inputs: sourceManifest?.inputs || index.plugins.map((plugin) => plugin.name) },
      artifacts,
    });
    manifest.targetMode = sourceManifest?.targetMode || 'pinned';
    manifest.inputs = sourceManifest?.inputs || index.plugins.map((plugin) => plugin.name);
    manifest.cellCount = cells.length;
    if (isPartial) {
      manifest.expectedCells = targetCount;
      manifest.partial = {
        enabled: true,
        expectedCells: targetCount,
        exportedCells: cells.length,
        omittedErrorCells: errorEntries.length,
        notRunCells,
        recommendationEligible: false,
      };
    } else if (expectedCells !== undefined) {
      manifest.expectedCells = expectedCells;
    }
    writeJson(join(staging, 'manifest.json'), manifest);
    const verification = await verifyPublicArtifact({ dir: staging });
    if (!verification.ok) throw new ToolError('EXPORT_INPUT_INVALID', verification.errors.join('; '));
    const backup = `${outDir}.backup-${Date.now()}`;
    if (existsSync(outDir)) renameSync(outDir, backup);
    try {
      renameSync(staging, outDir);
      rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, outDir);
      throw error;
    }
    return { manifest, filesWritten: artifacts.length + 1, cells: cells.length };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyPublicArtifact({ dir }) {
  const errors = [];
  try {
    const manifest = readJson(join(dir, 'manifest.json'));
    const manifestValidation = validateManifest(manifest);
    if (!manifestValidation.ok) errors.push(...manifestValidation.errors);
    const declared = new Set(manifest.artifacts.map((artifact) => artifact.path));
    const actual = new Set(filesUnder(dir).filter((path) => path !== 'manifest.json'));
    for (const path of declared) {
      if (!actual.has(path)) {
        errors.push(`artifact is missing: ${path}`);
        continue;
      }
      const expected = manifest.artifacts.find((artifact) => artifact.path === path);
      const bytes = readFileSync(join(dir, path));
      if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) errors.push(`artifact hash mismatch: ${path}`);
    }
    for (const path of actual) if (!declared.has(path)) errors.push(`undeclared artifact: ${path}`);

    const index = readJson(join(dir, 'index', 'latest.json'));
    const indexValidation = validateIndex(index);
    if (!indexValidation.ok) errors.push(...indexValidation.errors);
    const conflicts = readJson(join(dir, 'index', 'conflicts.json'));
    if (conflicts.schemaVersion !== 2) errors.push('conflicts.schemaVersion must be 2');
    const cellsDirPath = join(dir, 'cells');
    const declaresCellFiles = manifest.artifacts.some((artifact) => typeof artifact.path === 'string' && artifact.path.startsWith('cells/'));
    if (!existsSync(cellsDirPath) && declaresCellFiles) errors.push('cells directory is missing');
    const reads = existsSync(cellsDirPath) ? readCells(cellsDirPath) : [];
    const invalid = reads.filter((entry) => !entry.ok);
    if (invalid.length > 0) errors.push(`${invalid.length} damaged public cell(s)`);
    const nonV2 = reads.filter((entry) => entry.ok && entry.kind !== 'v2');
    if (nonV2.length > 0) errors.push(`${nonV2.length} non-v2 file(s) are not allowed in public cells/ (legacy cells and run-manifest files belong outside exported cells)`);
    const cells = reads.filter((entry) => entry.kind === 'v2').map((entry) => entry.cell);
    for (const cell of cells) {
      const validation = validateCell(cell);
      if (!validation.ok) errors.push(...validation.errors);
    }
    const partial = manifest.partial;
    if (partial !== undefined) {
      if (!partial || typeof partial !== 'object' || partial.enabled !== true) {
        errors.push('manifest.partial must be an object with enabled: true');
      } else {
        if (partial.recommendationEligible !== false) errors.push('partial.recommendationEligible must be false');
        if (index.source?.partial !== true) errors.push('partial artifact index.source.partial must be true');
        const expectedSourceCounts = {
          expectedCells: partial.expectedCells,
          exportedCells: partial.exportedCells,
          omittedErrorCells: partial.omittedErrorCells,
          notRunCells: partial.notRunCells,
        };
        if (!index.source?.partialCounts || typeof index.source.partialCounts !== 'object'
          || stableStringify(index.source.partialCounts) !== stableStringify(expectedSourceCounts)) {
          errors.push('partial artifact index.source.partialCounts must match manifest.partial counts');
        }
        for (const cell of cells) {
          if (cell.partial !== true || cell.recommendationEligible !== false || recommendationEligible(cell) !== false) {
            errors.push(`partial artifact cell is marked recommendation-eligible: ${cell.cacheKey}`);
          }
        }
        if (!manifest.artifacts.some((artifact) => artifact.path === 'index/omissions.json')) {
          errors.push('partial artifact must declare index/omissions.json in manifest.artifacts');
        }
        let omissions;
        try { omissions = readJson(join(dir, 'index', 'omissions.json')); } catch { omissions = undefined; }
        if (!omissions || omissions.schemaVersion !== 1 || omissions.mode !== 'partial'
          || omissions.recommendationEligible !== false || !Array.isArray(omissions.errors)) {
          errors.push('index/omissions.json is invalid or not marked non-recommendable');
        } else {
          if (partial.exportedCells !== cells.length || omissions.exportedCells !== cells.length) {
            errors.push('partial exportedCells does not match exported cells');
          }
          if (partial.omittedErrorCells !== omissions.omittedErrorCells || partial.omittedErrorCells !== omissions.errors.length) {
            errors.push('partial omittedErrorCells does not match omissions ledger');
          }
          if (partial.notRunCells !== omissions.notRunCells) errors.push('partial notRunCells mismatch');
          if (partial.expectedCells !== omissions.expectedCells || manifest.expectedCells !== partial.expectedCells) {
            errors.push('partial expectedCells mismatch between manifest and omissions');
          }
          for (const field of ['expectedCells', 'exportedCells', 'omittedErrorCells', 'notRunCells']) {
            if (!Number.isInteger(partial[field]) || partial[field] < 0) errors.push(`partial.${field} must be a non-negative integer`);
          }
          if (partial.expectedCells !== cells.length + partial.omittedErrorCells + partial.notRunCells) {
            errors.push('partial counts must satisfy expectedCells = exported + omittedError + notRun');
          }
          if (!(partial.omittedErrorCells + partial.notRunCells > 0)) {
            errors.push('partial artifact with zero omissions must not use partial markers');
          }
        }
      }
    } else {
      if (index.source?.partial !== undefined || index.source?.partialCounts !== undefined) {
        errors.push('strict artifact index.source must not carry partial source markers');
      }
      if (cells.some((cell) => cell.partial === true || cell.recommendationEligible === false)) {
        errors.push('strict artifact cells must not carry partial markers');
      }
      if (manifest.artifacts.some((artifact) => artifact.path === 'index/omissions.json')) {
        errors.push('strict artifact must not declare index/omissions.json');
      }
      if (manifest.expectedCells !== undefined && manifest.expectedCells !== cells.length) {
        errors.push(`expected cell count mismatch: ${manifest.expectedCells} vs ${cells.length}`);
      }
    }
    if (manifest.cellCount !== cells.length) errors.push(`cell count mismatch: manifest ${manifest.cellCount}, actual ${cells.length}`);
    const expectedIndex = buildIndex(cells, { generatedAt: index.generatedAt, source: index.source });
    if (stableStringify(expectedIndex) !== stableStringify(index)) errors.push('index does not match the public cells');
    const expectedAggregate = buildAggregate(index, manifest.runId);
    const aggregate = readJson(join(dir, 'aggregate.json'));
    if (stableStringify(expectedAggregate) !== stableStringify(aggregate)) errors.push('aggregate does not match the index');
  } catch (error) {
    errors.push(error.message);
  }
  return { ok: errors.length === 0, errors };
}
