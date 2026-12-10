import { REPOSITORY_ID, parseFixtureTagValue } from '../constants';
import { runIdTimestamp } from '../runner/run-id';

export const MAX_AGE_HOURS = { default: 6, min: 1, max: 168 } as const;
export const STACK_DELETE_TIMEOUT_SECONDS = 30 * 60;

export interface TaggedStack {
  readonly stackName: string;
  readonly creationTime: Date;
  readonly tagValue: string;
}

export interface TaggedResource {
  readonly resourceId: string;
  /** EC2 DescribeTags resource type, for example `vpc` or `transit-gateway-attachment`. */
  readonly resourceType: string;
  readonly tagValue: string;
  /** Name of the CloudFormation stack that owns the resource, if any. */
  readonly ownerStack?: string;
}

/** AWS operations used by the Orphan_Sweeper. */
export interface SweeperOps {
  /** Every live CloudFormation stack carrying the Fixture_Tag key. */
  listTaggedStacks(): Promise<TaggedStack[]>;
  /** Every resource carrying the Fixture_Tag key with a value for this repository. */
  listTaggedResources(): Promise<TaggedResource[]>;
  deleteStack(stackName: string, timeoutSeconds: number): Promise<void>;
  /** Called once before resources are deleted (for example to revoke cross-referencing security group rules). */
  prepareResourceDeletion(resources: TaggedResource[]): Promise<void>;
  deleteResource(resource: TaggedResource): Promise<void>;
}

export class SweeperUsageError extends Error {}

/** Parses the operator-supplied age threshold; throws for anything but a whole number from 1 to 168. */
export function parseMaxAgeHours(raw: string | undefined): number {
  if (raw === undefined) {
    return MAX_AGE_HOURS.default;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < MAX_AGE_HOURS.min || Number(raw) > MAX_AGE_HOURS.max) {
    throw new SweeperUsageError(
      `invalid age threshold '${raw}': must be a whole number of hours from ${MAX_AGE_HOURS.min} to ${MAX_AGE_HOURS.max}`,
    );
  }
  return Number(raw);
}

/** Deletion order: dependents before the resources they depend on. */
export const DELETE_ORDER = [
  'network-insights-access-scope-analysis',
  'network-insights-access-scope',
  'instance',
  'volume',
  'natgateway',
  'elastic-ip',
  'network-interface',
  'transit-gateway-attachment',
  'transit-gateway-route-table',
  'transit-gateway',
  'internet-gateway',
  'subnet',
  'route-table',
  'security-group',
  'vpc',
];

export interface ListedItem {
  readonly kind: 'stack' | 'resource';
  readonly id: string;
  readonly type: string;
  readonly runId: string;
  readonly ageHours: number;
}

export interface SweepReport {
  readonly listedStacks: ListedItem[];
  readonly listedResources: ListedItem[];
  readonly deleted: string[];
  readonly failed: { id: string; error: string }[];
  readonly skippedUnknownAge: string[];
}

export interface SweepOptions {
  readonly ops: SweeperOps;
  readonly maxAgeHours: number;
  readonly dryRun: boolean;
  readonly now?: Date;
  readonly log?: (line: string) => void;
}

function hoursBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / 3_600_000;
}

