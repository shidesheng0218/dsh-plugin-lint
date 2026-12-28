import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { readCells } from './cells.js';
import { validateCell } from './schema.js';
import { recommendationEligible } from './cell.js';
import { sanitizeText } from './sanitize.js';
import { ToolError } from '../shared/errors.js';

const REGISTRY = 'https://registry.npmjs.org/';
const COMPOSITIONS = ['headless', 'web'];
const DAY_MS = 24 * 60 * 60 * 1000;

const LIMITS = [
  'Recorded (and legacy-compatible covered) counts targets with any readable cell, including legacy and infrastructure-error records; it is not verified compatibility.',
  'Per-cell freshness (fresh/stale/unknown) uses each cell run.at against staleDays and is independent of trust: a cell can be fresh and self-reported, or verified and stale.',
  'newestAt, ageDays, and stale at version level describe only the newest readable record for compatibility and can mask older stale cells in the same version.',
  'recommendationEligible reuses the single-cell eligibility function (verified, pinned integrity, matching loaded version, active, within its max age); it is not a final profile upgrade recommendation, which still requires matching exact DSH version and composition.',
  'Web readiness means the web server reported ready, not that the browser client half rendered or worked (see clientHalf on each cell).',
  'Observation time (run.at) is separate from export, sync, or status generation time; syncing or exporting never refreshes an observation timestamp.',
];

