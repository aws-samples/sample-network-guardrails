import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FIXTURE_STACK_PREFIX } from '../constants';
import { FIXTURE_REGISTRY } from '../fixtures/registry';
import { FixtureDefinition, SynthesizedFixtureStack, synthesizeFixtureStack } from '../fixtures/shared/fixture';
import { SCOPE_REGISTRY } from '../scopes/registry';
import { FixturePairPlan, MANIFEST_DIR, REPO_ROOT, loadRepositoryManifests, planPair } from './pairs';
import { FAST_TIER_RUN_ID } from './run-id';
import {
  checkFixtureTags,
  cidrsFromTemplate,
  diffFixtureTemplates,
  findCidrOverlaps,
  internetGatewayRouteIds,
  missingPlantedIds,
  openIngressRuleIds,
} from './template-checks';

/** Result of one Fast_Tier check. */
export interface CheckResult {
  readonly name: string;
  /** Fixture_Pair, Fixture_Stack, Expectation_Manifest, or unit test the check applies to. */
  readonly subject: string;
  readonly passed: boolean;
  readonly details: string[];
}

export interface FastTierOptions {
  readonly manifestDir?: string;
  readonly registry?: ReadonlyMap<string, FixtureDefinition>;
  /** Run the Manifest_Parser, Manifest_Printer, and Finding_Normalizer unit tests (default true). */
  readonly runUnitTests?: boolean;
  /** Restrict unit tests to these jest path patterns (default: the whole suite). */
  readonly unitTestPatterns?: string[];
}

export interface FastTierReport {
  readonly checks: CheckResult[];
  readonly failed: CheckResult[];
}

class Recorder {
  readonly checks: CheckResult[] = [];

  record(name: string, subject: string, problems: string[]): boolean {
    this.checks.push({ name, subject, passed: problems.length === 0, details: problems });
    return problems.length === 0;
  }

  attempt<T>(name: string, subject: string, fn: () => T): T | undefined {
    try {
      const value = fn();
      this.record(name, subject, []);
      return value;
    } catch (e) {
      this.record(name, subject, [(e as Error).message]);
      return undefined;
    }
  }
}

/**
 * Runs every Fast_Tier check. Never deploys, never creates an AWS SDK client,
 * and needs no AWS credentials. A failing check never stops the remaining checks.
 */
export function runFastTier(options: FastTierOptions = {}): FastTierReport {
  const rec = new Recorder();
  const registry = options.registry ?? FIXTURE_REGISTRY;
  const manifestDir = options.manifestDir ?? MANIFEST_DIR;

  // Expectation_Manifests.
  const loaded = loadRepositoryManifests(manifestDir);
  for (const error of loaded.errors) {
    rec.record('manifest-parse', path.relative(REPO_ROOT, error.file) || error.file, error.problems);
  }
  for (const m of loaded.manifests) {
    rec.record('manifest-parse', path.relative(REPO_ROOT, m.file) || m.file, []);
    const expectedName = `${m.expectation.scopeId}.json`;
    rec.record(
      'manifest-file-name',
      m.file,
      path.basename(m.file) === expectedName ? [] : [`manifest file must be named '${expectedName}'`],
    );
    const badPrefix = [m.expectation.compliantStackName, m.expectation.brokenStackName].filter(
      (n) => !n.startsWith(FIXTURE_STACK_PREFIX),
    );
    rec.record(
      'stack-name-prefix',
      m.file,
      badPrefix.map((n) => `stack name '${n}' must start with '${FIXTURE_STACK_PREFIX}' (required by the CI role policy)`),
    );
  }
  rec.record('manifest-conflicts', manifestDir, loaded.conflicts);

  // One Fixture_Pair per registered scope.
  const manifestScopes = new Set(loaded.manifests.map((m) => m.expectation.scopeId));
  rec.record(
    'fixture-pair-coverage',
    'Scope_Library',
    SCOPE_REGISTRY.filter((s) => !manifestScopes.has(s.scopeId) || !registry.has(s.scopeId)).map(
      (s) => `scope '${s.scopeId}' has no ${registry.has(s.scopeId) ? 'Expectation_Manifest' : 'fixture definition'}`,
    ),
  );

  // Fixture synthesis and template checks.
  const synthesized: SynthesizedFixtureStack[] = [];
  for (const manifest of loaded.manifests) {
    const subject = `Fixture_Pair ${manifest.expectation.scopeId}`;
    const plan = planPair(manifest, registry);
    if (typeof plan === 'string') {
      rec.record('fixture-definition', subject, [plan]);
      continue;
    }
    const compliant = synthesize(rec, plan, 'compliant');
    const broken = synthesize(rec, plan, 'broken');
    for (const stack of [compliant, broken]) {
      if (stack) {
        synthesized.push(stack);
        checkStack(rec, plan, stack);
      }
    }
    if (compliant && broken) {
      checkPair(rec, plan, compliant, broken);
    }
  }

  rec.record(
    'cidr-overlap',
    'all Fixture_Stacks',
    findCidrOverlaps(synthesized.map((s) => ({ stackName: s.stackName, cidrs: cidrsFromTemplate(s) }))),
  );

  if (options.runUnitTests ?? true) {
    for (const check of runUnitTests(options.unitTestPatterns)) {
      rec.checks.push(check);
    }
  }

  return { checks: rec.checks, failed: rec.checks.filter((c) => !c.passed) };
}