/** Finds and (unless dry-run) deletes Fixture_Tag stacks and resources older than the threshold. */
export async function runSweeper(options: SweepOptions): Promise<SweepReport> {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => undefined);
  const skippedUnknownAge: string[] = [];

  const ours = (tagValue: string) => parseFixtureTagValue(tagValue)?.repositoryId === REPOSITORY_ID;

  const stacks = (await options.ops.listTaggedStacks())
    .filter((s) => ours(s.tagValue))
    .map((s) => ({ stack: s, age: hoursBetween(s.creationTime, now) }))
    .filter((s) => s.age > options.maxAgeHours);

  const resources: { resource: TaggedResource; age: number }[] = [];
  for (const r of await options.ops.listTaggedResources()) {
    if (!ours(r.tagValue)) {
      continue;
    }
    const created = runIdTimestamp(parseFixtureTagValue(r.tagValue)!.runId);
    if (!created) {
      skippedUnknownAge.push(r.resourceId);
      continue;
    }
    const age = hoursBetween(created, now);
    if (age > options.maxAgeHours) {
      resources.push({ resource: r, age });
    }
  }

  const listedStacks: ListedItem[] = stacks.map(({ stack, age }) => ({
    kind: 'stack',
    id: stack.stackName,
    type: 'AWS::CloudFormation::Stack',
    runId: parseFixtureTagValue(stack.tagValue)!.runId,
    ageHours: Math.floor(age),
  }));
  const listedResources: ListedItem[] = resources.map(({ resource, age }) => ({
    kind: 'resource',
    id: resource.resourceId,
    type: resource.resourceType,
    runId: parseFixtureTagValue(resource.tagValue)!.runId,
    ageHours: Math.floor(age),
  }));

  for (const item of [...listedStacks, ...listedResources]) {
    log(`[list] ${item.kind} ${item.id} type=${item.type} run=${item.runId} age=${item.ageHours}h`);
  }

  const deleted: string[] = [];
  const failed: { id: string; error: string }[] = [];
  if (options.dryRun) {
    log('[dry-run] nothing deleted');
    return { listedStacks, listedResources, deleted, failed, skippedUnknownAge };
  }

  const deletedStacks = new Set<string>();
  for (const { stack } of stacks) {
    try {
      log(`[delete] stack ${stack.stackName}`);
      await options.ops.deleteStack(stack.stackName, STACK_DELETE_TIMEOUT_SECONDS);
      deleted.push(stack.stackName);
      deletedStacks.add(stack.stackName);
    } catch (e) {
      failed.push({ id: stack.stackName, error: (e as Error).message });
      log(`[delete] FAILED stack ${stack.stackName}: ${(e as Error).message}`);
    }
  }

  const remaining = resources
    .map((r) => r.resource)
    .filter((r) => !(r.ownerStack && deletedStacks.has(r.ownerStack)))
    .sort((a, b) => rank(a.resourceType) - rank(b.resourceType));

  if (remaining.length > 0) {
    try {
      await options.ops.prepareResourceDeletion(remaining);
    } catch (e) {
      log(`[delete] preparation step failed (continuing): ${(e as Error).message}`);
    }
  }
  for (const r of remaining) {
    try {
      log(`[delete] ${r.resourceType} ${r.resourceId}`);
      await options.ops.deleteResource(r);
      deleted.push(r.resourceId);
    } catch (e) {
      failed.push({ id: r.resourceId, error: (e as Error).message });
      log(`[delete] FAILED ${r.resourceType} ${r.resourceId}: ${(e as Error).message}`);
    }
  }
  return { listedStacks, listedResources, deleted, failed, skippedUnknownAge };
}

function rank(type: string): number {
  const i = DELETE_ORDER.indexOf(type);
  return i === -1 ? DELETE_ORDER.length : i;
}

export function formatSweepReport(report: SweepReport, dryRun: boolean): string {
  const listed = report.listedStacks.length + report.listedResources.length;
  const lines: string[] = [];
  if (dryRun) {
    lines.push('Dry run: the following would be deleted');
    for (const i of [...report.listedStacks, ...report.listedResources]) {
      lines.push(`  ${i.id}  type=${i.type}  run=${i.runId}  age=${i.ageHours}h`);
    }
  }
  for (const f of report.failed) {
    lines.push(`FAILED to delete ${f.id}: ${f.error}`);
  }
  if (report.skippedUnknownAge.length > 0) {
    lines.push(`Skipped ${report.skippedUnknownAge.length} resource(s) whose run identifier carries no timestamp: ${report.skippedUnknownAge.join(', ')}`);
  }
  lines.push(
    `Orphan_Sweeper: listed ${listed} (${report.listedStacks.length} stack(s), ${report.listedResources.length} resource(s)), ` +
      `deleted ${report.deleted.length}, failed ${report.failed.length}`,
  );
  return lines.join('\n');
}
