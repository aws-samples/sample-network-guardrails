import { parseArgs } from '../src/runner/config';
import { DeployedStack, DestroyOps, destroySucceeded, formatDestroyReport, planDestroy, runDestroy } from '../src/runner/destroy';
import { PairResult } from '../src/runner/full-suite';
import { formatDeployGuide, hourlyCostUsd, networkAccessAnalyzerUrl } from '../src/runner/guide';
import { loadRepositoryManifests, planPair, synthesizePair } from '../src/runner/pairs';
import { CHECKED_QUOTAS, QuotaStatus, countNeeds, formatQuotaStatus, quotaProblems, suggestedQuota } from '../src/runner/quotas';

const RUN = '20261029T120000Z-abcdef';
const OURS = `sample-network-guardrails-test:${RUN}`;

function allPairs() {
  return loadRepositoryManifests().manifests.map((m) => {
    const plan = planPair(m);
    if (typeof plan === 'string') throw new Error(plan);
    return synthesizePair(plan, RUN);
  });
}

const [VPC, EIP] = CHECKED_QUOTAS;

describe('quota check', () => {
  test('a full run needs 16 VPCs and 8 Elastic IPs', () => {
    const needs = countNeeds(allPairs().flatMap((p) => [p.compliant.template, p.broken.template]));
    expect(needs.get(VPC.quotaCode)).toBe(22);
    expect(needs.get(EIP.quotaCode)).toBe(11);
  });

  test('database-access alone needs 2 VPCs and no Elastic IPs', () => {
    const pair = allPairs().find((p) => p.plan.manifest.expectation.scopeId === 'database-access')!;
    const needs = countNeeds([pair.compliant.template, pair.broken.template]);
    expect(needs.get(VPC.quotaCode)).toBe(2);
    expect(needs.get(EIP.quotaCode)).toBe(0);
  });

  test('a default account (5 VPCs, 1 default VPC) gets the exact increase command', () => {
    const statuses: QuotaStatus[] = [
      { quota: VPC, needed: 16, inUse: 1, limit: 5, assumedDefault: false },
      { quota: EIP, needed: 8, inUse: 0, limit: 5, assumedDefault: true },
    ];
    const problems = quotaProblems(statuses, 'us-east-1');
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('VPCs: this run needs 16, 1 already exist, and the quota is 5');
    expect(problems[0]).toContain(
      'aws service-quotas request-service-quota-increase --region us-east-1 --service-code vpc --quota-code L-F678F1CE --desired-value 20',
    );
    expect(problems[1]).toContain('(AWS default; the applied value could not be read)');
    expect(problems[1]).toContain('--service-code ec2 --quota-code L-0263D0A3 --desired-value 10');
  });

  test('exactly enough is accepted', () => {
    const statuses: QuotaStatus[] = [{ quota: VPC, needed: 16, inUse: 1, limit: 17, assumedDefault: false }];
    expect(quotaProblems(statuses, 'us-east-1')).toEqual([]);
    expect(formatQuotaStatus(statuses)).toEqual(['  VPCs: need 16, in use 1, quota 17 - OK']);
  });

  test('suggested values round up to a multiple of 5', () => {
    expect([1, 5, 6, 17, 20].map(suggestedQuota)).toEqual([5, 5, 10, 20, 20]);
  });
});

describe('deploy and destroy commands', () => {
  test('deploy keeps resources, with or without a scope list', () => {
    expect(parseArgs(['deploy'])).toMatchObject({ mode: 'deploy', scopes: [], keepResources: true });
    expect(parseArgs(['deploy', 'internet-ingress,egress-bypass']).scopes).toEqual(['internet-ingress', 'egress-bypass']);
    expect(() => parseArgs(['deploy', '--keep-resources'])).toThrow(/always keeps resources/);
  });

  test('destroy accepts only --yes and --region', () => {
    expect(parseArgs(['destroy'])).toMatchObject({ mode: 'destroy', yes: false });
    expect(parseArgs(['destroy', '--yes', '--region', 'eu-west-1'])).toMatchObject({ yes: true, region: 'eu-west-1' });
    expect(parseArgs(['destroy', '--region=eu-west-1']).region).toBe('eu-west-1');
    expect(() => parseArgs(['destroy', 'internet-ingress'])).toThrow(/only --yes and --region/);
    expect(() => parseArgs(['destroy', '--keep-resources'])).toThrow(/only --yes and --region/);
  });

  test('full and scopes still clean up by default', () => {
    expect(parseArgs(['full']).keepResources).toBe(false);
    expect(parseArgs(['scopes', 'database-access']).keepResources).toBe(false);
  });
});

class FakeDestroyOps implements DestroyOps {
  readonly calls: string[] = [];
  constructor(
    private readonly stacks: Record<string, DeployedStack>,
    private readonly scopes: Record<string, string[]>,
    private readonly analyses: Record<string, string[]>,
    private readonly failing: string[] = [],
    private readonly leftovers: string[] = [],
  ) {}
  async describeStack(name: string) {
    return this.stacks[name];
  }
  async listStackScopes(name: string) {
    return this.scopes[name] ?? [];
  }
  async listScopeAnalyses(scope: string) {
    return this.analyses[scope] ?? [];
  }
  async deleteAnalysis(id: string) {
    this.calls.push(`analysis ${id}`);
    if (this.failing.includes(id)) throw new Error('AccessDenied');
  }
  async deleteStack(name: string) {
    this.calls.push(`stack ${name}`);
    if (this.failing.includes(name)) throw new Error('DELETE_FAILED');
  }
  async listLeftovers() {
    return this.leftovers;
  }
}

