import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/harvest-event-types.mjs', import.meta.url));
const REPO_CATALOG = fileURLToPath(new URL('../src/data/event-types.json', import.meta.url));

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-harvest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writePkg(root, name, files) {
  const pkgDir = join(root, name);
  for (const [rel, content] of Object.entries(files)) {
    const p = join(pkgDir, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
}

test('harvest --from-dir scans nested lib JS files, filters non-events, records dshVersions and writes to --out', (t) => {
  const root = workspace(t);
  const packagesDir = join(root, 'packages');
  writePkg(packagesDir, 'pkg-a', {
    'package.json': JSON.stringify({ name: '@deepseek-ai/pkg-a', version: '0.4.0-rc.1' }),
    'lib/index.js': 'ctx.session.append("workspace-root/change", {});',
    'lib/types/nested.js': "ctx.session.append('deep-nested/evt', {});",
  });
  writePkg(packagesDir, 'pkg-b', {
    'package.json': JSON.stringify({ name: '@deepseek-ai/pkg-b', version: '0.4.0-rc.1' }),
    'lib/b.js': 'const a = "api/not-event"; const b = "custom/event-name"; session.append("from-append/ev", {});',
    'lib/ignore.txt': 'ctx.session.append("text/ignored-file", {});',
  });
  const outFile = join(root, 'out', 'catalog.json');
  const beforeRepo = readFileSync(REPO_CATALOG, 'utf8');

  const result = spawnSync(process.execPath, [
    SCRIPT, '--from-dir', packagesDir, '--dsh-version', '0.4.0-rc.1', '--out', outFile,
  ], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(outFile), true);
  const catalog = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.deepEqual(catalog.dshVersions, ['0.4.0-rc.1']);
  assert.match(catalog.harvestedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(catalog.filesScanned, 3);
  assert.equal(catalog.appendSiteTypes, 3);
  assert.equal(catalog.observedTypes, 4);
  assert.deepEqual(catalog.types, ['custom/event-name', 'deep-nested/evt', 'from-append/ev', 'workspace-root/change']);
  assert.equal(readFileSync(REPO_CATALOG, 'utf8'), beforeRepo, 'explicit --out must never modify repository catalog');
});

test('harvest --from-dir fails with exit 2 and writes nothing when the directory does not exist', (t) => {
  const root = workspace(t);
  const outFile = join(root, 'should-not-exist.json');
  const result = spawnSync(process.execPath, [
    SCRIPT, '--from-dir', join(root, 'missing-packages'), '--out', outFile,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /from-dir/i);
  assert.equal(existsSync(outFile), false);
});

test('harvest --merge unions with an existing catalog without dropping old types or versions', (t) => {
  const root = workspace(t);
  const packagesDir = join(root, 'packages');
  writePkg(packagesDir, 'pkg-a', {
    'lib/index.js': 'ctx.session.append("brand-new/event-two", {});',
  });
  const outFile = join(root, 'catalog.json');
  writeFileSync(outFile, JSON.stringify({
    dshVersions: ['0.2.1-rc.5'],
    types: ['legacy/event-one', 'brand-new/event-two'],
  }, null, 2) + '\n');

  const merged = spawnSync(process.execPath, [
    SCRIPT, '--from-dir', packagesDir, '--dsh-version', '0.4.0-rc.1', '--out', outFile, '--merge',
  ], { encoding: 'utf8' });
  assert.equal(merged.status, 0, merged.stderr);
  const result = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.deepEqual(result.types, ['brand-new/event-two', 'legacy/event-one']);
  assert.deepEqual(result.dshVersions, ['0.2.1-rc.5', '0.4.0-rc.1']);

  // Missing existing output with --merge behaves like a fresh write.
  const freshOut = join(root, 'fresh.json');
  const fresh = spawnSync(process.execPath, [
    SCRIPT, '--from-dir', packagesDir, '--dsh-version', '0.4.0-rc.1', '--out', freshOut, '--merge',
  ], { encoding: 'utf8' });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.deepEqual(JSON.parse(readFileSync(freshOut, 'utf8')).types, ['brand-new/event-two']);
});
