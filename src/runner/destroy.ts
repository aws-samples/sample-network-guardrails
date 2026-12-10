import { REPOSITORY_ID, parseFixtureTagValue } from '../constants';
import { DESTROY_ATTEMPTS, DESTROY_TIMEOUT_SECONDS } from './full-suite';

/** A fixture stack that currently exists in the account. */
export interface DeployedStack {
  readonly stackName: string;
  readonly status: string;
  /** Value of the GuardrailFixture tag, if the stack has one. */
  readonly fixtureTag?: string;
}

/** AWS operations used by `destroy`. */
export interface DestroyOps {
  /** Returns the stack if it exists (any status except DELETE_COMPLETE), otherwise undefined. */
  describeStack(stackName: string): Promise<DeployedStack | undefined>;
  /** IDs of the Network Access Scopes in a stack. */
  listStackScopes(stackName: string): Promise<string[]>;
  /** Every analysis of a scope, including analyses started from the console. */
  listScopeAnalyses(scopeId: string): Promise<string[]>;
  deleteAnalysis(analysisId: string): Promise<void>;
  deleteStack(stackName: string, timeoutSeconds: number): Promise<void>;
  /** Descriptions of this sample's resources that still exist and could bill (not in a deleted state). */
  listLeftovers(): Promise<string[]>;
}

export interface DestroyPlan {
  /** Stacks that exist and carry this sample's tag: these are deleted. */
  readonly ours: DeployedStack[];
  /** Stacks with a fixture name that do not carry this sample's tag: left alone. */
  readonly foreign: DeployedStack[];
}

export interface DestroyReport {
  readonly deletedAnalyses: string[];
  readonly failedAnalyses: { id: string; error: string }[];
  readonly destroyedStacks: string[];
  readonly failedStacks: { stackName: string; error: string }[];
  readonly leftovers: string[];
  /** True when the leftover check itself could not run. */
  readonly leftoverCheckFailed?: string;
}

function isOurs(stack: DeployedStack): boolean {
  return stack.fixtureTag !== undefined && parseFixtureTagValue(stack.fixtureTag)?.repositoryId === REPOSITORY_ID;
}

/** Finds which fixture stacks exist, and which of them this sample created. */
export async function planDestroy(ops: DestroyOps, stackNames: string[]): Promise<DestroyPlan> {
  const ours: DeployedStack[] = [];
  const foreign: DeployedStack[] = [];
  for (const name of stackNames) {
    const stack = await ops.describeStack(name);
    if (stack) {
      (isOurs(stack) ? ours : foreign).push(stack);
    }
  }
  return { ours, foreign };
}

/**
 * Deletes every analysis of every scope in the given stacks (analyses started in
 * the console carry no tag, so they are found through their scope), then deletes
 * the stacks (3 attempts each), then checks for billable leftovers.
 */
export async function runDestroy(
  ops: DestroyOps,
  plan: DestroyPlan,
  log: (line: string) => void = () => undefined,
  timeoutSeconds: number = DESTROY_TIMEOUT_SECONDS,
): Promise<DestroyReport> {
  const deletedAnalyses: string[] = [];
  const failedAnalyses: { id: string; error: string }[] = [];

  for (const stack of plan.ours) {
    let scopes: string[] = [];
    try {
      scopes = await ops.listStackScopes(stack.stackName);
    } catch (e) {
      log(`[destroy] could not list scopes in ${stack.stackName}: ${(e as Error).message}`);
    }
    for (const scope of scopes) {
      let analyses: string[] = [];
      try {
        analyses = await ops.listScopeAnalyses(scope);
      } catch (e) {
        failedAnalyses.push({ id: scope, error: `could not list analyses: ${(e as Error).message}` });
        continue;
      }
      for (const id of analyses) {
        try {
          await ops.deleteAnalysis(id);
          deletedAnalyses.push(id);
          log(`[destroy] deleted analysis ${id} (scope ${scope})`);
        } catch (e) {
          failedAnalyses.push({ id, error: (e as Error).message });
          log(`[destroy] FAILED to delete analysis ${id}: ${(e as Error).message}`);
        }
      }
    }
  }

  const destroyedStacks: string[] = [];
  const failedStacks: { stackName: string; error: string }[] = [];
  await Promise.all(
    plan.ours.map(async ({ stackName }) => {
      let lastError = '';
      for (let attempt = 1; attempt <= DESTROY_ATTEMPTS; attempt++) {
        log(`[destroy] deleting ${stackName} (attempt ${attempt}/${DESTROY_ATTEMPTS})`);
        try {
          await ops.deleteStack(stackName, timeoutSeconds);
          destroyedStacks.push(stackName);
          log(`[destroy] deleted ${stackName}`);
          return;
        } catch (e) {
          lastError = (e as Error).message;
          log(`[destroy] attempt ${attempt} for ${stackName} failed: ${lastError}`);
        }
      }
      failedStacks.push({ stackName, error: lastError });
    }),
  );

  let leftovers: string[] = [];
  let leftoverCheckFailed: string | undefined;
  try {
    leftovers = await ops.listLeftovers();
  } catch (e) {
    leftoverCheckFailed = (e as Error).message;
  }
  return { deletedAnalyses, failedAnalyses, destroyedStacks, failedStacks, leftovers, leftoverCheckFailed };
}

export function destroySucceeded(report: DestroyReport): boolean {
  return (
    report.failedAnalyses.length === 0 &&
    report.failedStacks.length === 0 &&
    report.leftovers.length === 0 &&
    report.leftoverCheckFailed === undefined
  );
}

export function formatDestroyReport(report: DestroyReport, plan: DestroyPlan): string {
  const lines = [
    '',
    `Deleted ${report.destroyedStacks.length} stack(s) and ${report.deletedAnalyses.length} analysis record(s).`,
  ];
  for (const f of report.failedStacks) {
    lines.push(`FAILED to delete stack ${f.stackName} after ${DESTROY_ATTEMPTS} attempts: ${f.error}`);
  }
  for (const f of report.failedAnalyses) {
    lines.push(`FAILED to delete analysis ${f.id}: ${f.error}`);
  }
  for (const s of plan.foreign) {
    lines.push(`Left alone: stack ${s.stackName} has a fixture name but was not created by this sample.`);
  }
  if (report.leftoverCheckFailed !== undefined) {
    lines.push(`Could not check for leftovers: ${report.leftoverCheckFailed}`);
  } else if (report.leftovers.length > 0) {
    lines.push('Still present (run destroy again, or delete these in the console):');
    lines.push(...report.leftovers.map((l) => `  ${l}`));
  } else {
    lines.push(
      'Leftover check: none of this sample\'s resources remain.',
      'The console may still list NAT gateways and Transit Gateways from this sample with state "deleted" for about',
      'an hour. They are already gone and are not billed.',
    );
  }
  lines.push('', destroySucceeded(report) ? 'DESTROY: COMPLETE' : 'DESTROY: INCOMPLETE');
  return lines.join('\n');
}
