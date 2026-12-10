# Matrix freshness commands + profile truth engine — design

> Date: 2026-11-18 · Status: draft, awaiting human approval
> Scope: Program A (matrix freshness) + Program B (profile truth engine) from the 2026-11-13 product analysis, as scoped down in conversation on 2026-11-18.

## Intent and why

The project's only compounding asset is boot-verified matrix evidence, but:

1. `matrix/versions.json` pins 0.2.0-rc.2 / 0.2.1-alpha.2 while the registry `latest` is past 0.2.2 — the maintainer has no tool that says "your data is stale, run these targets next".
2. There is no way to compare two matrix runs, so regressions introduced by a new DSH release are invisible until someone reads cells by hand.
3. DSH users (not just plugin authors) get nothing: nothing answers "my installed profile — will it load on DSH X, and do my plugins collide?" The building blocks already exist (`src/upgrade/profile.js`, `src/core/peer.js`, `src/experimental/conflicts.js`) but are not composed.

## Goals

- `dsh-plugin-matrix status` — coverage per DSH version, data age, and drift vs registry dist-tags.
- `dsh-plugin-matrix watch` — resolve dist-tags / fetch plugin metadata, write a refresh queue (and optionally updated `versions.json`).
- `dsh-plugin-matrix diff` — compare two runs: status transitions, new failures, tools/prompt deltas.
- `dsh-plugin-lint --profile <dir> [--dsh-version X]` — per installed plugin: host peer verdict + static conflict candidates (+ optional candidate package).
- Tests + `--help`/README updates for all of the above.

## Non-goals

- Actually running the matrix (watch produces a queue; it never probes).
- Changing `export`/`sync`/`verify` or the cell schema (v2 stays; new fields are additive).
- Panel UI changes (the panel can consume the new outputs later; no `panel/` edits).
- Boot-verifying a profile combination (no Docker invocation from the profile command).
- client-half probe work.

## Anti-goals

- A new top-level bin (both features extend existing bins).
- Recommending DSH versions to upgrade to (the planner keeps its conservative stance).
- Fetching more than packuments (no tarballs, no search API scraping in watch).

## Constraints

- Zero runtime dependencies. Network via global `fetch` with `accept: application/vnd.npm.install-v1+json` (the pattern `scripts/build-report.mjs` already uses), behind try/catch with offline degradation.
- `matrix/cells/`, `matrix/runs/`, `matrix/public/` stay gitignored; nothing reads or writes outside the repo unless the user passes paths.
- Official-package zero-false-positive baseline must stay green.
- The profile command must not mutate the profile (read-only).

## Approaches considered

1. **Status/watch/diff as new subcommands of `dsh-plugin-matrix`, profile scan as a flag on `dsh-plugin-lint`** (chosen). Reuses existing bins and arg parsers; matrix freshness lives next to export/sync/verify; profile verdicts live where E6 already runs.
2. A separate `dsh-profile` bin. Rejected: a sixth bin raises the package's surface for no user benefit; the lint CLI already has `--dsh-version` and phase machinery.
3. Watch runs the matrix itself (auto-refresh). Rejected: turns a metadata tool into a scheduler with Docker side effects; the maintainer runs `run.mjs` manually today and keeps that control.

## Design

### A. Matrix freshness (`dsh-plugin-matrix`)

New module `src/matrix/freshness.js` (pure) + `src/matrix/watch.js` (network). New CLI file `src/matrix/cli.js` holding the command table; `bin/dsh-plugin-matrix.mjs` becomes a thin dispatcher. Existing `export`/`sync`/`verify` logic moves into `cli.js` verbatim — behavior unchanged.

Cell reading reuses `readCells()` + `readCellAny()` (handles v1 legacy via `migrateCellV1`).

**A1 `status [--cells dir] [--targets file] [--versions file] [--registry] [--stale-days 14] [--json]`**

Offline by default. Report shape:

