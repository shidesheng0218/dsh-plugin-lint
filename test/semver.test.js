import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, parseVersion, satisfies, isDecidableRange } from '../src/core/semver.js';

const v = (text) => parseVersion(text);

test('parseVersion and compareVersions follow semver ordering', () => {
  assert.equal(compareVersions(v('1.2.3'), v('1.2.3')), 0);
  assert.equal(compareVersions(v('1.2.4'), v('1.2.3')), 1);
  assert.equal(compareVersions(v('1.10.0'), v('1.9.9')), 1);
  assert.equal(compareVersions(v('1.0.0-alpha'), v('1.0.0')), -1);
  assert.equal(compareVersions(v('1.0.0-alpha'), v('1.0.0-alpha.1')), -1);
  assert.equal(compareVersions(v('1.0.0-alpha.1'), v('1.0.0-alpha.beta')), -1);
  assert.equal(compareVersions(v('1.0.0-beta.2'), v('1.0.0-beta.11')), -1);
  assert.equal(parseVersion('not-a-version'), null);
});

test('exact, partial and wildcard ranges', () => {
  assert.equal(satisfies('1.2.3', '1.2.3'), true);
  assert.equal(satisfies('1.2.4', '1.2.3'), false);
  assert.equal(satisfies('1.2.9', '1.2'), true);
  assert.equal(satisfies('1.3.0', '1.2'), false);
  assert.equal(satisfies('1.9.9', '1'), true);
  assert.equal(satisfies('2.0.0', '1'), false);
  assert.equal(satisfies('9.9.9', '*'), true);
  assert.equal(satisfies('1.2.3', 'x'), true);
});

test('comparators and prerelease participation match the host behaviour', () => {
  assert.equal(satisfies('0.2.2-alpha.3', '>=0.2.0'), true, 'includePrerelease accepts a newer prerelease');
  assert.equal(satisfies('0.1.9', '>=0.2.0'), false);
  assert.equal(satisfies('0.2.2-rc.1', '>=0.2.1-rc.3'), true);
  assert.equal(satisfies('0.2.1-rc.2', '>=0.2.1-rc.3'), false);
  assert.equal(satisfies('0.2.0', '<0.2.1'), true);
  assert.equal(satisfies('0.2.1', '<0.2.1'), false);
  assert.equal(satisfies('0.2.1', '<=0.2.1'), true);
  assert.equal(satisfies('0.2.9', '<=0.2'), true);
  assert.equal(satisfies('0.3.0', '<=0.2'), false);
  assert.equal(satisfies('0.3.0', '>0.2'), true);
  assert.equal(satisfies('0.2.9', '>0.2'), false);
});

test('caret and tilde ranges use the npm upper bounds', () => {
  assert.equal(satisfies('1.9.9', '^1.2.3'), true);
  assert.equal(satisfies('2.0.0', '^1.2.3'), false);
  assert.equal(satisfies('0.2.9', '^0.2.3'), true);
  assert.equal(satisfies('0.3.0', '^0.2.3'), false);
  assert.equal(satisfies('0.0.3', '^0.0.3'), true);
  assert.equal(satisfies('0.0.4', '^0.0.3'), false);
  assert.equal(satisfies('1.2.9', '~1.2.3'), true);
  assert.equal(satisfies('1.3.0', '~1.2.3'), false);
  assert.equal(satisfies('1.9.9', '~1'), true);
  assert.equal(satisfies('2.0.0', '~1'), false);
});

test('partial caret ranges use the node-semver upper bounds', () => {
  const cases = [
    ['0.5.0', '^0', true],
    ['1.0.0', '^0', false],
    ['0.0.5', '^0.0', true],
    ['0.1.0', '^0.0', false],
    ['0.2.9', '^0.2', true],
    ['0.3.0', '^0.2', false],
  ];
  for (const [version, range, expected] of cases) {
    assert.equal(satisfies(version, range), expected, `${version} against ${range}`);
  }
});

