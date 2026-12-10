import { Finding } from './normalizer';

export type Outcome = 'pass' | 'fail' | 'error';

export interface PlantedViolation {
  readonly logicalId: string;
  readonly resourceId: string;
}

export interface Evaluation {
  readonly outcome: Outcome;
  readonly retained: Finding[];
  readonly excludedCount: number;
  readonly messages: string[];
}

/**
 * Keeps only findings that reference at least one resource carrying the
 * Fixture_Tag of the current run.
 */
export function filterToRun(findings: Finding[], runResourceIds: ReadonlySet<string>): {
  retained: Finding[];
  excludedCount: number;
} {
  const retained = findings.filter((f) => f.resourceIds.some((id) => runResourceIds.has(id)));
  return { retained, excludedCount: findings.length - retained.length };
}

export function describeFindings(findings: Finding[]): string[] {
  if (findings.length === 0) {
    return ['  (no findings)'];
  }
  return findings.map((f, i) => `  finding ${i + 1} [${f.findingId}]: ${f.resourceIds.join(' -> ')}`);
}

/** Compliant_Fixture assertion: retained count equals the expected count. */
export function evaluateCompliant(
  scopeId: string,
  stackName: string,
  findings: Finding[],
  runResourceIds: ReadonlySet<string>,
  expectedCount: number,
): Evaluation {
  const { retained, excludedCount } = filterToRun(findings, runResourceIds);
  const messages = [`${excludedCount} finding(s) excluded because they reference no resource from this run`];
  if (retained.length === expectedCount) {
    messages.push(`${retained.length} finding(s), as expected`);
    return { outcome: 'pass', retained, excludedCount, messages };
  }
  messages.push(
    `scope '${scopeId}' compliant fixture '${stackName}': expected ${expectedCount} finding(s), got ${retained.length}`,
    ...describeFindings(retained),
  );
  return { outcome: 'fail', retained, excludedCount, messages };
}

/**
 * Broken_Fixture assertion: at least one single retained finding contains the
 * resolved resource ID of every Planted_Violation logical ID.
 */
export function evaluateBroken(
  scopeId: string,
  stackName: string,
  findings: Finding[],
  runResourceIds: ReadonlySet<string>,
  planted: PlantedViolation[],
): Evaluation {
  const { retained, excludedCount } = filterToRun(findings, runResourceIds);
  const messages = [`${excludedCount} finding(s) excluded because they reference no resource from this run`];
  const match = retained.find((f) => planted.every((p) => f.resourceIds.includes(p.resourceId)));
  if (match) {
    messages.push(`finding '${match.findingId}' traverses every Planted_Violation resource`);
    return { outcome: 'pass', retained, excludedCount, messages };
  }
  messages.push(
    `scope '${scopeId}' broken fixture '${stackName}': ${
      retained.length === 0 ? 'no findings returned' : `none of ${retained.length} finding(s) traverses every Planted_Violation`
    }`,
    ...planted.map((p) => `  planted '${p.logicalId}' -> ${p.resourceId}`),
    ...describeFindings(retained),
  );
  return { outcome: 'fail', retained, excludedCount, messages };
}
