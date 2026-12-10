# Matrix Freshness + Profile Truth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `dsh-plugin-matrix status|watch|diff` (matrix freshness) and extend `dsh-plugin-lint --profile` with conflict detection + `--candidate`, per the approved design.

**Architecture:** Three new pure modules under `src/matrix/` (freshness, watch, diff) behind the existing `dsh-plugin-matrix` bin; the profile feature extends `src/core/profile-scan.js` in place. All network is injected behind `fetchImpl` so tests never touch the network. Nothing is installed globally — verification is `node --test` and `node bin/...` inside the repo.

**Tech Stack:** Node 22+ ESM, `node:test`, zero runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-18-matrix-freshness-and-profile-truth-design.md`

## Global Constraints

- Zero runtime dependencies. Network via global `fetch` with `accept: application/vnd.npm.install-v1+json`, injected as `fetchImpl` with `AbortSignal.timeout(10000)` (the `src/matrix/sync.js` precedent). Offline by default; `--registry` is the only networked flag on `status`.
- `matrix/cells/`, `matrix/runs/`, `matrix/public/` stay gitignored. Only `matrix/versions.json` (tracked) is ever written, and only by `watch --write-versions` with a format-preserving append.
- Official-package zero-false-positive baseline must stay green (`test/official-baseline.test.js`).
- Profile mode is read-only: it never writes the profile, never installs, never starts Docker.
- Do NOT run `npm install`, `npm link`, `npm publish`, or write outside the repo. Tests run via `node --test test/*.test.js`; CLIs run via `node bin/dsh-plugin-matrix.mjs ...`.
- Work happens on branch `feat/matrix-freshness-profile` (current branch is `main`; the two untracked `.md` files in the working tree are left alone).

## Review Focus

The five input classes the spec implies but no task's happy-path test exercises:

1. **v1 legacy cells with no `cacheKey`/`tools`/`systemPrompt`** — diff must fall back to the identity key and emit `notComparable`, not crash. → Task 3 test.
2. **A cell with `run.outcome: 'error'` on exactly one side of a diff** — must land in `errorTransitions`, not `transitions`. → Task 3 test.
3. **Registry unreachable in `status --registry`** — must set `registry: null` and not change the exit code. → Task 1 test.
4. **`watch` packument fetch failing for one target** — records `{name, error}` and keeps going. → Task 2 test.
5. **Profile with >30 plugins or a slow plugin** — conflict scan bounds trip and append to `limits`, peer verdicts still complete. → Task 4 test.

---

### Task 1: `src/matrix/freshness.js` — `status` computation (pure, offline + optional registry)

**Files:**
- Create: `src/matrix/freshness.js`
- Test: `test/matrix-freshness.test.js`

**Interfaces:**
- Consumes: `readCells(dir)` from `./cells.js` (returns `[{ok, path, kind, cell|manifest}]`); `readCellAny` already applied inside; v2 cells validated by schema.
- Produces: `computeStatus({ cellsDir, targetsPath, versionsPath, registry = false, staleDays = 14, now = Date.now(), fetchImpl = globalThis.fetch }) -> Promise<report>` and `formatStatus(report) -> string`. Report shape:

```
{ schemaVersion: 1, generatedAt, cellsDir,
  versions: [{ version, channel, cells, newestAt, ageDays, stale, active, rejected, errors, missingCompositions }],
  plugins: { targets, covered, missingTargets, untargetedCells },
  registry: { latest, next, alpha, drift: [...] } | null }
```

- [ ] **Step 1: Write the failing tests**

`test/matrix-freshness.test.js`, `node:test` + tmpdir fixtures. Cases:
- builds a tmpdir of 3 v2 cells across 2 DSH versions + a `versions.json` + a `targets.json`; assert per-version counts (`cells`, `active`, `rejected`, `errors`), `ageDays` vs injected `now`, `stale` flips at `staleDays`, `missingCompositions: ['web']` when only headless cells exist.
- `plugins.covered`/`missingTargets`/`untargetedCells` against a targets file that names one covered and one missing plugin.
- registry degradation: `fetchImpl` throws → `registry: null`, no throw, exit-code-neutral (assert the promise resolves).

Use `writeCell(dir, cell)` from `src/matrix/cells.js` to lay down valid v2 cells (it validates), and inject `now` so age math is deterministic.

- [ ] **Step 2: Run tests, confirm they fail** with `Cannot find module '../src/matrix/freshness.js'`.

Run: `node --test test/matrix-freshness.test.js`

- [ ] **Step 3: Implement `src/matrix/freshness.js`**

`computeStatus` reads cells via `readCells`, keeps `ok && kind !== 'run-manifest'` entries, groups by `cell.dsh.version`. Per version: counts by `cell.result.status` (`active`, `rejected` = `rejected-by-host`, `errors` = `run.outcome === 'error'`), `newestAt` = max `run.at`, `ageDays = floor((now - newestAt)/86400000)`, `stale = ageDays > staleDays`, `missingCompositions` = `['headless','web']` minus those present. `plugins` from the targets file (`targets[].name`) vs names present in cells. With `registry: true`, fetch `https://registry.npmjs.org/@deepseek-ai%2fdsh` via `fetchImpl` (install-v1 header, 10 s timeout), map `dist-tags` to `{latest, next, alpha}`, `drift` = covered-version absences; wrap in try/catch → `registry: null`. `formatStatus` renders a compact text table plus a one-line drift warning.

- [ ] **Step 4: Run tests, confirm pass.**

Run: `node --test test/matrix-freshness.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/matrix/freshness.js test/matrix-freshness.test.js
git commit -m "feat(matrix): status computation for freshness"
```

---

### Task 2: `src/matrix/watch.js` — `watch` queue builder (networked, injected)

**Files:**
- Create: `src/matrix/watch.js`
- Test: `test/matrix-watch.test.js`

**Interfaces:**
- Consumes: `readCells` (via Task 1's helpers if shared), `compareVersions`/`parseVersion` from `../core/semver.js`, targets file (`{targets:[{name,version,integrity}]}`).
- Produces: `buildQueue({ versionsPath, targetsPath, dsh = '@deepseek-ai/dsh', writeVersions = false, fetchImpl }) -> Promise<queue>` where queue = `{ schemaVersion: 1, generatedAt, newDshVersions: [{version, channel, publishedAt}], stalePlugins: [{name, latest, covered}], suggestedTargets: [{name, version, integrity}], errors: [{name, error}] }`. Also `applyWriteVersions(versionsPath, newDshVersions)` (format-preserving append) and `formatWatch(queue) -> string`.

- [ ] **Step 1: Write the failing tests**

Inject a fake `fetchImpl` keyed by URL. Cases:
- dist-tag `latest: 0.2.2-rc.1` not in `versions.json` → `newDshVersions: [{version:'0.2.2-rc.1', channel:'mainline', ...}]`; an `alpha` tag → `channel:'frontier'`; two tags pointing at the same version → one entry, `latest` wins.
- a target whose packument `dist-tags.latest` (e.g. `1.4.0`) is > every `resolvedVersion` in its cells (e.g. `1.3.0`) → appears in `stalePlugins` and `suggestedTargets` with `dist.integrity` from the packument's `versions['1.4.0'].dist.integrity`.
- one target's fetch rejects → `errors: [{name, error}]`, other targets still processed (no abort).
- `applyWriteVersions` on a real `versions.json` copy: appends at end, existing bytes/`$comment` unchanged, new entries `{version, channel, note: ''}`.

- [ ] **Step 2: Run tests, confirm they fail.**

Run: `node --test test/matrix-watch.test.js`

- [ ] **Step 3: Implement `src/matrix/watch.js`**

Fetch DSH packument once + per-target packument, worker-pool of 4, per-target try/catch into `errors`. Channel map: tag `latest`→`mainline`, else→`frontier`; dedupe by version with `latest` priority. `stalePlugins` via `compareVersions(parseVersion(latest), parseVersion(coveredMax)) > 0`. `suggestedTargets` from `versions[latest].dist`. `applyWriteVersions` reads the file as text, parses, appends new entries preserving existing key order, re-serializes 2-space + trailing newline; it must NOT reorder existing keys (build the new JSON by splicing the parsed array, not rewriting the whole doc).

- [ ] **Step 4: Run tests, confirm pass.**

Run: `node --test test/matrix-watch.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/matrix/watch.js test/matrix-watch.test.js
git commit -m "feat(matrix): watch queue for new DSH/plugin releases"
```

---

### Task 3: `src/matrix/diff.js` — `diff` two runs

**Files:**
- Create: `src/matrix/diff.js`
- Test: `test/matrix-diff.test.js`

**Interfaces:**
- Consumes: `readCells` from `./cells.js`.
- Produces: `diffRuns(aDir, bDir) -> report` where report = `{ schemaVersion: 1, a, b, transitions: [{key, from, to}], errorTransitions: [{key, from, to}], newCells: [key], droppedCells: [key], toolDeltas: [{key, added, removed}], promptDelta: [{key, fromChars, toChars}], notComparable: [{key, reason}] }`, and `formatDiff(report) -> string`. Key = `cacheKey` when present, else `plugin.name@resolvedVersion|dsh.version|composition`.

- [ ] **Step 1: Write the failing tests**

Build two tmpdir run dirs with hand-written cell JSON (mix of v2 with `cacheKey` and v1 without). Cases:
- status change with both runs `completed` → `transitions` (`active`→`rejected-by-host`).
- `error` on one side only → `errorTransitions`, NOT `transitions` (Review Focus #2).
- v1 cell on both sides, no `tools`/`systemPrompt` → appears in `transitions` by status AND in `notComparable` with reason `no tools data` / `no prompt data` (Review Focus #1).
- `toolDeltas` compares `result.tools.added` arrays (set difference); `promptDelta` compares `result.systemPrompt.chars`; both omitted when the field is absent on either side.
- `newCells`/`droppedCells` for keys present in only one run.

- [ ] **Step 2: Run tests, confirm they fail.**

Run: `node --test test/matrix-diff.test.js`

- [ ] **Step 3: Implement `src/matrix/diff.js`**

Index each run's cells by the key (cacheKey preferred, else identity string). Partition matched pairs: both `completed` → status compare into `transitions` when status differs; exactly one `error` → `errorTransitions` (`from`/`to` use the literal `'error'` or the status string). For both-completed pairs also compute `toolDeltas` (set-diff of `result.tools.added`) and `promptDelta` (`result.systemPrompt.chars`), pushing to `notComparable` when the fields are missing. Unmatched keys → `newCells` (in b only) / `droppedCells` (in a only). `formatDiff` leads with the count of `active→rejected-by-host`, then errorTransitions count.

- [ ] **Step 4: Run tests, confirm pass.**

Run: `node --test test/matrix-diff.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/matrix/diff.js test/matrix-diff.test.js
git commit -m "feat(matrix): diff two matrix runs"
```

---

### Task 4: Extend `src/core/profile-scan.js` — conflicts + `--candidate`

**Files:**
- Modify: `src/core/profile-scan.js` (additive only; keep `mode: 'profile-scan'`, `summary.*`, `allowCommand` byte-stable)
- Test: `test/profile-scan-conflicts.test.js` (new; existing `test/profile-scan.test.js` must stay green)

**Interfaces:**
- Consumes: `loadPackage(dir, {phase:'publish'})` from `./load.js`, `detectConflicts(packages)` from `../experimental/conflicts.js`, existing `scanProfile`.
- Produces: `scanProfile(profileDir, { dshVersion, candidate } )` now returns the existing report plus `conflicts` (the `detectConflicts` output verbatim) and `limits: [...]`. New exported helper `loadInstalledPlugin(dir)` returning a `loadPackage`-shaped object or `undefined` on failure. `formatProfileScan` gains a conflicts section after the plugin lines.

- [ ] **Step 1: Write the failing tests**

`test/profile-scan-conflicts.test.js` with tmpdir profiles (the `write(root, rel, value)` style from `test/profile-scan.test.js`):
- two installed plugins whose source files register the same slot → `conflicts.slots` non-empty, `summary`/`mode`/`allowCommand` unchanged from before.
- `--candidate <dir>`: candidate appears in `plugins[]` with `candidate: true`, participates in `evaluatePeers` (a candidate with an unsatisfiable peer → counted in `summary.willReject`), and in conflicts against the installed set.
- bound trip: a stub profile engineered so a plugin's `loadPackage` exceeds the per-plugin budget → that plugin is skipped for conflicts, a `limits` entry records it, peer verdicts still complete (Review Focus #5). Implement bounds as injectable `{ maxPlugins = 30, perPluginMs = 2000 }` so the test drives them low instead of actually waiting.

- [ ] **Step 2: Run tests, confirm they fail** (new options unknown / no `conflicts` key).

Run: `node --test test/profile-scan-conflicts.test.js` and `node --test test/profile-scan.test.js` (latter must still pass after impl).

- [ ] **Step 3: Implement the extension in `src/core/profile-scan.js`**

Add optional `{ candidate, maxPlugins = 30, perPluginMs = 2000 }` to `scanProfile`. After building `plugins` (unchanged), build the conflict input: for each installed plugin with a readable `node_modules/<name>` dir, call `loadInstalledPlugin` (wraps `loadPackage(dir, {phase:'publish'})`, returns `undefined` on throw) under the per-plugin time budget and plugin count cap; prepend the candidate (`loadPackage(candidate, {phase:'publish'})`, marked) when given. Run `detectConflicts` on the collected set. Append bounds/skips to `limits`. Mark candidate entries `candidate: true`. Keep every pre-existing field identical.

- [ ] **Step 4: Run tests, confirm pass** (both new and existing profile tests).

Run: `node --test test/profile-scan-conflicts.test.js test/profile-scan.test.js`

- [ ] **Step 5: Commit**

```bash
git add src/core/profile-scan.js test/profile-scan-conflicts.test.js
git commit -m "feat(profile): add conflict scan and --candidate to --profile"
```

---

### Task 5: Wire the CLIs

**Files:**
- Modify: `bin/dsh-plugin-matrix.mjs` → thin dispatcher; create `src/matrix/cli.js` holding the command table (existing `export`/`sync`/`verify` move verbatim; add `status`/`watch`/`diff`).
- Modify: `bin/dsh-plugin-lint.mjs` — add `--candidate <dir>` (only valid with `--profile`), pass `{ candidate }` to `scanProfile`, update `--help` text.

**Interfaces:**
- Consumes: Task 1 (`computeStatus`, `formatStatus`), Task 2 (`buildQueue`, `formatWatch`, `applyWriteVersions`), Task 3 (`diffRuns`, `formatDiff`), Task 4 (`scanProfile` with `candidate`).
- Produces: working `node bin/dsh-plugin-matrix.mjs status|watch|diff` and `node bin/dsh-plugin-lint.mjs --profile <dir> --candidate <dir>`.

- [ ] **Step 1: Write the failing CLI tests**

`test/matrix-cli-status.test.js` (new): spawn `node bin/dsh-plugin-matrix.mjs status --cells <tmpdir>` and assert exit 0 + table header on stdout; `diff <a> <b>` exit 0; `watch --out <f>` with a stubbed registry is covered at module level in Task 2, so here just assert `watch --help`-less bad-arg exit 2 and that `status`/`diff`/`watch` appear in `--help`. Add to `test/lint-cli-contract.test.js`-style: `--profile --candidate` happy path exit 0 (spawn against a tiny fixture), and `--candidate` without `--profile` → exit 2 with a clear message.

- [ ] **Step 2: Run tests, confirm they fail** (subcommands unknown / `--candidate` unknown).

- [ ] **Step 3: Implement `src/matrix/cli.js` + slim `bin/dsh-plugin-matrix.mjs`**

Move the existing `export`/`sync`/`verify` dispatch into `cli.js` unchanged; add the three new subcommands with defaults `--cells matrix/cells`, `--targets matrix/targets.json`, `--versions matrix/versions.json`. `status` supports `--registry`, `--stale-days`, `--json`; `watch` supports `--dsh`, `--write-versions`, `--out`, `--json`; `diff` takes two positional dirs + `--json`. `bin/dsh-plugin-matrix.mjs` becomes parse-and-delegate. In `bin/dsh-plugin-lint.mjs`, parse `--candidate`, reject it unless `options.profile`, thread it into `scanProfile`, add one `--help` line.

- [ ] **Step 4: Run the CLI tests + full matrix test files, confirm pass.**

Run: `node --test test/matrix-cli-status.test.js test/matrix-*.test.js`

- [ ] **Step 5: Manual smoke against the real corpus (no install)**

```bash
node bin/dsh-plugin-matrix.mjs status --cells matrix/cells --targets matrix/targets-top50.json
node bin/dsh-plugin-matrix.mjs diff matrix/cells matrix/cells   # identity diff: zero transitions
```
Expected: status prints a real table; identity diff reports 0 transitions / 0 errorTransitions.

- [ ] **Step 6: Commit**

```bash
git add bin/dsh-plugin-matrix.mjs src/matrix/cli.js bin/dsh-plugin-lint.mjs test/matrix-cli-status.test.js test/lint-cli-contract.test.js
git commit -m "feat(cli): wire status/watch/diff and --profile --candidate"
```

---

### Task 6: Docs + full-suite green

**Files:**
- Modify: `README.md` (short "Matrix freshness" + "Profile check" sections), `docs/09-ecosystem-measurements.md` (one freshness-口径 note).

- [ ] **Step 1: Add the README sections** — `status`/`watch`/`diff` one-liners with example invocations; `--profile --candidate` example. Note that `watch` only reads the registry and writes a queue; it never runs the matrix.

- [ ] **Step 2: Add the 09 note** — one line: freshness metrics are computed from `run.at` and registry dist-tags as of report date.

- [ ] **Step 3: Run the FULL suite, confirm green.**

Run: `node --test test/*.test.js`
Expected: all pass, including `test/official-baseline.test.js` (0 error / 0 warn) and the pre-existing profile/matrix tests.

- [ ] **Step 4: Commit**

```bash
git add README.md docs/09-ecosystem-measurements.md
git commit -m "docs: matrix freshness and profile conflict scan"
```

---

## Self-Review Notes

- **Spec coverage:** A1 status → Task 1; A2 watch → Task 2; A3 diff → Task 3; B profile conflicts + `--candidate` → Task 4; CLI wiring → Task 5; docs → Task 6. The three owner decisions (extend-in-place, `--dsh`=packument+latest→mainline, diff bucketing) are pinned in Tasks 2/3/4.
- **Interface consistency:** `computeStatus`/`formatStatus`, `buildQueue`/`formatWatch`/`applyWriteVersions`, `diffRuns`/`formatDiff`, `scanProfile(..., {candidate})` are named identically in the tasks that produce and consume them.
- **Not a transcript:** test steps give names + assertions + exact spec values; implementation steps give signatures + the spec-pinned values (channel map, bounds defaults, key fallback), bodies left to the implementer.