function synthesize(
  rec: Recorder,
  plan: FixturePairPlan,
  variant: 'compliant' | 'broken',
): SynthesizedFixtureStack | undefined {
  const e = plan.manifest.expectation;
  const names = { compliant: e.compliantStackName, broken: e.brokenStackName };
  return rec.attempt('synthesize', `Fixture_Stack ${names[variant]}`, () =>
    synthesizeFixtureStack(plan.definition, names, variant, FAST_TIER_RUN_ID),
  );
}

function checkStack(rec: Recorder, plan: FixturePairPlan, stack: SynthesizedFixtureStack): void {
  const subject = `Fixture_Stack ${stack.stackName}`;
  const resources = stack.template.Resources ?? {};

  rec.record('fixture-tags', subject, checkFixtureTags(stack));

  const scopes = Object.values<{ Type: string }>(resources).filter(
    (r) => r.Type === 'AWS::EC2::NetworkInsightsAccessScope',
  ).length;
  rec.record(
    'single-access-scope',
    subject,
    scopes === 1 ? [] : [`expected exactly 1 AWS::EC2::NetworkInsightsAccessScope, found ${scopes}`],
  );
  rec.record(
    'scope-output',
    subject,
    stack.template.Outputs?.[stack.scopeOutputKey] ? [] : [`missing scope ID output '${stack.scopeOutputKey}'`],
  );

  const forbiddenTypes = Object.entries<{ Type: string }>(resources)
    .filter(([, r]) => r.Type.startsWith('AWS::RDS::'))
    .map(([id, r]) => `resource '${id}' is ${r.Type}; database endpoints must be ENIs`);
  rec.record('no-rds', subject, forbiddenTypes);

  // Endpoint instances: nano size only, no key pair, no instance profile, IMDSv2 required.
  const instanceProblems: string[] = [];
  for (const [id, r] of Object.entries<{ Type: string; Properties?: Record<string, any> }>(resources)) { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (r.Type !== 'AWS::EC2::Instance') continue;
    const p = r.Properties ?? {};
    if (typeof p.InstanceType !== 'string' || !p.InstanceType.endsWith('.nano')) {
      instanceProblems.push(`instance '${id}' type ${JSON.stringify(p.InstanceType)} is not a nano size`);
    }
    if (p.KeyName !== undefined) instanceProblems.push(`instance '${id}' must not have a key pair`);
    if (p.IamInstanceProfile !== undefined) instanceProblems.push(`instance '${id}' must not have an instance profile`);
    if (p.UserData !== undefined) instanceProblems.push(`instance '${id}' must not have user data`);
    if (p.MetadataOptions?.HttpTokens !== 'required') instanceProblems.push(`instance '${id}' must require IMDSv2`);
  }
  rec.record('endpoint-instances', subject, instanceProblems);

  const allowedIngress = new Set(plan.definition.internetIngressRuleIds ?? []);
  rec.record(
    'internet-ingress-rules',
    subject,
    openIngressRuleIds(stack.template)
      .filter((id) => !allowedIngress.has(id))
      .map((id) => `security group ingress '${id}' accepts 0.0.0.0/0 or ::/0 but is not declared as a required internet path`),
  );
  const allowedRoutes = new Set(plan.definition.internetGatewayRouteIds ?? []);
  rec.record(
    'internet-gateway-routes',
    subject,
    internetGatewayRouteIds(stack.template)
      .filter((id) => !allowedRoutes.has(id))
      .map((id) => `route '${id}' targets an internet gateway but is not declared as a required internet path`),
  );
}

