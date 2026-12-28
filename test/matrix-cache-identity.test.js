import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cacheModule from '../src/matrix/cache.js';
import { createCell } from '../src/matrix/cell.js';
import { validateCell } from '../src/matrix/schema.js';
import { cellFilePath, readCells, writeCell } from '../src/matrix/cells.js';
import { runMatrix } from '../src/matrix/run.js';
import { applyVerification, createVerificationProbe, verifyCells } from '../src/matrix/verify.js';
import { artifact123, cellInput, completedObservation } from './matrix-helpers.js';

const { cacheKeyFor, buildObservationIdentity, OBSERVATION_IDENTITY_VERSION, PROBE_ADAPTER_CAPABILITY } = cacheModule;

const LEGACY_KEY = 'e99c4302640bb861577bae67f4ddc76b56a046931062d130d79964dd6d31b823';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cache-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function baseIdentityInput() {
  return { artifact: artifact123(), dshVersion: '0.2.0-rc.2', composition: 'headless', probeVersion: '0.4.0' };
}

test('legacy cacheKeyFor stays byte-identical while observation identity separates tools, isolation, and adapter', () => {
  const base = baseIdentityInput();
  assert.equal(cacheKeyFor(base), LEGACY_KEY, 'omitting identity must preserve the legacy v2 key algorithm');
  assert.equal(OBSERVATION_IDENTITY_VERSION, 1);

  const dockerTools = buildObservationIdentity({ tools: true, backend: 'auto' });
  assert.deepEqual(dockerTools, {
    version: 1,
    tools: true,
    backend: 'docker',
    isolation: 'docker',
    adapter: PROBE_ADAPTER_CAPABILITY,
  });
  const dockerNoTools = buildObservationIdentity({ tools: false, backend: 'auto' });
  assert.deepEqual(dockerNoTools, { ...dockerTools, tools: false });
  const hostNoTools = buildObservationIdentity({ tools: false, backend: 'host-unsafe' });
  assert.deepEqual(hostNoTools, { ...dockerTools, tools: false, backend: 'host-unsafe', isolation: 'host-unsafe' });

  const dockerNoToolsKey = cacheKeyFor({ ...base, identity: dockerNoTools });
  assert.notEqual(dockerNoToolsKey, LEGACY_KEY);
  const variants = [
    dockerTools,
    { ...dockerTools, adapter: 'different-adapter' },
    hostNoTools,
  ];
  const keys = new Set([dockerNoToolsKey, ...variants.map((identity) => cacheKeyFor({ ...base, identity }))]);
  assert.equal(keys.size, 4, 'tools, adapter, and isolation must each produce distinct keys');
  assert.notEqual(
    cacheKeyFor({ ...base, composition: 'web', identity: { ...dockerNoTools, tools: false } }),
    cacheKeyFor({ ...base, composition: 'web', identity: { ...dockerNoTools, tools: true } }),
  );
  assert.equal(
    cacheKeyFor({ ...base, identity: { ...dockerNoTools, backend: 'host-unsafe', isolation: 'docker' } }) !== cacheKeyFor({ ...base, identity: dockerNoTools }),
    true,
    'backend string also participates in the key',
  );

  for (const identity of [
    {},
    { ...dockerTools, version: 99 },
    { ...dockerTools, tools: undefined },
    { ...dockerTools, tools: 'true' },
    { ...dockerTools, backend: '' },
    { ...dockerTools, isolation: undefined },
    { ...dockerTools, adapter: '' },
  ]) {
    assert.throws(() => cacheKeyFor({ ...base, identity }), (error) => error.code === 'CACHE_INPUT_INVALID');
  }
  assert.throws(() => buildObservationIdentity({ backend: 'mystery' }), (error) => error.code === 'ISOLATION_UNSUPPORTED');
});

test('createCell and validateCell bind probe.identity and reject cross-field tampering while legacy v2 still validates', () => {
  const legacy = createCell(cellInput());
  assert.equal(legacy.probe.identity, undefined);
  assert.equal(legacy.cacheKey, LEGACY_KEY);
  assert.equal(validateCell(legacy).ok, true);

  const identity = buildObservationIdentity({ tools: true, backend: 'docker' });
  const cell = createCell(cellInput({ observationIdentity: identity }));
  assert.deepEqual(cell.probe.identity, identity);
  assert.notEqual(cell.cacheKey, LEGACY_KEY);
  assert.deepEqual(validateCell(cell), { ok: true, errors: [] });

  const mutations = [
    (c) => { c.probe.identity.tools = false; },
    (c) => { c.probe.identity.backend = 'host-unsafe'; },
    (c) => { c.probe.identity.adapter = 'other-adapter'; },
    (c) => { c.probe.identity.version = 2; },
    (c) => { delete c.probe.identity.tools; },
    (c) => { c.probe.isolation = 'host-unsafe'; },
    (c) => { c.probe.identity.isolation = 'host-unsafe'; },
  ];
  for (const mutate of mutations) {
    const copy = structuredClone(cell);
    mutate(copy);
    const result = validateCell(copy);
    assert.equal(result.ok, false, `mutation should fail validation: ${JSON.stringify(mutate)}`);
  }
});

