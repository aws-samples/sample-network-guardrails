import { SCOPE_REGISTRY } from '../scopes/registry';
import { FixtureResult, PairResult } from './full-suite';
import { SynthesizedPair } from './pairs';

/** Console page for Network Access Analyzer in a Region (commercial partition). */
export function networkAccessAnalyzerUrl(region: string): string {
  return `https://${region}.console.aws.amazon.com/networkinsights/home?region=${region}`;
}

export function cloudFormationUrl(region: string): string {
  return `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks`;
}

/** Approximate hourly cost of keeping fixtures deployed, from the hourly-billed resources in their templates (us-east-1 prices). */
export function hourlyCostUsd(pairs: SynthesizedPair[]): number {
  const prices: Record<string, number> = {
    'AWS::EC2::TransitGatewayAttachment': 0.05,
    'AWS::EC2::NatGateway': 0.045,
    'AWS::EC2::EIP': 0.005,
    'AWS::EC2::Instance': 0.0052,
    // Network Load Balancer hour plus its public IPv4 address.
    'AWS::ElasticLoadBalancingV2::LoadBalancer': 0.0225 + 0.005,
  };
  let total = 0;
  for (const p of pairs) {
    for (const t of [p.compliant.template, p.broken.template]) {
      for (const r of Object.values<{ Type: string }>(t.Resources ?? {})) {
        total += prices[r.Type] ?? 0;
      }
    }
  }
  return total;
}

function expectation(result: FixtureResult): string {
  if (result.variant === 'compliant') {
    return 'expect "No findings": the rule holds, nothing can take this path';
  }
  const planted = (result.planted ?? []).map((p) => `${p.logicalId} (${p.resourceId})`).join(', ');
  return `expect a finding; open it and the path goes through the planted mistake: ${planted || 'see the README'}`;
}

/** Tells the operator what to open in the console, what each analysis should show, and how to clean up. */
export function formatDeployGuide(results: PairResult[], pairs: SynthesizedPair[], region: string): string {
  const lines = [
    '',
    'Everything is deployed, analyzed, and left in place for you to explore.',
    '',
    `Open Network Access Analyzer: ${networkAccessAnalyzerUrl(region)}`,
    'Choose Network access scopes, open a scope below, and look at its latest analysis. You can also',
    'select a scope and choose Analyze to run it again yourself.',
  ];
  for (const r of results) {
    const pair = pairs.find((p) => p.plan.manifest.expectation.scopeId === r.scopeId);
    const rule = SCOPE_REGISTRY.find((s) => s.scopeId === r.scopeId)?.rule ?? '';
    lines.push('', `${r.scopeId}: ${rule}`);
    for (const [label, result, stack] of [
      ['Correct copy', r.compliant, pair?.compliant],
      ['Broken copy ', r.broken, pair?.broken],
    ] as const) {
      lines.push(`  ${label}  scope "${stack?.scopeName ?? result.stackName}"  [${result.outcome}]`);
      lines.push(`                analysis ${result.analysisId || '(not started)'}: ${expectation(result)}`);
    }
  }
  lines.push(
    '',
    `The networks themselves are in CloudFormation (${cloudFormationUrl(region)}) as Guardrail* stacks, and every`,
    'resource in them is named <stack>/<resource> in the VPC console.',
    '',
    `While deployed, this costs about US$${hourlyCostUsd(pairs).toFixed(2)} per hour (NAT gateways, Transit Gateway`,
    'attachments, instances, and public IPs). When you are done, delete everything with:',
    '',
    '    npm run destroy',
  );
  return lines.join('\n');
}
