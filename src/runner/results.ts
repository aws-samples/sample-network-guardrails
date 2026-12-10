import * as fs from 'fs';
import * as path from 'path';
import { RunReport, runSucceeded } from './full-suite';

/** Writes the machine-readable results file. */
export function writeResultsFile(file: string, report: RunReport, mode: string): void {
  const body = {
    runId: report.runId,
    mode,
    interrupted: report.interrupted,
    succeeded: runSucceeded(report),
    pairs: report.pairs.map((p) => ({
      scopeId: p.scopeId,
      manifest: p.manifestFile,
      compliant: fixtureJson(p.compliant),
      broken: fixtureJson(p.broken),
    })),
    cleanup: report.cleanup,
  };
  // `file` is the --results-file value the local operator passes to the CLI (default
  // results/guardrail-results.json). The operator already controls their own file system,
  // so no trust boundary is crossed.
  // nosemgrep: detect-non-literal-fs-filename, path-join-resolve-traversal
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  // nosemgrep: detect-non-literal-fs-filename
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

function fixtureJson(f: RunReport['pairs'][number]['compliant']) {
  return {
    stackName: f.stackName,
    outcome: f.outcome,
    analysisId: f.analysisId,
    excludedFindingCount: f.excludedFindingCount,
    findings: f.findings,
    messages: f.messages,
  };
}

/** Formats the end-of-run summary: one line per scope with compliant and broken outcomes. */
export function formatSummary(report: RunReport): string {
  const width = Math.max(8, ...report.pairs.map((p) => p.scopeId.length));
  const lines = [
    '',
    `Summary for run ${report.runId}`,
    `${'Scope'.padEnd(width)}  Compliant  Broken`,
    ...report.pairs.map((p) => `${p.scopeId.padEnd(width)}  ${p.compliant.outcome.padEnd(9)}  ${p.broken.outcome}`),
  ];
  for (const p of report.pairs) {
    for (const f of [p.compliant, p.broken]) {
      if (f.outcome !== 'pass') {
        lines.push('', `${f.outcome.toUpperCase()} ${p.scopeId} ${f.variant} (${f.stackName})${f.analysisId ? ` analysis ${f.analysisId}` : ''}`);
        lines.push(...f.messages.map((m) => `  ${m}`));
      }
    }
  }
  const c = report.cleanup;
  if (c.skipped) {
    lines.push('', `Left in place (run identifier ${report.runId}); delete them with \`npm run destroy\`:`);
    lines.push(...c.keptStacks.map((s) => `  ${s}`));
  } else {
    lines.push('', `Cleanup: ${c.destroyedStacks.length} stack(s) destroyed, ${c.deletedAnalyses.length} analysis record(s) deleted`);
    lines.push(...c.failedStacks.map((s) => `  FAILED to destroy ${s.stackName} after 3 attempts: ${s.error}`));
    lines.push(...c.failedAnalyses.map((a) => `  FAILED to delete analysis ${a.analysisId}: ${a.error}`));
  }
  if (report.interrupted) {
    lines.push('', 'Run was interrupted by a termination signal.');
  }
  lines.push('', runSucceeded(report) ? 'RESULT: PASS' : 'RESULT: FAIL');
  return lines.join('\n');
}