function makeRunServices() {
  const calls = [];
  const services = {
    resolveArtifact: async (target) => ({
      ...artifact123(),
      name: target.name,
      resolvedVersion: target.version || '1.2.3',
      integrity: target.integrity || 'sha512-abc',
    }),
    createProbeEnvironment: async ({ backend }) => ({
      isolation: backend === 'host-unsafe' ? 'host-unsafe' : 'docker',
      async destroy() {},
    }),
    startStub: async () => ({ seen: [], server: { close() {} } }),
    probePackage: async ({ artifact, composition, environment }) => {
      calls.push({ isolation: environment.isolation, composition, toolsEnv: environment });
      const obs = completedObservation();
      obs.loadedVersion = artifact.resolvedVersion;
      obs.result.composition = composition;
      return obs;
    },
  };
  return { calls, services };
}

function runOptions(root, overrides = {}) {
  return {
    targets: [{ name: 'demo', version: '1.2.3', integrity: 'sha512-abc' }],
    targetMode: 'pinned',
    dshVersions: ['0.2.0-rc.2'],
    compositions: ['headless'],
    outDir: join(root, 'out-default'),
    cacheRoot: join(root, 'cache'),
    concurrency: 2,
    useTools: false,
    ...overrides,
  };
}

test('runMatrix reuses only matching observation identity across tools, backend, and isolation, independent of outDir/concurrency', async (t) => {
  const root = workspace(t);
  const r1 = makeRunServices();
  const first = await runMatrix(runOptions(root, { services: r1.services }));
  assert.equal(first.summary.cached, 0);
  assert.equal(first.summary.legacyCacheIgnored, 0);
  assert.equal(r1.calls.length, 1);
  assert.deepEqual(first.cells[0].probe.identity, {
    version: 1,
    tools: false,
    backend: 'docker',
    isolation: 'docker',
    adapter: PROBE_ADAPTER_CAPABILITY,
  });
  const manifest1 = JSON.parse(readFileSync(first.summary.manifestPath, 'utf8'));
  assert.deepEqual(manifest1.observation, first.cells[0].probe.identity);

  const r2 = makeRunServices();
  const second = await runMatrix(runOptions(root, {
    services: r2.services,
    outDir: join(root, 'different-out-dir'),
    concurrency: 4,
  }));
  assert.equal(second.summary.cached, 1);
  assert.equal(r2.calls.length, 0, 'outDir and concurrency must not affect cache identity');

  const r3 = makeRunServices();
  const third = await runMatrix(runOptions(root, { services: r3.services, useTools: true }));
  assert.equal(third.summary.cached, 0, 'no-tools cache must not satisfy a tools request');
  assert.equal(r3.calls.length, 1);
  assert.equal(third.cells[0].probe.identity.tools, true);

  const r4 = makeRunServices();
  const fourth = await runMatrix(runOptions(root, { services: r4.services, useTools: false }));
  assert.equal(fourth.summary.cached, 1, 'tools=true run must not overwrite tools=false cache entry');
  assert.equal(r4.calls.length, 0);

  const r5 = makeRunServices();
  const unsafeRun = await runMatrix(runOptions(root, { services: r5.services, backend: 'host-unsafe' }));
  assert.equal(unsafeRun.summary.cached, 0, 'docker cache must not satisfy unsafe-host request');
  assert.equal(r5.calls.length, 1);
  assert.equal(unsafeRun.cells[0].probe.isolation, 'host-unsafe');
  assert.equal(unsafeRun.cells[0].probe.identity.backend, 'host-unsafe');
  assert.equal(unsafeRun.cells[0].probe.identity.isolation, 'host-unsafe');

  const r6 = makeRunServices();
  const unsafeAgain = await runMatrix(runOptions(root, { services: r6.services, backend: 'host-unsafe' }));
  assert.equal(unsafeAgain.summary.cached, 1);
  assert.equal(r6.calls.length, 0);

  const r7 = makeRunServices();
  const dockerAgain = await runMatrix(runOptions(root, { services: r7.services, backend: 'auto' }));
  assert.equal(dockerAgain.summary.cached, 1, 'unsafe-host cache must never satisfy docker request');
  assert.equal(r7.calls.length, 0);

  await assert.rejects(
    runMatrix(runOptions(root, { services: makeRunServices().services, backend: 'bogus-backend' })),
    (error) => error.code === 'ISOLATION_UNSUPPORTED',
  );
});