```
{
  schemaVersion: 1,
  generatedAt, cellsDir,
  versions: [
    { version: "0.2.0-rc.2", channel: "mainline", cells: 100, newestAt, ageDays: 34,
      stale: true, active: 80, rejected: 12, errors: 8, missingCompositions: ["web"] }
  ],
  plugins: { targets: 50, covered: 48, missingTargets: [...], untargetedCells: [...] },
  registry: { latest: "0.2.2-rc.1", next: "0.2.2-rc.2", alpha: "0.2.2-alpha.3",
              drift: ["latest 0.2.2-rc.1 not covered"] } | null
}
```

- `ageDays`/`stale` computed from `run.at` (max per version) against `--stale-days`.
- With `--registry`, one fetch of `https://registry.npmjs.org/@deepseek-ai%2fdsh` (install-v1 accept header), `dist-tags` extracted; failure → `registry: null` + a note, exit code unaffected.
- Text mode prints a compact table; JSON for tooling.

**A2 `watch [--versions file] [--targets file] [--top N] [--dsh <packument-name>] [--write-versions] [--out queue.json] [--json]`**

- `--dsh <name>` is the npm package name of the DSH packument to fetch (default `@deepseek-ai/dsh`). It exists so a fork can be watched; it is NOT a version filter.
- Reads the packument for the DSH package (once) and for every target in the targets file (worker pool of 4, per-target fetch failure is recorded as `{name, error}` in the output and does not abort, matching `build-report.mjs`).
- New DSH versions = dist-tag values absent from `versions.json`. Output entry: `{ version, channel, publishedAt }` (from packument `time`).
- Channel mapping: dist-tag `latest` → `mainline`; every other tag → `frontier`. If two tags point at the same version it is appended once; `latest` wins the channel.
- New plugin releases = `dist-tags.latest` > every `plugin.resolvedVersion` seen in cells for that plugin (semver compare via `src/core/semver.js`).
- Queue file: `{ schemaVersion: 1, generatedAt, newDshVersions: [], stalePlugins: [{name, latest, covered}], suggestedTargets: [{name, version, integrity}] }` — `suggestedTargets` carries exact version + `dist.integrity`, so it can be fed to `run.mjs` as pinned targets.
- `--write-versions` appends new DSH versions to `versions.json`. Because that file is tracked and hand-edited, the writer re-serializes with the same 2-space layout, appends new entries at the end of `versions[]`, leaves every existing entry and `$comment` byte-identical, and emits `note: ""` on new entries (never invents a note). Formatting rule: parse + re-stringify is NOT allowed to reorder existing keys; entries are inserted as objects built in the existing key order (`version`, `channel`, `note`).

**A3 `diff <a> <b> [--json]`**

- Accepts: two cells directories, or two `matrix/runs/<runId>` dirs if they exist, or a mix. Resolution order: if the arg names an existing directory containing a `cells/` subdir, use that; if it contains cell files directly, use it; else error.
- Match cells across runs by `cacheKey`; fall back to `(plugin.name, plugin.resolvedVersion, dsh.version, dsh.composition)` when cacheKey missing (v1 cells).
- Output: `{ schemaVersion: 1, a, b, transitions: [...], errorTransitions: [...], newCells: [], droppedCells: [], toolDeltas: [...], promptDelta: [...], notComparable: [] }`.

**Decision (owner, 2026-11-18) — bucketing, net deltas, and annotations:**

