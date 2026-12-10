/**
 * Pre-deployment quota check. A full run needs more VPCs and Elastic IPs than a
 * new AWS account allows by default (5 of each per Region), so the runner checks
 * before deploying and prints the exact increase request instead of failing
 * halfway through.
 */

/** A per-Region quota that fixture stacks consume. */
export interface QuotaDefinition {
  readonly label: string;
  /** CloudFormation resource type counted in the fixture templates. */
  readonly resourceType: string;
  readonly serviceCode: string;
  readonly quotaCode: string;
  /** AWS default, used when the applied value cannot be read. */
  readonly awsDefault: number;
}

export const CHECKED_QUOTAS: readonly QuotaDefinition[] = [
  { label: 'VPCs', resourceType: 'AWS::EC2::VPC', serviceCode: 'vpc', quotaCode: 'L-F678F1CE', awsDefault: 5 },
  { label: 'Elastic IP addresses', resourceType: 'AWS::EC2::EIP', serviceCode: 'ec2', quotaCode: 'L-0263D0A3', awsDefault: 5 },
];

export interface QuotaStatus {
  readonly quota: QuotaDefinition;
  readonly needed: number;
  readonly inUse: number;
  readonly limit: number;
  /** True when the limit is the AWS default because the applied value could not be read. */
  readonly assumedDefault: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Template = any;

/** Counts how many of each checked resource type the given templates create. */
export function countNeeds(templates: Template[], quotas: readonly QuotaDefinition[] = CHECKED_QUOTAS): Map<string, number> {
  const needs = new Map<string, number>(quotas.map((q) => [q.quotaCode, 0]));
  for (const template of templates) {
    for (const r of Object.values<{ Type: string }>(template.Resources ?? {})) {
      const quota = quotas.find((q) => q.resourceType === r.Type);
      if (quota) {
        needs.set(quota.quotaCode, (needs.get(quota.quotaCode) ?? 0) + 1);
      }
    }
  }
  return needs;
}

/** Rounds a quota request up to the next multiple of 5, for a little headroom. */
export function suggestedQuota(required: number): number {
  return Math.ceil(required / 5) * 5;
}

/** Returns one problem per quota that the run would exceed, with the request command. */
export function quotaProblems(statuses: QuotaStatus[], region: string): string[] {
  return statuses
    .filter((s) => s.inUse + s.needed > s.limit)
    .map((s) => {
      const required = s.inUse + s.needed;
      return (
        `${s.quota.label}: this run needs ${s.needed}, ${s.inUse} already exist, and the quota is ${s.limit}` +
        `${s.assumedDefault ? ' (AWS default; the applied value could not be read)' : ''}. ` +
        `Raise it to at least ${required} (free; usually approved within hours):\n` +
        `    aws service-quotas request-service-quota-increase --region ${region} ` +
        `--service-code ${s.quota.serviceCode} --quota-code ${s.quota.quotaCode} --desired-value ${suggestedQuota(required)}`
      );
    });
}

export function formatQuotaStatus(statuses: QuotaStatus[]): string[] {
  return statuses.map(
    (s) =>
      `  ${s.quota.label}: need ${s.needed}, in use ${s.inUse}, quota ${s.limit}${s.assumedDefault ? ' (assumed default)' : ''}` +
      ` - ${s.inUse + s.needed <= s.limit ? 'OK' : 'NOT ENOUGH'}`,
  );
}
