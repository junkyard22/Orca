// Dependency regression tests: the exact copies that real consumers load.
//
// These tests resolve a dependency the way its consumer does, from inside
// pnpm's virtual store, so they check what actually runs rather than what a
// lockfile says. They cover security fixes that a version bump is supposed to
// deliver and the compatibility of that bump with its consumers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = path.join(root, 'node_modules', '.pnpm');

/** Every installed copy of `name` in pnpm's store, as { version, dir }. */
function copies(name) {
  const prefix = `${name.replace('/', '+')}@`;
  return readdirSync(store)
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => path.join(store, entry, 'node_modules', ...name.split('/')))
    .filter((dir) => existsSync(path.join(dir, 'package.json')))
    .map((dir) => ({ version: JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version, dir }));
}

/** The copy of `dependency` that `consumerDir` loads, and the module itself. */
function loadedBy(consumerDir, dependency) {
  const require = createRequire(path.join(consumerDir, 'package.json'));
  const pkg = require(`${dependency}/package.json`);
  return { version: pkg.version, module: require(dependency) };
}

// ── minimatch ──────────────────────────────────────────────────────────────
// GHSA-cf2h-pxjq-68xw (high, >=11.0.0 <=11.0.6): quadratic compile time for
// long wildcard patterns. GHSA-c859-jr93-m5j4 (moderate, >=7.4.0 <=11.0.7):
// escape() output matches more or less than the literal. Fixed in 11.0.10.
// Legacy 3.1.5 and 5.1.9 are outside both ranges and are kept on purpose
// (see docs/SECURITY_DEPENDENCIES.md).

const MODERN_MINIMATCH = '11.0.10';
const LEGACY_MINIMATCH = ['3.1.5', '5.1.9'];

/** Modern minimatch consumers, found in the store by name. */
function modernConsumers() {
  const consumers = [
    ...copies('app-builder-lib'),
    ...copies('@electron/universal'),
    ...copies('glob').filter(({ version }) => version.startsWith('14.')),
  ].map(({ dir }) => ({ name: JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name, dir }));
  assert.ok(consumers.length >= 3, `expected app-builder-lib, @electron/universal and glob 14 in the store, found ${consumers.map((c) => c.name)}`);
  return consumers;
}

/** Versions of `name` the pnpm lockfile installs (the store can keep orphaned copies). */
function lockedVersions(name) {
  const lock = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  const packages = lock.slice(lock.indexOf('\npackages:'), lock.indexOf('\nsnapshots:'));
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return [...packages.matchAll(new RegExp(`^  '?${escaped}@([^:'(]+)'?:`, 'gm'))].map((m) => m[1]);
}

test('minimatch: modern copies are exactly 11.0.10 and the legacy copies are preserved', () => {
  const versions = lockedVersions('minimatch').sort();
  assert.deepEqual(versions, [...LEGACY_MINIMATCH, MODERN_MINIMATCH].sort());
});

test('minimatch: every modern consumer loads 11.0.10, and glob 14 gets the ^11.0.5 it declares (#120)', () => {
  for (const { name, dir } of modernConsumers()) {
    assert.equal(loadedBy(dir, 'minimatch').version, MODERN_MINIMATCH, name);
  }
  for (const { version, dir } of copies('glob').filter((copy) => copy.version.startsWith('14.'))) {
    const declared = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies.minimatch;
    assert.equal(declared, '^11.0.5', `glob ${version} declared range changed; re-check compatibility`);
    const [, minor, patch] = loadedBy(dir, 'minimatch').version.split('.').map(Number);
    assert.ok(minor > 0 || patch >= 5, `glob ${version} loads minimatch below its declared ^11.0.5`);
  }
});

test('minimatch: escape() only ever matches the literal (GHSA-c859-jr93-m5j4)', () => {
  for (const { name, dir } of modernConsumers()) {
    const { minimatch, escape } = loadedBy(dir, 'minimatch').module;
    assert.equal(minimatch('passwd', escape('!secret.txt')), false, `${name}: escaped "!secret.txt" became a negation`);
    assert.equal(minimatch('!secret.txt', escape('!secret.txt')), true, `${name}: escaped "!secret.txt" no longer matches itself`);
    assert.equal(minimatch('#notes.md', escape('#notes.md')), true, `${name}: escaped "#notes.md" became a comment`);
  }
});

test('minimatch: compiling a long wildcard pattern stays linear (GHSA-cf2h-pxjq-68xw)', () => {
  // 8000 "*" parts: about 1.3 s on 11.0.1 (quadratic), a few ms on 11.0.10.
  const pattern = Array(8000).fill('*').join('/');
  for (const { name, dir } of modernConsumers()) {
    const { Minimatch } = loadedBy(dir, 'minimatch').module;
    const started = performance.now();
    new Minimatch(pattern);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `${name}: compiling 8000 wildcard parts took ${Math.round(elapsed)} ms`);
  }
});

test('glob 14 with the resolved minimatch: matching, ignore and bounded brace expansion', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'orca-glob-'));
  try {
    for (const file of ['src/a.ts', 'src/b.js', 'src/deep/c.ts', 'test/a.test.ts', 'README.md', '!secret.txt', '#notes.md']) {
      mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
      writeFileSync(path.join(fixture, file), '');
    }
    for (const { version, dir } of copies('glob').filter((copy) => copy.version.startsWith('14.'))) {
      const { globSync, escape } = createRequire(path.join(dir, 'package.json'))('glob');
      const found = (pattern, options = {}) => globSync(pattern, { cwd: fixture, posix: true, ...options }).sort();
      assert.deepEqual(found('**/*.ts'), ['src/a.ts', 'src/deep/c.ts', 'test/a.test.ts'], `glob ${version}`);
      assert.deepEqual(found('**/*.ts', { ignore: ['test/**'] }), ['src/a.ts', 'src/deep/c.ts'], `glob ${version}`);
      assert.deepEqual(found('src/*.{ts,js}'), ['src/a.ts', 'src/b.js'], `glob ${version}`);
      assert.deepEqual(found(escape('!secret.txt')), ['!secret.txt'], `glob ${version}`);
      assert.deepEqual(found(escape('#notes.md')), ['#notes.md'], `glob ${version}`);
      const started = performance.now();
      assert.deepEqual(found('*.md', { ignore: '{1..2000000}/**' }), ['#notes.md', 'README.md'], `glob ${version}`);
      assert.ok(performance.now() - started < 2000, `glob ${version}: ignore brace expansion is not bounded`);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('minimatch: the workbench-core npm lockfile uses 11.0.10 (dev only)', () => {
  const lock = JSON.parse(readFileSync(path.join(root, 'packages', 'workbench-core', 'package-lock.json'), 'utf8'));
  const entries = Object.entries(lock.packages).filter(([key]) => /(^|\/)minimatch$/.test(key));
  assert.ok(entries.length > 0, 'no minimatch in the workbench-core lockfile');
  for (const [key, entry] of entries) {
    assert.equal(entry.version, MODERN_MINIMATCH, key);
    assert.equal(entry.dev, true, `${key} must stay development-only`);
  }
});
