import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The upstream report names 10.2.6 and firstPhasePreProcess(). The registry's
// broader <11.0.1 range also matches these legacy releases, which do not have
// that preprocessing implementation. Keep their callable API for asar/filelist.
// https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249
const legacyMinimatch = new Set(['3.1.5', '5.1.9']);

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ── pnpm ────────────────────────────────────────────────────────────────────

function validatePnpmReport(report) {
  if (report?.error || !isRecord(report?.metadata?.vulnerabilities) || !isRecord(report.advisories)) {
    throw new Error('Audit returned an invalid or unsuccessful report');
  }
  for (const severity of SEVERITIES) {
    const count = report.metadata.vulnerabilities[severity];
    if (!Number.isInteger(count) || count < 0) throw new Error('Audit severity counts are incomplete');
  }
  const advisories = Object.values(report.advisories);
  if (Object.values(report.metadata.vulnerabilities).some(count => count > 0) && !advisories.length) {
    throw new Error('Audit reports vulnerabilities without advisory details');
  }
  // pnpm forwards the registry's quick-audit response, whose metadata counts one
  // vulnerability per finding (advisory x installed version) per severity.
  // Every counted vulnerability must therefore appear in the details, or the
  // report is incomplete. pnpm --json always drops `info` advisories from the
  // details (they are below every audit level), so info is not reconciled.
  const findingsBySeverity = { low: 0, moderate: 0, high: 0, critical: 0 };
  for (const advisory of advisories) {
    if (!Array.isArray(advisory?.findings) || !advisory.findings.length) throw new Error('Audit advisory has no findings');
    if (!SEVERITIES.includes(advisory.severity)) throw new Error('Audit advisory has an unknown severity');
    if (advisory.severity !== 'info') findingsBySeverity[advisory.severity] += advisory.findings.length;
  }
  for (const [severity, findings] of Object.entries(findingsBySeverity)) {
    if (report.metadata.vulnerabilities[severity] !== findings) {
      throw new Error(`Audit vulnerability counts do not match its advisory details (${severity}: ` +
        `${report.metadata.vulnerabilities[severity]} reported, ${findings} detailed)`);
    }
  }
  return advisories;
}

export function assessAudit(report) {
  const advisories = validatePnpmReport(report);
  const actionable = [];
  const unaffected = [];
  for (const advisory of advisories) {
    for (const finding of advisory.findings) {
      const entry = { id: advisory.github_advisory_id, package: advisory.module_name,
        severity: advisory.severity, version: finding.version, paths: finding.paths };
      if (advisory.github_advisory_id === 'GHSA-g3hv-75wg-m249' &&
          advisory.module_name === 'minimatch' && legacyMinimatch.has(finding.version)) {
        unaffected.push(entry);
      } else {
        actionable.push(entry);
      }
    }
  }
  return { actionable, unaffected };
}

// ── npm (auditReportVersion 2), for the independent workbench-core lockfile ──

function validateNpmReport(report) {
  if (!isRecord(report) || report.error || report.auditReportVersion !== 2 ||
      !isRecord(report.vulnerabilities) || !isRecord(report.metadata?.vulnerabilities)) {
    throw new Error('npm audit returned an invalid or unsuccessful report');
  }
  let total = 0;
  for (const severity of SEVERITIES) {
    const count = report.metadata.vulnerabilities[severity];
    if (!Number.isInteger(count) || count < 0) throw new Error('npm audit severity counts are incomplete');
    total += count;
  }
  // npm v2 reports count one vulnerability per vulnerable package.
  const entries = Object.entries(report.vulnerabilities);
  if (total !== entries.length) throw new Error('npm audit severity counts do not match its vulnerability details');
  for (const [name, entry] of entries) {
    if (!isRecord(entry) || entry.name !== name || !SEVERITIES.includes(entry.severity) ||
        !Array.isArray(entry.via) || entry.via.length === 0 ||
        !entry.via.every(via => typeof via === 'string' || (isRecord(via) && typeof via.url === 'string' && typeof via.name === 'string')) ||
        !Array.isArray(entry.nodes) || entry.nodes.length === 0 || !entry.nodes.every(node => typeof node === 'string')) {
      throw new Error(`npm audit entry is malformed: ${name}`);
    }
  }
  return entries;
}

/** Every vulnerability is actionable, including info and packages affected only through another. */
export function assessNpmAudit(report) {
  const actionable = validateNpmReport(report).map(([name, entry]) => ({
    id: entry.via.filter(isRecord).map(via => via.url.replace('https://github.com/advisories/', '')).join(',') || `via ${entry.via.join(',')}`,
    package: name, severity: entry.severity, nodes: entry.nodes,
  }));
  return { actionable, unaffected: [] };
}

// ── Running the audits ──────────────────────────────────────────────────────

function parseAuditOutput(result, label) {
  if (result.error || ![0, 1].includes(result.status)) {
    throw result.error ?? new Error(`${label} failed (${result.status}): ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

function report(assessment, label) {
  for (const finding of assessment.unaffected) {
    console.log(`NOT AFFECTED: ${finding.id} ${finding.package}@${finding.version} (legacy implementation; see docs/SECURITY_DEPENDENCIES.md)`);
  }
  for (const finding of assessment.actionable) console.error(JSON.stringify(finding));
  console.log(`${label}: ${assessment.actionable.length} actionable findings; ${assessment.unaffected.length} documented legacy range mismatches`);
  return assessment.actionable.length ? 1 : 0;
}

export function runAudit() {
  // pnpm supplies its JS entrypoint to package scripts. Run it without a shell
  // so Windows and Unix use the same command and preserve the audit exit code.
  if (!process.env.npm_execpath) throw new Error('Run this check with pnpm audit:dependencies');
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'audit', '--json'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return report(assessAudit(parseAuditOutput(result, 'pnpm audit')), 'pnpm audit');
}

export function runNpmAudit(directory) {
  const cwd = path.resolve(directory);
  readFileSync(path.join(cwd, 'package-lock.json')); // fail closed without the lockfile
  // Fixed arguments only. Windows needs a shell to resolve npm.cmd; it is given
  // one constant command string, never caller input.
  const options = { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };
  const args = ['audit', '--no-workspaces', '--json'];
  const result = process.platform === 'win32'
    ? spawnSync(`npm ${args.join(' ')}`, { ...options, shell: true })
    : spawnSync('npm', args, options);
  return report(assessNpmAudit(parseAuditOutput(result, 'npm audit')), `npm audit (${directory})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const npmIndex = process.argv.indexOf('--npm');
    process.exitCode = npmIndex === -1 ? runAudit() : runNpmAudit(process.argv[npmIndex + 1] ?? '');
  } catch (error) { console.error(error); process.exitCode = 1; }
}
