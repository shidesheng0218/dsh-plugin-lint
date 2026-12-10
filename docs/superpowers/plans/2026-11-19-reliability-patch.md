# First Reliability Patch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close payload-test, background-sync and matrix-verification failure gaps and reconcile panel release documentation.
**Architecture:** Keep public interfaces stable; add explicit verification skip accounting and consume background refresh rejections. Use existing dependency-free node:test fixtures.
**Tech Stack:** Node >=22 ESM, node:test.
**Spec:** ../../22-optimization-roadmap-2026-11-19.md (phase A only).

## Global Constraints
- User explicitly authorized implementation; do not install dependencies, plugins or applications, execute third-party plugins, run Docker, or modify a real profile.
- No npm install, package smoke, network commands, commit, push or publish.
- Preserve existing untracked documents and existing stable report fields.

## Review Focus
- null replacement cases must not be skipped by truthiness.
- Cache path occupied by a file must resolve failure, including background path.
- Error cells lack result and must not crash verification.
- Legacy/verified cells must remain ineligible and damaged cells fail closed.
- Release candidate measurements remain historical, not overwritten with today's counts.

### Task 1: Payload negative cases
Files: test/panel-host-units.test.js; panel/shared/payload.js only if real validation failures surface.
- [ ] Replace callbacks with named cases separating object mutations and replacements; assert each invalid input.
- [ ] Run node --test test/panel-host-units.test.js; fix validator only if required.
- [ ] Temporarily make validation always succeed, ensure negative test fails, restore implementation.

### Task 2: Best-effort sync
Files: panel/host/sync.js, test/panel-sync.test.js.
- [ ] Add cache-path-as-file direct/background regressions and assert resolved structured failure.
- [ ] Run tests to establish failure.
- [ ] Move mkdir into try; ensure background errors are consumed without losing returned promise observability.
- [ ] Run sync tests and existing network/hash failure tests (all injected/offline).

### Task 3: Verification eligibility
Files: src/matrix/verify.js and existing matrix verification tests.
- [ ] Add completed/error mixed-input regressions with injected probe; assert error input is not probed or promoted.
- [ ] Run regression to show failure.
- [ ] Exclude error inputs from comparison with additive skipped entries/count; preserve checked as actual attempted comparisons. Keep legacy/verified exclusion and damaged-input rejection.
- [ ] Run matrix tests and check report consumers for skipped field compatibility.

### Task 4: Documentation and checks
Files: panel/README.md, docs/16-m5-panel.md if current status claims require clarification.
- [ ] Link authoritative release record, retain historical dated measurements.
- [ ] Independent read-only review of changed files, then resolve confirmed findings.
- [ ] Run direct node:test on non-installing suites only; inspect test commands before broadening. Report any omitted install/network/Docker checks.
- [ ] Show diff, deliver summary. Do not commit.