test('legacy-key v2 cache files remain readable and untouched but are not reused by runMatrix', async (t) => {
  const root = workspace(t);
  const cacheRoot = join(root, 'cache');
  const legacyCell = createCell(cellInput());
  assert.equal(legacyCell.cacheKey, LEGACY_KEY);
  const legacyPath = writeCell(cacheRoot, legacyCell);
  const beforeBytes = readFileSync(legacyPath, 'utf8');

  const reads = readCells(cacheRoot).filter((entry) => entry.path === legacyPath);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].ok, true);
  assert.equal(reads[0].kind, 'v2');
  assert.equal(reads[0].cell.probe.identity, undefined);

  const { calls, services } = makeRunServices();
  const result = await runMatrix(runOptions(root, { cacheRoot, outDir: join(root, 'out'), services }));
  assert.equal(result.summary.cached, 0);
  assert.equal(result.summary.legacyCacheIgnored, 1);
  assert.equal(calls.length, 1);
  assert.equal(readFileSync(legacyPath, 'utf8'), beforeBytes, 'legacy cache entry must not be rewritten or promoted');
  assert.equal(existsSync(cellFilePath(cacheRoot, result.cells[0])), true);
});

test('createVerificationProbe honors cell tools identity and blocks cross-isolation confirmation of host-unsafe cells', async (t) => {
  const root = workspace(t);
  const captured = [];
  let destroyed = 0;
  const services = {
    resolveArtifact: async (target) => ({
      ...artifact123(),
      resolvedVersion: target.version,
      integrity: target.integrity || 'sha512-abc',
    }),
    createProbeEnvironment: async () => ({
      isolation: 'docker',
      async destroy() { destroyed += 1; },
    }),
    probePackage: async ({ tools, composition }) => {
      captured.push(tools);
      const obs = completedObservation();
      obs.result.composition = composition;
      return obs;
    },
  };

  const noToolsCell = createCell(cellInput({
    observation: { ...completedObservation(), result: { ...completedObservation().result, tools: undefined } },
    observationIdentity: buildObservationIdentity({ tools: false, backend: 'docker' }),
  }));
  const probe = createVerificationProbe({ cacheRoot: join(root, 'verify-cache'), backend: 'auto', services });
  const noToolsObservation = await probe(noToolsCell);
  assert.equal(noToolsObservation.outcome, 'completed');
  assert.deepEqual(captured, [false], 'verification must use the cell observation tools setting, not hardcoded true');

  captured.length = 0;
  const hostCell = createCell(cellInput({
    isolation: 'host-unsafe',
    observationIdentity: buildObservationIdentity({ tools: false, backend: 'host-unsafe' }),
  }));
  const mismatchObservation = await probe(hostCell);
  assert.equal(mismatchObservation.outcome, 'error');
  assert.equal(mismatchObservation.error.code, 'ISOLATION_MISMATCH');
  assert.equal(captured.length, 0, 'mismatched isolation must not run a plugin probe that could be promoted');
  assert.equal(destroyed, 0, 'mismatched verification fails before allocating a probe environment');

  const legacyProbe = createVerificationProbe({
    cacheRoot: join(root, 'verify-cache-legacy'),
    backend: 'docker',
    services,
  });
  await legacyProbe(createCell(cellInput()));
  assert.deepEqual(captured, [true], 'legacy headless cells keep tools=true verification default');

  captured.length = 0;
  const report = await verifyCells({
    cells: [hostCell],
    probe: createVerificationProbe({ cacheRoot: join(root, 'verify-cache-pipeline'), backend: 'auto', services }),
    verifier: { workflow: 'ci', runId: '1', url: 'https://example.test/run/1', probeVersion: hostCell.probe.version },
    concurrency: 1,
  });
  assert.equal(report.checked, 1);
  assert.equal(report.confirmed, 0, 'cross-isolation observation must not be confirmed');
  assert.equal(report.errors, 1);
  assert.equal(report.cells[0].verdict, 'error');
  assert.throws(() => applyVerification(hostCell, report.cells[0], { trustedVerifier: true }), (error) => error.code === 'VERIFICATION_INCOMPLETE');
});

