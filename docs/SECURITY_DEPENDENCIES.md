# Dependency security policy

Run `pnpm audit:dependencies` for the complete pnpm dependency graph, and
`npm audit --no-workspaces --audit-level low` in `packages/workbench-core` for
the independent npm lockfile. CI runs both checks, including development and
packaging dependencies. All actionable severities fail the checks; registry
errors and incomplete reports also fail.

## Reviewed legacy minimatch range mismatch

Reviewed 2026-11-02: the registry advisory GHSA-g3hv-75wg-m249 matches every
version below 11.0.1. The [upstream advisory](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249)
identifies 10.2.6 and its `firstPhasePreProcess()` amplification when
`optimizationLevel >= 2`. The installed legacy 3.1.5 and 5.1.9 implementations
have neither that method nor that optimization phase. These are classified
as not affected by this specific defect, based on source inspection.

Electron's asar tooling and EJS's filelist still require the callable legacy
minimatch API; replacing it with the object exported by minimatch 11 would
break those consumers. Modern minimatch consumers are overridden to 11.0.10,
and modern glob consumers to 14.0.6. Legacy glob 7 retains its callback API.

`scripts/audit-dependencies.mjs` reports the two exact legacy versions
explicitly. It does not exempt any other version, package or advisory. In
particular, a vulnerable modern copy alongside a legacy copy fails the gate.
There is no global GHSA suppression. Tests cover mixed versions, changed
advisories, unknown versions and failed reports. Remove this classification
when upstream corrects the range or packaging dependencies drop the legacy API.

## November 2026 upgrade boundaries

Electron 43.8.6 moves the desktop off the unsupported 41.x line and includes
the fixes covered by the current Electron advisories. Verify the packaged app
before publishing an installer; building a package does not constitute a
human acceptance test.

Zod 4.6.6 or later replaces Zod 3 for Miranda and the MCP SDK; the SDK supports
both majors. Undici 8.12.2 requires Node 22.19.0 or later, so the root engine
requirement now matches that minimum. Vitest 4.1.12 and Vite 8.1.6 or later
are required in all workspace manifests and in the independent workbench
lockfile. The latter must be regenerated separately with npm.

## December 2026: cross-spawn and glob

**cross-spawn 7.1.2** (root override `cross-spawn@7`). GHSA-ghv9-86vm-4v8m
(critical, `>=7.0.0 <7.1.0`) and the repository advisory GHSA-w3gc-668g-rf8f
(high, `>=7.0.0 <7.1.1`; not yet in the global database, so audits would pass
7.1.0) allow command injection on Windows when a batch file runs through
cmd.exe. Orca is exposed at runtime: `@clawde/mcp-client` starts MCP servers
with the MCP SDK's `StdioClientTransport`, which uses cross-spawn, and servers
are commonly launched through `npx.cmd`. 7.1.2 is required, not just 7.1.1:
7.1.0 and 7.1.1 run PATH-resolved batch files with the wrong `%~dp0`, which
breaks shims such as `npx.cmd` (verified: an npx-style MCP server fails to
connect on 7.1.1). 8.x is an ESM-only major and is not used.
`packages/mcp-client/src/windowsSpawn.test.ts` covers this through the real
spawn path, and the `windows-mcp` CI job runs it on Windows (Linux skips it).

**glob 14.0.6** (root override `glob@>=9`, workbench-core `overrides.glob`).
GHSA-qxr8-q827-836c (moderate, `>=13.0.5 <=14.0.5`): `ignore` patterns lacked
the brace-expansion limit. Build tooling only in both lockfiles. glob 14.0.6
declares `minimatch ^11.0.5`. Both trees pinned minimatch 11.0.1 when this
was written; the pin moved to 11.0.10 in December 2026 (below), which satisfies
that range.

The withdrawn advisory GHSA-fc5q-39xc-vjpf (picomatch, "not a security issue",
2026-11-18) is no longer reported, and no exception exists for it.

## Audit report validation (December 2026)

`scripts/audit-dependencies.mjs` treats an audit report as complete only if
it explains every vulnerability it counts:

- **pnpm:** for each of low, moderate, high and critical,
  `metadata.vulnerabilities` must equal the number of findings of that
  severity in the details. pnpm forwards the registry's quick-audit response,
  which counts one vulnerability per finding (advisory × installed version);
  this was verified against real pnpm 10.30.2 reports, now kept as test
  fixtures. `info` is not reconciled, because pnpm `--json` always drops info
  advisories from the details. A count the details do not explain, or an
  unknown severity, makes the report invalid and the audit fails.
- **workbench-core npm lockfile:** CI runs `pnpm audit:workbench`, which
  applies the same validation to `npm audit --json` (report version 2,
  per-package counts, well-formed entries) instead of
  `npm audit --audit-level low`. Every severity is actionable, which is
  stricter than before (info was ignored), and so is every package affected
  through another.

