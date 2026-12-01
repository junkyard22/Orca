import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { assessAudit, assessNpmAudit } from './audit-dependencies.mjs';

function report(versions, id = 'GHSA-g3hv-75wg-m249', name = 'minimatch') {
  return { metadata: { vulnerabilities: { info: 0, low: 0, moderate: versions.length, high: 0, critical: 0 } }, advisories: {
    advisory: { github_advisory_id: id, module_name: name, severity: 'moderate',
      findings: versions.map(version => ({ version, paths: ['parent>dependency'] })) },
  } };
}

test('only the two reviewed legacy minimatch releases are classified unaffected', () => {
  const result = assessAudit(report(['3.1.5', '5.1.9']));
  assert.equal(result.actionable.length, 0);
  assert.equal(result.unaffected.length, 2);
});

test('a vulnerable modern copy cannot be hidden alongside legacy copies', () => {
  const result = assessAudit(report(['3.1.5', '9.0.9', '10.2.6']));
  assert.deepEqual(result.actionable.map(finding => finding.version), ['9.0.9', '10.2.6']);
});

test('new versions, different advisories and other packages remain actionable', () => {
  assert.equal(assessAudit(report(['3.1.6'])).actionable.length, 1);
  assert.equal(assessAudit(report(['3.1.5'], 'GHSA-another-advisory')).actionable.length, 1);
  assert.equal(assessAudit(report(['3.1.5'], 'GHSA-g3hv-75wg-m249', 'another-package')).actionable.length, 1);
});

test('incomplete and failed reports fail closed', () => {
  for (const invalid of [null, {}, { error: 'registry unavailable' },
    { metadata: { vulnerabilities: {} }, advisories: {} },
    { ...report(['3.1.5']), advisories: {} },
    { ...report(['3.1.5']), advisories: { bad: { findings: [] } } }]) {
    assert.throws(() => assessAudit(invalid));
  }
});

test('a clean complete report passes', () => {
  assert.deepEqual(assessAudit({ metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } }, advisories: {} }),
    { actionable: [], unaffected: [] });
});

// ── pnpm: metadata must be fully explained by the advisory details ──
// pnpm forwards the registry quick-audit response; metadata.vulnerabilities
// counts one per finding (advisory x installed version) per severity. pnpm
// --json always drops `info` advisories from the details, so info is not
// reconciled. Fixtures are real pnpm 10.30.2 reports, trimmed to the fields
// the policy reads.

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
function pnpmReport(advisories) {
  const vulnerabilities = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const advisory of Object.values(advisories)) vulnerabilities[advisory.severity] += advisory.findings.length;
  return { metadata: { vulnerabilities }, advisories };
}
const one = (severity = 'high', findings = [{ version: '1.0.0', paths: ['root>dep'] }]) =>
  pnpmReport({ a: { github_advisory_id: 'GHSA-aaaa-aaaa-aaaa', module_name: 'dep', severity, findings } });

test('pnpm: a report declaring more vulnerabilities than its details explain is invalid', () => {
  for (const severity of ['low', 'moderate', 'high', 'critical']) {
    const report = one();
    report.metadata.vulnerabilities[severity] += 1;
    assert.throws(() => assessAudit(report), /do not match/, severity);
  }
});

test('pnpm: fewer declared vulnerabilities than detailed findings, or an unknown severity, is invalid', () => {
  const undercount = one('high', [{ version: '1.0.0', paths: ['root>dep'] }, { version: '2.0.0', paths: ['root>other>dep'] }]);
  undercount.metadata.vulnerabilities.high = 1;
  assert.throws(() => assessAudit(undercount), /do not match/);
  const unknown = one();
  unknown.advisories.a.severity = 'severe';
  assert.throws(() => assessAudit(unknown));
});

test('pnpm: real reports reconcile, counting per finding rather than per advisory', () => {
  const multi = fixture('pnpm-audit-real-multi-advisory');
  assert.equal(Object.keys(multi.advisories).length, 9);
  assert.deepEqual(multi.metadata.vulnerabilities, { info: 0, low: 0, moderate: 3, high: 6, critical: 1 });
  assert.equal(assessAudit(multi).actionable.length, 10);
  assert.equal(assessAudit(fixture('pnpm-audit-real-orca')).actionable.length, 1);
});

test('pnpm: info counts are not reconciled, because pnpm --json drops info advisories', () => {
  const report = one();
  report.metadata.vulnerabilities.info = 3;
  assert.equal(assessAudit(report).actionable.length, 1);
});

// ── npm (auditReportVersion 2), for the independent workbench-core lockfile ──

const ADVISORY_URL = 'https://github.com/advisories/';
const via = (id, name) => ({ source: 1, name, dependency: name, title: id, url: ADVISORY_URL + id, severity: 'moderate', range: '<1' });
function npmReport(vulnerabilities) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const v of Object.values(vulnerabilities)) counts[v.severity]++;
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { ...counts, total: Object.keys(vulnerabilities).length } } };
}
const entry = (name, severity, v, nodes = [`node_modules/${name}`]) => ({ name, severity, isDirect: false, via: v, effects: [], range: '*', nodes });

test('npm: every vulnerability is actionable, including info and packages affected only through another', () => {
  const report = npmReport({
    glob: entry('glob', 'moderate', [via('GHSA-qxr8-q827-836c', 'glob')]),
    rimraf: entry('rimraf', 'moderate', ['glob']),
    note: entry('note', 'info', [via('GHSA-iiii-iiii-iiii', 'note')]),
  });
  const result = assessNpmAudit(report);
  assert.deepEqual(result.actionable.map((f) => f.package).sort(), ['glob', 'note', 'rimraf']);
  assert.equal(result.actionable.find((f) => f.package === 'glob').id, 'GHSA-qxr8-q827-836c');
  assert.deepEqual(result.unaffected, []);
});

test('npm: a clean complete report passes', () => {
  assert.deepEqual(assessNpmAudit(npmReport({})), { actionable: [], unaffected: [] });
});

test('npm: malformed and failed reports fail closed', () => {
  const good = npmReport({ glob: entry('glob', 'moderate', [via('GHSA-qxr8-q827-836c', 'glob')]) });
  const invalids = [null, {}, { error: { code: 'ENOAUDIT' } }, { ...good, auditReportVersion: 1 },
    { ...good, vulnerabilities: [] }, { ...good, metadata: { vulnerabilities: { moderate: 1 } } },
    { ...good, vulnerabilities: {} },
    npmReport({ glob: { ...good.vulnerabilities.glob, via: 'glob' } }),
    npmReport({ glob: { ...good.vulnerabilities.glob, via: [] } }),
    npmReport({ glob: { ...good.vulnerabilities.glob, nodes: [] } }),
    npmReport({ glob: { ...good.vulnerabilities.glob, via: [42] } }),
    npmReport({ glob: { ...good.vulnerabilities.glob, name: 'other' } }),
    npmReport({ glob: { ...good.vulnerabilities.glob, severity: 'severe' } })];
  for (const invalid of invalids) assert.throws(() => assessNpmAudit(invalid), JSON.stringify(invalid)?.slice(0, 80));
});