function readJson(path) {
  if (typeof path !== 'string' || !existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

function registryUrl(name) {
  return REGISTRY + encodeURIComponent(name);
}

async function fetchPackument(name, fetchImpl) {
  const response = await fetchImpl(registryUrl(name), {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response || response.ok === false) throw new Error('registry returned ' + (response?.status ?? 'no response'));
  return response.json();
}

function isLegacyEntry(entry) {
  return entry.kind === 'legacy-v1' || entry.cell.run?.trust === 'legacy-unpinned' || Boolean(entry.cell.migration);
}

function isValidV2Completed(entry) {
  return entry.kind === 'v2'
    && entry.cell.schemaVersion === 2
    && entry.cell.run?.outcome === 'completed'
    && validateCell(entry.cell).ok;
}

function freshnessBucket(cell, now, staleDays) {
  const raw = cell.run?.at;
  const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) return { bucket: 'unknown', issue: 'missing-or-invalid-timestamp' };
  if (ms > now) return { bucket: 'unknown', issue: 'future-timestamp' };
  if (now - ms > staleDays * DAY_MS) return { bucket: 'stale' };
  return { bucket: 'fresh' };
}

function summarizeQuality(entries, now, staleDays) {
  const out = {
    recorded: entries.length,
    validV2Completed: 0,
    identityBound: 0,
    legacy: 0,
    infrastructureErrors: 0,
    verified: 0,
    selfReported: 0,
    recommendationEligible: 0,
    freshness: { fresh: 0, stale: 0, unknown: 0 },
  };
  for (const entry of entries) {
    const cell = entry.cell;
    if (isLegacyEntry(entry)) out.legacy += 1;
    else if (cell.run?.outcome === 'error') out.infrastructureErrors += 1;
    else if (isValidV2Completed(entry)) {
      out.validV2Completed += 1;
      if (cell.probe?.identity) out.identityBound += 1;
      if (cell.run.trust === 'verified') out.verified += 1;
      if (cell.run.trust === 'self-reported') out.selfReported += 1;
    }
    if (recommendationEligible(cell, { now })) out.recommendationEligible += 1;
    out.freshness[freshnessBucket(cell, now, staleDays).bucket] += 1;
  }
  return out;
}

function withCompositions(entries, now, staleDays) {
  const quality = summarizeQuality(entries, now, staleDays);
  quality.compositions = {
    headless: summarizeQuality(entries.filter((entry) => entry.cell.dsh?.composition === 'headless'), now, staleDays),
    web: summarizeQuality(entries.filter((entry) => entry.cell.dsh?.composition === 'web'), now, staleDays),
  };
  return quality;
}

function summarizeVersions(entries, versionsFile, now, staleDays) {
  const channelByVersion = new Map();
  for (const entry of versionsFile?.versions || []) {
    if (entry && typeof entry.version === 'string') channelByVersion.set(entry.version, entry.channel);
  }
  const grouped = new Map();
  for (const entry of entries) {
    const version = entry.cell.dsh?.version;
    if (typeof version !== 'string') continue;
    if (!grouped.has(version)) grouped.set(version, []);
    grouped.get(version).push(entry);
  }
  const versions = [];
  for (const [version, group] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const timestamps = group.map((entry) => Date.parse(entry.cell.run?.at)).filter(Number.isFinite);
    const newestAtMs = timestamps.length ? Math.max(...timestamps) : undefined;
    const newestAt = newestAtMs === undefined ? null : new Date(newestAtMs).toISOString();
    const ageDays = newestAtMs === undefined ? null : Math.floor((now - newestAtMs) / DAY_MS);
    const present = new Set(group.map((entry) => entry.cell.dsh?.composition));
    const validCompositions = new Set(group.filter(isValidV2Completed).map((entry) => entry.cell.dsh?.composition));
    versions.push({
      version,
      channel: channelByVersion.get(version) ?? null,
      cells: group.length,
      newestAt,
      ageDays,
      stale: ageDays !== null && ageDays > staleDays,
      active: group.filter((entry) => entry.cell.result?.status === 'active').length,
      rejected: group.filter((entry) => entry.cell.result?.status === 'rejected-by-host').length,
      errors: group.filter((entry) => entry.cell.run?.outcome === 'error').length,
      missingCompositions: COMPOSITIONS.filter((mode) => !present.has(mode)),
      missingValidCompositions: COMPOSITIONS.filter((mode) => !validCompositions.has(mode)),
      quality: withCompositions(group, now, staleDays),
    });
  }
  return versions;
}

function summarizePlugins(entries, targetsFile, now) {
  const targets = (targetsFile?.targets || []).map((entry) => entry?.name).filter((name) => typeof name === 'string');
  const coveredNames = new Set(entries.map((entry) => entry.cell.plugin?.name).filter(Boolean));
  const targetSet = new Set(targets);
  const missingTargets = targets.filter((name) => !coveredNames.has(name));
  const untargetedCells = [...coveredNames].filter((name) => !targetSet.has(name)).sort();
  let validV2 = 0;
  let recommendable = 0;
  const withoutValidV2 = [];
  const legacyOnly = [];
  for (const name of targets) {
    const owned = entries.filter((entry) => entry.cell.plugin?.name === name);
    const hasValidV2 = owned.some(isValidV2Completed);
    const hasEligible = owned.some((entry) => recommendationEligible(entry.cell, { now }));
    if (hasValidV2) validV2 += 1;
    else withoutValidV2.push(name);
    if (hasEligible) recommendable += 1;
    if (owned.length > 0 && owned.every(isLegacyEntry)) legacyOnly.push(name);
  }
  return {
    targets: targets.length,
    covered: targets.length - missingTargets.length,
    recorded: targets.length - missingTargets.length,
    validV2,
    recommendationEligible: recommendable,
    missingTargets,
    withoutValidV2,
    legacyOnly,
    untargetedCells,
  };
}

async function registryDrift(fetchImpl, coveredVersions) {
  const packument = await fetchPackument('@deepseek-ai/dsh', fetchImpl);
  const tags = packument?.['dist-tags'] || {};
  const covered = new Set(coveredVersions);
  const registry = {
    latest: tags.latest ?? null,
    next: tags.next ?? null,
    alpha: tags.alpha ?? null,
    drift: [],
  };
  for (const tag of ['latest', 'next', 'alpha']) {
    const version = tags[tag];
    if (typeof version === 'string' && !covered.has(version)) {
      registry.drift.push(`${tag} ${version} not covered`);
    }
  }
  return registry;
}

export async function computeStatus({
  cellsDir,
  targetsPath,
  versionsPath,
  registry = false,
  staleDays = 14,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  dsh = '@deepseek-ai/dsh',
} = {}) {
  if (!Number.isFinite(staleDays) || staleDays < 0) {
    throw new ToolError('STATUS_INPUT_INVALID', 'staleDays must be a non-negative finite number.');
  }
  const reads = readCells(cellsDir);
  const damaged = reads.filter((entry) => !entry.ok);
  const entries = reads.filter((entry) => entry.ok && entry.kind !== 'run-manifest');
  const versionsFile = readJson(versionsPath);
  const targetsFile = readJson(targetsPath);
  const versions = summarizeVersions(entries, versionsFile, now, staleDays);
  const plugins = summarizePlugins(entries, targetsFile, now);
  const quality = withCompositions(entries, now, staleDays);
  quality.damaged = damaged.length;

  const timestampIssues = [];
  const cleanField = (value, fallback) => sanitizeText(String(value ?? fallback).split(cellsDir).join('.'));
  for (const entry of entries) {
    const issue = freshnessBucket(entry.cell, now, staleDays).issue;
    if (!issue) continue;
    timestampIssues.push({
      plugin: cleanField(entry.cell.plugin?.name, 'unknown').slice(0, 120),
      dsh: cleanField(entry.cell.dsh?.version, 'unknown').slice(0, 80),
      composition: cleanField(entry.cell.dsh?.composition, 'unknown').slice(0, 40),
      at: typeof entry.cell.run?.at === 'string' ? cleanField(entry.cell.run.at, '').slice(0, 120) : null,
      reason: issue,
    });
  }

  const diagnostics = {
    empty: entries.length === 0,
    damagedFiles: damaged.map((entry) => ({
      path: relative(cellsDir, entry.path).replace(/\\/g, '/'),
      code: entry.error?.code || 'CELL_INVALID',
      message: sanitizeText(String(entry.error?.message || 'Unreadable cell file.').split(cellsDir).join('.')),
    })),
    timestampIssues,
  };

  let registryReport = null;
  if (registry) {
    try {
      registryReport = await registryDrift(fetchImpl, versions.map((v) => v.version));
    } catch {
      registryReport = null;
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    cellsDir,
    staleDays,
    versions,
    plugins,
    quality,
    diagnostics,
    limits: LIMITS,
    registry: registryReport,
  };
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function listOrNone(items) {
  return items.length ? items.join(', ') : 'none';
}

function formatQualityLine(quality) {
  return `recorded ${quality.recorded} · valid v2 completed ${quality.validV2Completed} (identity-bound ${quality.identityBound})`
    + ` · legacy ${quality.legacy} · infra-error ${quality.infrastructureErrors}`
    + ` · verified ${quality.verified} · self-reported ${quality.selfReported} · recommendation-eligible ${quality.recommendationEligible}`;
}

function formatFreshnessLine(freshness) {
  return `fresh ${freshness.fresh} · stale ${freshness.stale} · unknown ${freshness.unknown}`;
}

export function formatStatus(report) {
  const lines = [];
  lines.push(`matrix status · ${report.cellsDir} · stale > ${report.staleDays}d`);
  lines.push('');

  if (report.diagnostics?.empty) {
    lines.push(`! no readable cells in ${report.cellsDir}; recorded 0, valid v2 completed 0, verified 0.`);
    lines.push('');
  }

  lines.push(pad('dsh version', 18) + pad('channel', 10) + pad('cells', 6) + pad('active', 7) + pad('rejected', 9) + pad('errors', 7) + pad('newestAge', 10) + 'newestState');
  for (const v of report.versions) {
    const state = v.stale ? `STALE (${v.ageDays}d newest)` : `${v.ageDays === null ? '?' : v.ageDays + 'd'} newest`;
    lines.push(
      pad(v.version, 18)
      + pad(v.channel ?? '-', 10)
      + pad(v.cells, 6)
      + pad(v.active, 7)
      + pad(v.rejected, 9)
      + pad(v.errors, 7)
      + pad(v.ageDays === null ? '?' : v.ageDays + 'd', 10)
      + state,
    );
  }

  if (report.quality) {
    lines.push('');
    lines.push(`quality (all): ${formatQualityLine(report.quality)} · damaged files ${report.quality.damaged}`);
    lines.push(`freshness (all, stale > ${report.staleDays}d): ${formatFreshnessLine(report.quality.freshness)}`);
    for (const v of report.versions) {
      lines.push('');
      lines.push(`  ${v.version} quality: ${formatQualityLine(v.quality)}`);
      lines.push(`  ${v.version} freshness: ${formatFreshnessLine(v.quality.freshness)} · missing valid compositions: ${listOrNone(v.missingValidCompositions)}`);
      for (const mode of COMPOSITIONS) {
        const q = v.quality.compositions[mode];
        lines.push(`    ${pad(mode, 9)} recorded ${q.recorded} · valid v2 completed ${q.validV2Completed} · verified ${q.verified} · recommendation-eligible ${q.recommendationEligible} · ${formatFreshnessLine(q.freshness)}`);
      }
    }
  }

  lines.push('');
  if (report.plugins) {
    const p = report.plugins;
    if (p.validV2 !== undefined) {
      lines.push(`plugins: ${p.recorded}/${p.targets} recorded (incl. legacy) · ${p.validV2} with valid v2 completed · ${p.recommendationEligible} with recommendation-eligible evidence`
        + (p.missingTargets.length ? ` · missing: ${p.missingTargets.join(', ')}` : '')
        + (p.withoutValidV2?.length ? ` · without valid v2: ${p.withoutValidV2.join(', ')}` : '')
        + (p.legacyOnly?.length ? ` · legacy-only: ${p.legacyOnly.join(', ')}` : '')
        + (p.untargetedCells?.length ? ` · untargeted: ${p.untargetedCells.join(', ')}` : ''));
    } else {
      lines.push(`plugins: ${p.covered}/${p.targets} targets covered`
        + (p.missingTargets.length ? ` · missing: ${p.missingTargets.join(', ')}` : '')
        + (p.untargetedCells.length ? ` · untargeted: ${p.untargetedCells.join(', ')}` : ''));
    }
  }

  if (report.diagnostics) {
    const d = report.diagnostics;
    if (d.damagedFiles.length) {
      lines.push(`! damaged cell files (${d.damagedFiles.length}, excluded from recorded):`);
      for (const item of d.damagedFiles.slice(0, 10)) lines.push(`    ${item.path} [${item.code}]`);
      if (d.damagedFiles.length > 10) lines.push(`    ... and ${d.damagedFiles.length - 10} more`);
    }
    if (d.timestampIssues.length) {
      lines.push(`! timestamp issues (${d.timestampIssues.length}, counted in unknown freshness):`);
      for (const item of d.timestampIssues.slice(0, 10)) {
        lines.push(`    ${item.plugin} @ ${item.dsh} (${item.composition}) · ${item.reason} · at=${item.at ?? 'missing'}`);
      }
      if (d.timestampIssues.length > 10) lines.push(`    ... and ${d.timestampIssues.length - 10} more`);
    }
  }

  lines.push('');
  lines.push('limits: fresh/stale reflects observation age only (verified can be stale, self-reported can be fresh);');
  lines.push('recommendation-eligible still needs exact DSH version and composition matching; web ready != client half verified.');

  if (report.registry) {
    lines.push('');
    lines.push(`registry: latest ${report.registry.latest ?? '?'} · next ${report.registry.next ?? '?'} · alpha ${report.registry.alpha ?? '?'}`);
    for (const drift of report.registry.drift) lines.push(`  ! ${drift}`);
  } else {
    lines.push('registry: not fetched (pass --registry)');
  }
  return lines.join('\n');
}
