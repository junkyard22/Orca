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
break those consumers. Modern minimatch consumers are overridden to 11.0.1,
and modern glob consumers to 14.0.2. Legacy glob 7 retains its callback API.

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
declares `minimatch ^11.0.5`, while both trees still pin minimatch 11.0.1 (see
above). 11.0.1 already implements `braceExpandMax`, and with it glob 14.0.6
bounds a large `ignore` brace expansion (about 140 ms, flat) where 14.0.2 grows
with the pattern. Moving the minimatch pin to satisfy the declared range is a
separate decision.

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
