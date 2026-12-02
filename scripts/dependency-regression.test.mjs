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
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';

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
// ── tar ────────────────────────────────────────────────────────────────────
// Seventeen of the tar advisories published 2026-12-01/02 are fixed only in
// tar 8 (symlink escapes, PAX header injection, crashes). No electron-builder
// or node-gyp release supports tar 8 yet. Remediation: narrow overrides pin
// tar 8.0.5 for app-builder-lib and node-gyp only, and a temporary pnpm patch
// of node-gyp 12.2.0 applies the change from the unmerged upstream PR
// nodejs/node-gyp#3396 (commit 2fa51a3c4de3353195ff9f3bf37965365314110b).
// That combination is not officially supported upstream; these tests exercise
// the patched dependency itself. See docs/SECURITY_DEPENDENCIES.md.

const TAR = '8.0.5';
const NODE_VERSION = '22.12.0';

/** node-gyp as its consumer @electron/rebuild resolves it (the store can keep orphaned copies). */
function nodeGypDir() {
  const [rebuild] = copies('@electron/rebuild');
  assert.ok(rebuild, '@electron/rebuild must be in the store');
  const require = createRequire(path.join(rebuild.dir, 'package.json'));
  return path.dirname(require.resolve('node-gyp/package.json'));
}

/** A minimal ustar writer, so fixture and malicious archives need no tar library. */
function ustar(entries) {
  const blocks = [];
  for (const { name, body = '', type = '0', linkname = '' } of entries) {
    const data = Buffer.from(body);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write(type === '5' ? '0000755\0' : '0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.UTC(2026, 0, 1) / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write(type, 156, 1, 'ascii');
    header.write(linkname, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const headersTarball = (extra = []) => gzipSync(ustar([
  { name: `node-v${NODE_VERSION}/`, type: '5' },
  { name: `node-v${NODE_VERSION}/include/node/node.h`, body: '#define ORCA_FIXTURE_NODE_H 1\n' },
  { name: `node-v${NODE_VERSION}/include/node/v8.h`, body: '// v8\n' },
  { name: `node-v${NODE_VERSION}/common.gypi`, body: "{ 'variables': {} }\n" },
  { name: `node-v${NODE_VERSION}/README.md`, body: 'ignored by node-gyp\n' },
  ...extra,
]));
/** Entries that try to write outside the extraction directory. */
const escapingEntries = [
  { name: `node-v${NODE_VERSION}/../../escape-dotdot.h`, body: 'escaped\n' },
  { name: `node-v${NODE_VERSION}/include/../../../escape-nested.h`, body: 'escaped\n' },
  { name: `node-v${NODE_VERSION}//abs/escape-absolute.h`, body: 'escaped\n' },
  { name: `node-v${NODE_VERSION}/link`, type: '2', linkname: '../../..' },
  { name: `node-v${NODE_VERSION}/link/escape-symlink.h`, body: 'escaped\n' },
];

/** Files named escape-* anywhere under `dir`, outside `allowedDir`. */
function escapedFiles(dir, allowedDir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.name.startsWith('escape-') && !full.startsWith(allowedDir + path.sep)) found.push(path.relative(dir, full));
    }
  };
  walk(dir);
  return found;
}

/** Runs the real node-gyp 12.2.0 CLI `install` against a local dist server. */
async function nodeGypInstall({ tarball, shasums, tarballPath } = {}) {
  const gypDir = nodeGypDir();
  const sandbox = mkdtempSync(path.join(tmpdir(), 'orca-node-gyp-'));
  const devdir = path.join(sandbox, 'devdir');
  const temp = path.join(sandbox, 'tmp', 'inner');
  mkdirSync(temp, { recursive: true });
  const nodeLib = Buffer.from('orca fixture node.lib\n');
  const files = new Map([
    [`/v${NODE_VERSION}/node-v${NODE_VERSION}-headers.tar.gz`, tarball],
    [`/v${NODE_VERSION}/win-x64/node.lib`, nodeLib],
  ]);
  files.set(`/v${NODE_VERSION}/SHASUMS256.txt`, Buffer.from(shasums ??
    `${sha256(tarball)}  node-v${NODE_VERSION}-headers.tar.gz\n${sha256(nodeLib)}  win-x64/node.lib\n`));
  const server = createServer((req, res) => {
    const body = files.get(req.url);
    res.writeHead(body ? 200 : 404).end(body ?? 'not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, NO_PROXY: '*', HTTP_PROXY: '', HTTPS_PROXY: '', npm_config_proxy: '', npm_config_https_proxy: '' };
    const args = [path.join(gypDir, 'bin', 'node-gyp.js'), 'install', `--target=${NODE_VERSION}`, '--arch=x64',
      `--dist-url=http://127.0.0.1:${server.address().port}`, `--devdir=${devdir}`, ...(tarballPath ? [`--tarball=${tarballPath}`] : [])];
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    const installed = path.join(devdir, NODE_VERSION);
    return { code, output, sandbox, devdir, installed, cleanup: () => rmSync(sandbox, { recursive: true, force: true }) };
  } finally {
    server.close();
  }
}

test('tar: the only installed tar is 8.0.5, in the pnpm and workbench-core trees', () => {
  assert.deepEqual(lockedVersions('tar'), [TAR]);
  const lock = JSON.parse(readFileSync(path.join(root, 'packages', 'workbench-core', 'package-lock.json'), 'utf8'));
  const workbenchTar = Object.keys(lock.packages).filter((key) => /(^|\/)tar$/.test(key));
  assert.deepEqual(workbenchTar, [], 'workbench-core must not contain tar');
});

test('tar: app-builder-lib and node-gyp each load tar 8.0.5', () => {
  const consumers = [...copies('app-builder-lib'), { dir: nodeGypDir() }];
  assert.ok(consumers.length >= 2, 'app-builder-lib and node-gyp must be in the store');
  for (const { dir } of consumers) {
    const name = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
    assert.equal(loadedBy(dir, 'tar').version, TAR, name);
  }
});

test('tar: app-builder-lib call patterns (archive create with prefix, extract with strip)', async () => {
  const [{ dir }] = copies('app-builder-lib');
  const tar = loadedBy(dir, 'tar').module;
  const work = mkdtempSync(path.join(tmpdir(), 'orca-abl-tar-'));
  try {
    const source = path.join(work, 'app');
    mkdirSync(path.join(source, 'resources'), { recursive: true });
    writeFileSync(path.join(source, 'resources', 'app.txt'), 'payload\n');
    const archive = path.join(work, 'out.tar');
    await tar.create({ file: archive, portable: true, cwd: source, prefix: 'orca-1.0.0' }, ['.']);
    const names = [];
    await tar.list({ file: archive, onReadEntry: (entry) => names.push(entry.path) });
    assert.ok(names.includes('orca-1.0.0/resources/app.txt'), names.join(','));
    const target = path.join(work, 'extracted');
    mkdirSync(target);
    await tar.extract({ file: archive, cwd: target, strip: 1 });
    assert.equal(readFileSync(path.join(target, 'resources', 'app.txt'), 'utf8'), 'payload\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('tar: app-builder-lib extraction keeps entries inside the target directory', async () => {
  const [{ dir }] = copies('app-builder-lib');
  const tar = loadedBy(dir, 'tar').module;
  const work = mkdtempSync(path.join(tmpdir(), 'orca-abl-escape-'));
  try {
    const archive = path.join(work, 'evil.tar.gz');
    writeFileSync(archive, headersTarball(escapingEntries));
    const target = path.join(work, 'a', 'b', 'target');
    mkdirSync(target, { recursive: true });
    await tar.extract({ file: archive, cwd: target, strip: 1, onwarn: () => {} }).catch(() => {});
    assert.deepEqual(escapedFiles(work, target), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('node-gyp: the resolved node-gyp is 12.2.0 with the upstream #3396 compatibility change', () => {
  const dir = nodeGypDir();
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '12.2.0');
  const install = readFileSync(path.join(dir, 'lib', 'install.js'), 'utf8');
  assert.match(install, /\(source\) => tar\.extract\(\{\s+input: source,\s+strip: 1,/, 'streaming extract must pass the pipeline source as input');
});

test('node-gyp: downloaded Node headers are verified and extracted', async () => {
  const run = await nodeGypInstall({ tarball: headersTarball() });
  try {
    assert.equal(run.code, 0, run.output.slice(-1500));
    assert.equal(readFileSync(path.join(run.installed, 'include', 'node', 'node.h'), 'utf8'), '#define ORCA_FIXTURE_NODE_H 1\n');
    assert.ok(existsSync(path.join(run.installed, 'common.gypi')));
    assert.ok(!existsSync(path.join(run.installed, 'README.md')), 'node-gyp extracts only .h and .gypi');
    assert.ok(existsSync(path.join(run.installed, 'installVersion')));
    if (process.platform === 'win32') assert.ok(existsSync(path.join(run.installed, 'x64', 'node.lib')));
  } finally { run.cleanup(); }
});

test('node-gyp: a local --tarball is extracted', async () => {
  const work = mkdtempSync(path.join(tmpdir(), 'orca-node-gyp-local-'));
  const tarballPath = path.join(work, `node-v${NODE_VERSION}-headers.tar.gz`);
  const tarball = headersTarball();
  writeFileSync(tarballPath, tarball);
  const run = await nodeGypInstall({ tarball, tarballPath });
  try {
    assert.equal(run.code, 0, run.output.slice(-1500));
    assert.equal(readFileSync(path.join(run.installed, 'include', 'node', 'node.h'), 'utf8'), '#define ORCA_FIXTURE_NODE_H 1\n');
  } finally { run.cleanup(); rmSync(work, { recursive: true, force: true }); }
});

test('node-gyp: a truncated download fails and installs nothing', async () => {
  const full = headersTarball();
  const run = await nodeGypInstall({ tarball: full.subarray(0, Math.floor(full.length / 2)) });
  try {
    assert.notEqual(run.code, 0, 'a truncated archive must fail');
    assert.ok(!existsSync(path.join(run.installed, 'installVersion')), 'nothing may be installed');
  } finally { run.cleanup(); }
});

test('node-gyp: a checksum mismatch fails and installs nothing', async () => {
  const tarball = headersTarball();
  const run = await nodeGypInstall({ tarball, shasums: `${'0'.repeat(64)}  node-v${NODE_VERSION}-headers.tar.gz\n${'0'.repeat(64)}  win-x64/node.lib\n` });
  try {
    assert.notEqual(run.code, 0, 'a checksum mismatch must fail');
    assert.match(run.output, /not match remote/);
    assert.ok(!existsSync(path.join(run.installed, 'installVersion')), 'nothing may be installed');
  } finally { run.cleanup(); }
});

test('node-gyp: entries that try to leave the extraction directory are not written outside it', async () => {
  const run = await nodeGypInstall({ tarball: headersTarball(escapingEntries) });
  try {
    assert.deepEqual(escapedFiles(run.sandbox, run.installed), [], run.output.slice(-1500));
  } finally { run.cleanup(); }
});
