#!/usr/bin/env node
/**
 * Harvest the session event-type allowlist from an installed DSH or from
 * unpacked official npm packages.
 *
 *   node scripts/harvest-event-types.mjs [--asar <path>] [--out <file>]
 *   node scripts/harvest-event-types.mjs --from-dir <packages-dir> [--dsh-version <ver>] [--out <file>]
 *
 * The Harness has no single file listing its session event types: plugins append
 * them, and the format catalog only versions the physical encoding. So this
 * harvests two overlapping sources from the official packages:
 *
 *   1. `session.append("type", data)` call sites - certain event types.
 *   2. every `namespace/type` string literal anywhere in official code - a wider
 *      net that also catches types appended through helpers or built dynamically.
 *
 * The allowlist is deliberately generous. A rule that flags a type the official
 * code never mentions anywhere is defensible; a rule that flags one the official
 * code uses would be a false accusation.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const FROM_DIR = argOf('--from-dir', undefined);
const MERGE = args.includes('--merge');
const DEST = argOf('--out', fileURLToPath(new URL('../src/data/event-types.json', import.meta.url)));
const ASAR = argOf('--asar', '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar');
const dshVersions = [
  ...args.flatMap((a, i) => (a === '--dsh-version' && args[i + 1] ? args[i + 1].split(',') : [])),
  ...args.flatMap((a, i) => (a === '--dsh-versions' && args[i + 1] ? args[i + 1].split(',') : [])),
].map((v) => v.trim()).filter(Boolean);

/** Strings shaped like ns/type that are certainly not session events. */
const NOT_AN_EVENT = /^(?:api|assets|static|node|text|application|image|video|audio|font|multipart|react|react-dom|preact|vue|svelte|lodash|rxjs|date-fns)\//;

const appended = new Set();
const observed = new Set();
let files = 0;

function scanSource(src) {
  files += 1;
  for (const m of src.matchAll(/\.append\(\s*["'`]?([a-z][a-z0-9-]*\/[a-z0-9-]+)["'`]/g)) appended.add(m[1]);
  for (const m of src.matchAll(/["'`]([a-z][a-z0-9-]*\/[a-z0-9-]+)["'`]/g)) {
    if (!NOT_AN_EVENT.test(m[1])) observed.add(m[1]);
  }
}

function listLibJs(libDir) {
  if (!existsSync(libDir) || !statSync(libDir).isDirectory()) return [];
  const out = [];
  for (const entry of readdirSync(libDir, { withFileTypes: true })) {
    const p = join(libDir, entry.name);
    if (entry.isDirectory()) out.push(...listLibJs(p));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(p);
  }
  return out.sort();
}

if (FROM_DIR !== undefined) {
  if (!existsSync(FROM_DIR) || !statSync(FROM_DIR).isDirectory()) {
    console.error('harvest: --from-dir directory does not exist: ' + FROM_DIR);
    process.exit(2);
  }
  for (const entry of readdirSync(FROM_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    for (const file of listLibJs(join(FROM_DIR, entry.name, 'lib'))) {
      scanSource(readFileSync(file, 'utf8'));
    }
  }
} else {
  const require = createRequire(import.meta.url);
  let originalFs;
  try { originalFs = require('original-fs'); } catch { originalFs = require('node:fs'); }

  const fd = originalFs.openSync(ASAR, 'r');
  const sizeBuf = Buffer.alloc(8);
  originalFs.readSync(fd, sizeBuf, 0, 8, 0);
  const headerSize = sizeBuf.readUInt32LE(4);
  const headerBuf = Buffer.alloc(headerSize);
  originalFs.readSync(fd, headerBuf, 0, headerSize, 8);
  const header = JSON.parse(headerBuf.toString('utf8', 8, 8 + headerBuf.readUInt32LE(4)));
  const baseOffset = 8 + headerSize;

  const findNode = (p) => {
    let node = header;
    for (const part of p.split('/').filter(Boolean)) {
      node = node.files ? node.files[part] : undefined;
      if (!node) return undefined;
    }
    return node;
  };
  const readAsarFile = (p) => {
    const node = findNode(p);
    if (!node || node.files) return undefined;
    const offset = Number(node.offset);
    if (!Number.isFinite(offset)) return undefined;
    const buf = Buffer.alloc(Number(node.size));
    originalFs.readSync(fd, buf, 0, buf.length, baseOffset + offset);
    return buf.toString('utf8');
  };

  const names = Object.keys(header.files.dsh.files.node_modules.files['@deepseek-ai'].files);
  for (const name of names) {
    const base = 'dsh/node_modules/@deepseek-ai/' + name;
    const libDir = findNode(base)?.files?.lib;
    if (!libDir?.files) continue;
    for (const file of Object.keys(libDir.files)) {
      if (!file.endsWith('.js')) continue;
      const src = readAsarFile(base + '/lib/' + file);
      if (!src) continue;
      scanSource(src);
    }
  }
}

let types = [...new Set([...appended, ...observed])].sort();
let allDshVersions = [...new Set(dshVersions)].sort();
if (MERGE && existsSync(DEST)) {
  let previous;
  try {
    previous = JSON.parse(readFileSync(DEST, 'utf8'));
  } catch {
    console.error('harvest: cannot parse existing catalog for --merge: ' + DEST);
    process.exit(2);
  }
  if (!previous || !Array.isArray(previous.types)) {
    console.error('harvest: existing catalog has no types array for --merge: ' + DEST);
    process.exit(2);
  }
  types = [...new Set([...previous.types, ...types])].sort();
  allDshVersions = [...new Set([...(Array.isArray(previous.dshVersions) ? previous.dshVersions : []), ...allDshVersions])].sort();
}
const out = {
  $comment: 'Session event types observed in the official DeepSeek Harness packages. Regenerate with scripts/harvest-event-types.mjs (--from-dir against official packages including @deepseek-ai/dsh, plus --merge to keep the cumulative allowlist, or default against an installed DSH app.asar).',
  source: 'DeepSeek Harness (MIT); harvested from @deepseek-ai/* lib bundles',
  harvestedAt: new Date().toISOString().slice(0, 10),
  filesScanned: files,
  appendSiteTypes: appended.size,
  observedTypes: observed.size,
  types,
  ...(allDshVersions.length > 0 ? { dshVersions: allDshVersions } : {}),
};
mkdirSync(dirname(DEST), { recursive: true });
writeFileSync(DEST, JSON.stringify(out, null, 2) + '\n');
console.log('harvested ' + types.length + ' types (' + appended.size + ' from append sites, ' + observed.size + ' observed) from ' + files + ' files -> ' + DEST);
