import { stableStringify, sha256 } from '../shared/hash.js';
import { ToolError } from '../shared/errors.js';
import { CELL_SCHEMA_VERSION } from '../shared/version.js';

export const OBSERVATION_IDENTITY_VERSION = 1;
export const PROBE_ADAPTER_CAPABILITY = 'dsh-probe-adapter-v1';

export function expectedIsolationForBackend(backend = 'auto') {
  if (backend === 'auto' || backend === 'docker') return 'docker';
  if (backend === 'host-unsafe') return 'host-unsafe';
  throw new ToolError('ISOLATION_UNSUPPORTED', `Unsupported probe backend: ${backend}`);
}

export function buildObservationIdentity({ tools = false, backend = 'auto' } = {}) {
  const isolation = expectedIsolationForBackend(backend);
  return {
    version: OBSERVATION_IDENTITY_VERSION,
    tools: Boolean(tools),
    backend: isolation,
    isolation,
    adapter: PROBE_ADAPTER_CAPABILITY,
  };
}

function isValidIdentity(identity) {
  return identity !== null && typeof identity === 'object' && !Array.isArray(identity)
    && identity.version === OBSERVATION_IDENTITY_VERSION
    && typeof identity.tools === 'boolean'
    && typeof identity.backend === 'string' && identity.backend.length > 0
    && typeof identity.isolation === 'string' && identity.isolation.length > 0
    && typeof identity.adapter === 'string' && identity.adapter.length > 0;
}

export function cacheKeyFor({ artifact, dshVersion, composition, probeVersion, schemaVersion = CELL_SCHEMA_VERSION, identity }) {
  const integrityOrSourceDigest = artifact?.integrity ?? artifact?.sourceDigest;
  if (!artifact?.name || !artifact?.resolvedVersion || !integrityOrSourceDigest || !dshVersion || !composition || !probeVersion) {
    throw new ToolError('CACHE_INPUT_INVALID', 'A reproducible cache key needs artifact, DSH, composition, probe, and integrity inputs.');
  }
  if (identity !== undefined && !isValidIdentity(identity)) {
    throw new ToolError('CACHE_INPUT_INVALID', 'Observation identity needs version, boolean tools, and non-empty backend, isolation, and adapter strings.');
  }
  return sha256(stableStringify({
    name: artifact.name,
    resolvedVersion: artifact.resolvedVersion,
    integrityOrSourceDigest,
    dshVersion,
    composition,
    probeVersion,
    cellSchemaVersion: schemaVersion,
    ...(identity !== undefined ? {
      identity: {
        version: identity.version,
        tools: identity.tools,
        backend: identity.backend,
        isolation: identity.isolation,
        adapter: identity.adapter,
      },
    } : {}),
  }));
}