test('numeric-major x-ranges accept only their missing precision', () => {
  for (const range of ['1.x', '1.X', '1.*']) {
    assert.equal(satisfies('1.4.0', range), true, range);
    assert.equal(satisfies('2.0.0', range), false, range);
  }
  for (const range of ['1.2.x', '1.2.X', '1.2.*']) {
    assert.equal(satisfies('1.2.8', range), true, range);
    assert.equal(satisfies('1.3.0', range), false, range);
  }
});

test('partial, wildcard, caret, and hyphen ranges match host prerelease boundaries', () => {
  // Literal expectations measured with node-semver 7.8.1 (npm's bundled copy),
  // using host options { includePrerelease: true }.
  const cases = [
    ['0.4.0-rc.1', '0.4.x', true],
    ['0.4.0-alpha.3', '0.4.x', true],
    ['1.0.0-alpha', '1.x', true],
    ['2.0.0-alpha', '1.x', false],
    ['2.0.0-alpha', '>1.x', true],
    ['1.2.0-alpha', '<1.2.x', false],
    ['1.1.9-alpha', '<1.2.x', true],
    ['1.3.0-alpha', '<=1.2.x', false],
    ['1.2.9-alpha', '<=1.2.x', true],
    ['1.2.0-1', '1.2.x', true],
    ['1.3.0-alpha', '1.2.x', false],
    ['1.2.0-1', '~1.2', false],
    ['1.2.0', '~1.2', true],
    ['1.2.9-alpha', '~1.2', true],
    ['1.3.0-alpha', '~1.2', false],
    ['0.4.0-rc.1', '^0.4', true],
    ['0.5.0-alpha', '^0.4', false],
    ['0.0.5-alpha', '^0.0', true],
    ['0.1.0-alpha', '^0.0', false],
    ['0.9.9', '^0', true],
    ['1.0.0-alpha', '^0', false],
    ['1.2.4-alpha', '^1.2.3', true],
    ['2.0.0-alpha', '^1.2.3', false],
    ['2.0.0-0', '^1.2.3', false],
    ['1.2.0-1', '1.2.x - 2.3.4', true],
    ['2.3.4-alpha', '1.x - 2.3.4', true],
    ['2.3.5-alpha', '1.x - 2.3.4', false],
    ['2.4.0-alpha', '1.2 - 2.3', false],
    ['2.3.5', '1.2 - 2.3', true],
  ];
  for (const [version, range, expected] of cases) {
    assert.equal(satisfies(version, range), expected, `${version} against ${range}`);
  }
});

test('hyphen ranges and OR alternatives', () => {
  assert.equal(satisfies('1.5.0', '1.2.3 - 2.3.4'), true);
  assert.equal(satisfies('2.3.4', '1.2.3 - 2.3.4'), true);
  assert.equal(satisfies('2.3.5', '1.2.3 - 2.3.4'), false);
  assert.equal(satisfies('2.9.0', '1.2 - 2.3'), false);
  assert.equal(satisfies('2.3.9', '1.2 - 2.3'), true);
  assert.equal(satisfies('2.0.0', '^1.0.0 || ^2.0.0'), true);
  assert.equal(satisfies('3.0.0', '^1.0.0 || ^2.0.0'), false);
});

test('ranges outside the grammar are undecidable, never guessed', () => {
  assert.equal(isDecidableRange('workspace:^'), false);
  assert.equal(isDecidableRange('latest'), false);
  assert.equal(isDecidableRange('git+https://example.test/repo'), false);
  assert.equal(satisfies('0.2.0', 'workspace:^'), null);
  assert.equal(satisfies('1.2.3', '1.x.3'), null);
  assert.equal(satisfies('1.2.3', '1.x-alpha'), null);
  assert.equal(satisfies('1.2.3', '1.2.*-alpha'), null);
  assert.equal(satisfies('1.2.3', '^1.x-alpha'), null);
  assert.equal(satisfies('1.2.3', '1.2-alpha'), null);
  assert.equal(satisfies('1.2.3', '>=1.2-alpha'), null);
  assert.equal(satisfies('1.2.3', '~1.2-alpha'), null);
  assert.equal(satisfies('0.2.0', '>=0.2.0 <0.3.0'), true);
});