No advisory is exempted by this validation. The legacy minimatch
classification above is unchanged.

## December 2026: minimatch 11.0.10

**minimatch 11.0.1 → 11.0.10** (root override `minimatch@>=9`, workbench-core
`overrides.minimatch`). Published 2026-12-01:

- GHSA-cf2h-pxjq-68xw (high, `>=11.0.0 <=11.0.6`): compiling a long wildcard
  pattern is quadratic. 8000 `*` parts took about 1.3 s on 11.0.1 and
  18 ms on 11.0.10.
- GHSA-c859-jr93-m5j4 (moderate, `>=7.4.0 <=11.0.7`): `escape()` output
  could match more or less than the literal. On 11.0.1, `escape('!secret.txt')`
  became a negation that matches `passwd`, and `escape('#notes.md')` became a
  comment.

Both are build tooling only (`app-builder-lib`, `@electron/universal`,
glob 14; nothing ships). 11.0.10 brings `@isaacs/nonrecursive-glob-match`
1.0.3 → 1.1.0 (same maintainer). The legacy 3.1.5 and 5.1.9 copies are outside
both ranges and stay as classified above. glob 14.0.6 now loads the
`^11.0.5` it declares (issue #120). A packaged Windows build has the same 21
asar files as before, and `main.js` is byte-identical, so electron-builder's
`files` matching is unchanged.

`scripts/dependency-regression.test.mjs` (`pnpm test:dependency-regression`,
run by the Dependency Audit job) loads the copy each consumer actually
resolves and checks the installed versions, both fixes and glob 14
compatibility.

## December 2026: tar 8.0.5 with a temporary node-gyp patch (not officially supported)

**This combination is a temporary measure. It is not supported by node-gyp
or electron-builder.** Removal is tracked in issue #123. Recheck upstream
weekly and before any release.

18 advisories were published 2026-12-01/02 against tar 7.5.22. They cover
symlink escapes from the extraction directory, PAX header injection, crashes
and DoS. Seventeen are fixed only in tar 8 (≥ 8.0.2). tar 8 is an API rewrite:
promises only, no Node streams, no `sync` option, Node ≥ 22. When this was
written, no electron-builder release (26.x, 27.0.0-alpha.15) and no node-gyp
release (≤ 13.1.0) declared tar 8.

- **Narrow overrides:** `app-builder-lib>tar` and `node-gyp>tar` are pinned
  to exactly **8.0.5**, for the only two tar consumers. tar 8.0.5 has SLSA
  provenance and no dependencies, and its lockfile integrity matches the
  registry. tar 7.5.22 and its dependencies are gone from the lockfile, and
  workbench-core has no tar.
- **app-builder-lib 26.15.7:** `targets/archive.js` uses
  `create({ file, portable, cwd, prefix }, [dir])`, and `util/electronGet.js`
  uses `extract({ file, cwd, strip: 1 })`. Both work unchanged on tar 8.0.5.
- **node-gyp 12.2.0:** `lib/install.js` extracts downloaded Node headers by
  piping into `tar.extract({ strip, cwd, filter, onwarn })`. tar 8 rejects
  that (`TypeError: extract needs input or file`), and the headers download
  fails. `patches/node-gyp@12.2.0.patch` (`pnpm.patchedDependencies`,
  pinned to node-gyp 12.2.0) applies the `lib/install.js` hunk of the
  **unmerged** upstream PR nodejs/node-gyp#3396, commit
  `2fa51a3c4de3353195ff9f3bf37965365314110b`:
  `(source) => tar.extract({ input: source, ... })`. Its `package.json` range
  change is not applied; the override supplies tar 8.0.5. Patch SHA-256
  `e52d8804db1e9759e4f07af757e58e949175f296dd9eb19e76ed8f8da47979de`, as
  recorded by pnpm.
- **Exposure:** build tooling only. Orca's desktop has no runtime
  dependencies, so electron-builder has no native modules to rebuild and does
  not run node-gyp when packaging. The installed app contains no
  `node_modules` and no tar or node-gyp code.

`scripts/dependency-regression.test.mjs` runs the **real node-gyp CLI**
against a local dist server, on Linux in the Dependency Audit job and on
Windows in the `windows-mcp` job. It covers: downloaded headers (with
checksum verification, and `node.lib` on Windows); a local `--tarball`;
failure on a truncated download and on a checksum mismatch, with nothing
installed; and archive entries that try to leave the extraction directory
(`..`, absolute paths, a symlink then a write through it), both through
node-gyp and through app-builder-lib's tar. These escape cases are boundary
guards: tar 7.5.22 also blocked them, so they do not reproduce the specific
tar 7 advisories. `.github/workflows/installer-smoke.yml` builds the real
NSIS installer on a disposable GitHub Windows VM, installs it silently,
launches the installed app, uninstalls it and checks the uninstall.