test('createVerificationProbe blocks cross-isolation verification for legacy v2 cells and keeps ISOLATION_MISMATCH on cleanup failure', async (t) => {
  const root = workspace(t);
  let resolveCalls = 0;
  let envCalls = 0;
  let probeCalls = 0;
  let destroyCalls = 0;
  const makeServices = ({ envIsolation = 'docker', destroyThrows = false } = {}) => ({
    resolveArtifact: async (target) => {
      resolveCalls += 1;
      return { ...artifact123(), resolvedVersion: target.version, integrity: target.integrity || 'sha512-abc' };
    },
    createProbeEnvironment: async () => {
      envCalls += 1;
      return {
        isolation: envIsolation,
        async destroy() {
          destroyCalls += 1;
          if (destroyThrows) throw new Error('EPERM removing work dir');
        },
      };
    },
    probePackage: async ({ composition }) => {
      probeCalls += 1;
      const obs = completedObservation();
      obs.result.composition = composition;
      return obs;
    },
  });

  const legacyDocker = createCell(cellInput());
  assert.equal(legacyDocker.probe.identity, undefined);
  assert.equal(legacyDocker.probe.isolation, 'docker');
  const dockerCellHostProbe = createVerificationProbe({
    cacheRoot: join(root, 'v-legacy-host'),
    backend: 'host-unsafe',
    services: makeServices({ envIsolation: 'host-unsafe' }),
  });
  const result1 = await dockerCellHostProbe(legacyDocker);
  assert.equal(result1.outcome, 'error');
  assert.equal(result1.error.code, 'ISOLATION_MISMATCH');
  assert.equal(probeCalls, 0, 'legacy docker cell must not be re-probed on an unsandboxed host');

  const legacyHost = createCell(cellInput({ isolation: 'host-unsafe' }));
  assert.equal(legacyHost.probe.identity, undefined);
  assert.equal(legacyHost.probe.isolation, 'host-unsafe');
  const hostCellDockerProbe = createVerificationProbe({
    cacheRoot: join(root, 'v-legacy-docker'),
    backend: 'auto',
    services: makeServices({ envIsolation: 'docker' }),
  });
  const report = await verifyCells({
    cells: [legacyHost],
    probe: hostCellDockerProbe,
    verifier: { workflow: 'ci', runId: '1', url: 'https://example.test/run/1', probeVersion: legacyHost.probe.version },
    concurrency: 1,
  });
  assert.equal(report.confirmed, 0);
  assert.equal(report.errors, 1);
  assert.equal(report.cells[0].verdict, 'error');
  assert.equal(probeCalls, 0, 'legacy host-unsafe cell must not be promoted by a docker run');
  assert.throws(() => applyVerification(legacyHost, report.cells[0], { trustedVerifier: true }), (error) => error.code === 'VERIFICATION_INCOMPLETE');
  assert.equal(resolveCalls, 0, 'known cross-isolation mismatch must fail before resolving/downloading the artifact');
  assert.equal(envCalls, 0, 'known cross-isolation mismatch must fail before creating a probe environment');

  const identityDocker = createCell(cellInput({
    observationIdentity: buildObservationIdentity({ tools: false, backend: 'docker' }),
  }));
  const oddEnvProbe = createVerificationProbe({
    cacheRoot: join(root, 'v-odd-env'),
    backend: 'docker',
    services: makeServices({ envIsolation: 'host-unsafe', destroyThrows: true }),
  });
  const result2 = await oddEnvProbe(identityDocker);
  assert.equal(result2.outcome, 'error');
  assert.equal(result2.error.code, 'ISOLATION_MISMATCH', 'cleanup rejection must not mask ISOLATION_MISMATCH');
  assert.equal(destroyCalls, 1, 'mismatched environment must still be destroyed once');
  assert.equal(probeCalls, 0);

  const unknownIsolationLegacy = {
    ...legacyDocker,
    probe: { ...legacyDocker.probe, isolation: 'unknown' },
  };
  const unknownProbe = createVerificationProbe({
    cacheRoot: join(root, 'v-unknown-iso'),
    backend: 'docker',
    services: makeServices({ envIsolation: 'docker' }),
  });
  const result3 = await unknownProbe(unknownIsolationLegacy);
  assert.equal(result3.outcome, 'completed', 'legacy cells with unknown isolation keep their prior verification behavior');
  assert.equal(probeCalls, 1);
});

test('runMatrix keeps probe.identity backend and isolation consistent with actual environment isolation', async (t) => {
  const root = workspace(t);
  const services = makeRunServices().services;
  services.createProbeEnvironment = async () => ({ isolation: 'host-unsafe', async destroy() {} });
  const result = await runMatrix(runOptions(root, {
    services,
    backend: 'auto',
    useTools: false,
  }));
  const cell = result.cells[0];
  assert.equal(cell.probe.isolation, 'host-unsafe');
  assert.equal(cell.probe.identity.isolation, 'host-unsafe');
  assert.equal(cell.probe.identity.backend, 'host-unsafe');
  assert.deepEqual(validateCell(cell), { ok: true, errors: [] });
});