describe('destroy', () => {
  const stacks: Record<string, DeployedStack> = {
    GuardrailA: { stackName: 'GuardrailA', status: 'CREATE_COMPLETE', fixtureTag: OURS },
    GuardrailB: { stackName: 'GuardrailB', status: 'CREATE_FAILED', fixtureTag: OURS },
    GuardrailC: { stackName: 'GuardrailC', status: 'CREATE_COMPLETE' }, // same name, not ours
  };

  test('only stacks carrying this sample\'s tag are planned for deletion', async () => {
    const plan = await planDestroy(new FakeDestroyOps(stacks, {}, {}), ['GuardrailA', 'GuardrailB', 'GuardrailC', 'GuardrailD']);
    expect(plan.ours.map((s) => s.stackName)).toEqual(['GuardrailA', 'GuardrailB']);
    expect(plan.foreign.map((s) => s.stackName)).toEqual(['GuardrailC']);
  });

  test('deletes every analysis of each scope (including console-started ones) before the stacks', async () => {
    const ops = new FakeDestroyOps(stacks, { GuardrailA: ['nis-a'] }, { 'nis-a': ['nisa-runner', 'nisa-console'] });
    const plan = await planDestroy(ops, ['GuardrailA', 'GuardrailB', 'GuardrailC']);
    const report = await runDestroy(ops, plan);
    expect(ops.calls).toEqual(['analysis nisa-runner', 'analysis nisa-console', 'stack GuardrailA', 'stack GuardrailB']);
    expect(ops.calls).not.toContain('stack GuardrailC');
    expect(destroySucceeded(report)).toBe(true);
    const text = formatDestroyReport(report, plan);
    expect(text).toContain('Deleted 2 stack(s) and 2 analysis record(s).');
    expect(text).toContain('Left alone: stack GuardrailC');
    expect(text).toContain('state "deleted"');
    expect(text).toContain('DESTROY: COMPLETE');
  });

  test('retries a failing stack 3 times, keeps going, and reports leftovers', async () => {
    const ops = new FakeDestroyOps(stacks, {}, {}, ['GuardrailA'], ['NAT gateway nat-1 (available)']);
    const plan = await planDestroy(ops, ['GuardrailA', 'GuardrailB']);
    const report = await runDestroy(ops, plan);
    expect(ops.calls.filter((c) => c === 'stack GuardrailA')).toHaveLength(3);
    expect(report.destroyedStacks).toEqual(['GuardrailB']);
    expect(destroySucceeded(report)).toBe(false);
    const text = formatDestroyReport(report, plan);
    expect(text).toContain('FAILED to delete stack GuardrailA after 3 attempts: DELETE_FAILED');
    expect(text).toContain('NAT gateway nat-1 (available)');
    expect(text).toContain('DESTROY: INCOMPLETE');
  });
});

describe('deploy guide', () => {
  test('names each scope as the console shows it, with the expected result, cost, and how to clean up', () => {
    const pairs = allPairs().filter((p) => p.plan.manifest.expectation.scopeId === 'internet-ingress');
    const base = { findings: [], excludedFindingCount: 0, messages: [], outcome: 'pass' as const };
    const results: PairResult[] = [
      {
        scopeId: 'internet-ingress',
        manifestFile: 'manifests/internet-ingress.json',
        compliant: { ...base, stackName: 'GuardrailInternetIngressCompliant', variant: 'compliant', analysisId: 'nisa-c' },
        broken: {
          ...base,
          stackName: 'GuardrailInternetIngressBroken',
          variant: 'broken',
          analysisId: 'nisa-b',
          planted: [{ logicalId: 'AppHttpsFromInternet', resourceId: 'sg-0123' }],
        },
      },
    ];
    const text = formatDeployGuide(results, pairs, 'us-east-1');
    expect(text).toContain(networkAccessAnalyzerUrl('us-east-1'));
    expect(text).toContain('scope "guardrail internet-ingress: GuardrailInternetIngressCompliant/IngressScope"');
    expect(text).toContain('analysis nisa-c: expect "No findings"');
    expect(text).toContain('AppHttpsFromInternet (sg-0123)');
    expect(text).toContain('npm run destroy');
    expect(text).toMatch(/about US\$0\.\d\d per hour/);
  });

  test('a full deployment costs about 75 cents an hour while kept', () => {
    // 10 TGW attachments, 2 NAT gateways, 11 Elastic IPs, 10 instances, 2 load balancers with their public IP.
    expect(hourlyCostUsd(allPairs())).toBeCloseTo(10 * 0.05 + 2 * 0.045 + 11 * 0.005 + 10 * 0.0052 + 2 * 0.0275, 3);
  });
});