function checkPair(
  rec: Recorder,
  plan: FixturePairPlan,
  compliant: SynthesizedFixtureStack,
  broken: SynthesizedFixtureStack,
): void {
  const planted = plan.manifest.expectation.plantedViolationLogicalIds;
  const subject = `Fixture_Pair ${plan.manifest.expectation.scopeId}`;

  rec.record(
    'planted-ids-in-template',
    `${subject} (${broken.stackName})`,
    missingPlantedIds(broken.template, planted).map(
      (id) => `Planted_Violation logical ID '${id}' declared in ${plan.manifest.file} is not a resource in '${broken.stackName}'`,
    ),
  );

  const outputs = broken.template.Outputs ?? {};
  const outputProblems = planted
    .filter((id) => !(id in outputs))
    .map((id) => `broken fixture '${broken.stackName}' does not export Planted_Violation output '${id}'`);
  const extra = broken.plantedOutputIds.filter((id) => !planted.includes(id));
  outputProblems.push(
    ...extra.map((id) => `broken fixture exports Planted_Violation output '${id}' that the manifest does not declare`),
  );
  const compliantPlanted = Object.keys(compliant.template.Outputs ?? {}).filter((id) => planted.includes(id));
  outputProblems.push(
    ...compliantPlanted.map((id) => `compliant fixture '${compliant.stackName}' exports Planted_Violation output '${id}'`),
  );
  rec.record('planted-outputs', subject, outputProblems);

  const diff = diffFixtureTemplates(compliant.template, broken.template, planted);
  const diffProblems = diff.unattributed.map((d) => `unattributed difference: ${d}`);
  if (diff.attributed.length === 0) {
    diffProblems.push('no template difference is attributed to the declared Planted_Violation logical IDs');
  }
  rec.record('template-diff', subject, diffProblems);
}

/** Runs the jest suite (compiled tests in dist/test) and converts each test into a check. */
function runUnitTests(patterns?: string[]): CheckResult[] {
  const jestBin = path.join(REPO_ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
  const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-jest-')), 'results.json');
  const args = [jestBin, '--ci', '--silent', '--json', `--outputFile=${outFile}`, ...(patterns ?? [])];
  const proc = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8', env: process.env });
  try {
    if (!fs.existsSync(outFile)) {
      return [
        {
          name: 'unit-tests',
          subject: 'jest',
          passed: false,
          details: [`jest did not produce results (exit ${proc.status}): ${(proc.stderr || proc.error?.message || '').slice(-2000)}`],
        },
      ];
    }
    const report = JSON.parse(fs.readFileSync(outFile, 'utf8')) as JestReport;
    const checks: CheckResult[] = [];
    for (const file of report.testResults) {
      const rel = path.relative(REPO_ROOT, file.name);
      if (file.assertionResults.length === 0) {
        checks.push({ name: 'unit-test', subject: rel, passed: false, details: [file.message || 'test file failed to run'] });
      }
      for (const a of file.assertionResults) {
        checks.push({
          name: 'unit-test',
          subject: `${rel} > ${a.fullName}`,
          passed: a.status === 'passed',
          details: a.status === 'passed' ? [] : (a.failureMessages ?? []).map((m) => m.split('\n')[0]),
        });
      }
    }
    if (checks.length === 0) {
      checks.push({ name: 'unit-tests', subject: 'jest', passed: false, details: ['no unit tests were found'] });
    }
    return checks;
  } finally {
    fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
  }
}

interface JestReport {
  testResults: {
    name: string;
    message: string;
    assertionResults: { fullName: string; status: string; failureMessages?: string[] }[];
  }[];
}

export function formatFastTierReport(report: FastTierReport): string {
  const lines: string[] = [];
  for (const c of report.failed) {
    lines.push(`FAIL [${c.name}] ${c.subject}`);
    for (const d of c.details) {
      lines.push(`     ${d}`);
    }
  }
  lines.push(
    `Fast_Tier: ${report.checks.length} check(s) executed, ${report.checks.length - report.failed.length} passed, ${report.failed.length} failed`,
  );
  return lines.join('\n');
}