- **Error cells are bucketed separately.** A cell whose `run.outcome === 'error'` in exactly one run goes to `errorTransitions` (`{key, from: 'error'|status, to: status|'error'}`), not `transitions`. This separates real regressions (`active→rejected-by-host`, headline count) from infrastructure flakiness (`active→error`). Both buckets use the same `{key, from, to}` shape; `transitions` only holds cells that completed in BOTH runs.
- **`toolDeltas` diffs `result.tools.added`** (the plugin's own contribution, not `total`, which includes the host baseline): `{key, added: [...], removed: [...]}` as set differences between the two runs' `added` arrays.
- **`promptDelta` compares `result.systemPrompt.chars`** (the plugin-visible prompt size): `{key, fromChars, toChars}`. Omitted when either side lacks the field.
- **`notComparable`**: v1 cells (no `tools`/`systemPrompt`) appear in `transitions` by status but are listed in `notComparable` with a reason (`no tools data` / `no prompt data`) instead of silently producing empty deltas.

### B. Profile truth (`dsh-plugin-lint --profile`, extended in place)

**Decision (owner, 2026-11-18): extend the existing `--profile`, do not add a new flag and do not replace the report.** `src/core/profile-scan.js` already ships the peer-verdict half (`mode: 'profile-scan'`, `summary.*` counters, `allowCommand` exemption hints) and `test/profile-scan.test.js` pins its shape. The new work is additive: a `conflicts` section and a `--candidate <pkg-dir>` option on top of the current report, keeping `mode: 'profile-scan'` and every existing field. Exit-code behavior unchanged: `--fail-on <level>` exits 1 when `summary.willReject > 0`; conflicts are informational and never affect the exit code.

**Runtime version** comes from the existing `profileRuntimeVersion()` (app-boot first, then `@deepseek-ai/dsh`, `--dsh-version` override wins) — reuse, don't reimplement.

**Conflicts for installed plugins** run a bounded `loadPackage(dir, { phase: 'publish' })` per installed plugin so `detectConflicts` has real `jsFiles` to scan. Bounds (whichever hits first stops the scan and appends to `limits`): 2 s wall-clock per plugin, 30 plugins max, existing loadPackage file caps (3000 files / 3 MB each) unchanged. `loadPackage` is best-effort per plugin: a plugin that fails to load is skipped with a note in `limits`, not an error. An installed plugin with no readable source contributes to peer verdicts but not to conflicts.

**`--candidate <pkg-dir>`** (single, not repeatable): `loadPackage(dir, { phase: 'publish' })`, marked `candidate: true` in `plugins[]`, included in both `evaluatePeers` (vs the target runtime) and the conflict scan against the installed set.

**Output:** text mode prints the existing scan lines, then a "conflicts" section grouped by category (slots / toolNames / routes / configKeys) when non-empty. JSON keeps the current shape plus `conflicts: <detectConflicts output verbatim>` and `limits: [...]`. Formats stay `text|json` in profile mode (no SARIF/baseline here, same as today).

## Files touched

| New | Modified |
| --- | --- |
| `src/matrix/freshness.js`, `src/matrix/watch.js`, `src/matrix/diff.js`, `src/matrix/cli.js`, `test/matrix-freshness.test.js`, `test/matrix-watch.test.js`, `test/matrix-diff.test.js`, `test/profile-scan-conflicts.test.js` | `bin/dsh-plugin-matrix.mjs` (thin dispatcher), `bin/dsh-plugin-lint.mjs` (--candidate, conflicts section in profile mode), `src/core/profile-scan.js` (additive: conflicts + candidate), `README.md`, `docs/09-ecosystem-measurements.md` (freshness口径 note) |

Tests use `node:test` with tmpdir fixtures built in-process (the `write(root, rel, value)` helper style of `test/profile-scan.test.js`), not on-disk fixture dirs. Network in watch is injected via a `fetchImpl` (the `sync.js` precedent: `AbortSignal.timeout(10000)` + `fetchImpl` param), so tests never hit the network.

## Verification

- `node --test test/*.test.js` green (all existing + new).
- Official-package baseline test stays 0 error / 0 warn.
- Manual: `dsh-plugin-matrix status --cells matrix/cells --targets matrix/targets-top50.json` against the real 200-cell corpus; `dsh-plugin-lint --profile` against one fixture profile with a deliberately unsatisfiable peer.
