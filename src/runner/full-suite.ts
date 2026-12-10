import { FIXTURE_TAG_KEY, fixtureTagValue } from '../constants';
import { SynthesizedFixtureStack } from '../fixtures/shared/fixture';
import { CloudOps, ResourceTag, StackAlreadyExistsError } from './cloud';
import { Outcome, PlantedViolation, evaluateBroken, evaluateCompliant } from './evaluator';
import { Finding, MalformedFindingError, normalizeFindings } from './normalizer';
import { SynthesizedPair } from './pairs';

export const DESTROY_ATTEMPTS = 3;
export const DESTROY_TIMEOUT_SECONDS = 30 * 60;

export interface FixtureResult {
  readonly stackName: string;
  readonly variant: 'compliant' | 'broken';
  outcome: Outcome;
  analysisId: string;
  findings: Finding[];
  excludedFindingCount: number;
  messages: string[];
  /** Broken fixture only: Planted_Violation logical IDs and their resolved resource IDs. */
  planted?: PlantedViolation[];
}

export interface PairResult {
  readonly scopeId: string;
  readonly manifestFile: string;
  readonly compliant: FixtureResult;
  readonly broken: FixtureResult;
}

export interface CleanupResult {
  readonly skipped: boolean;
  readonly keptStacks: string[];
  readonly deletedAnalyses: string[];
  readonly failedAnalyses: { analysisId: string; error: string }[];
  readonly destroyedStacks: string[];
  readonly failedStacks: { stackName: string; error: string }[];
}

export interface RunReport {
  readonly runId: string;
  readonly pairs: PairResult[];
  readonly cleanup: CleanupResult;
  readonly interrupted: boolean;
}

export interface FullSuiteOptions {
  readonly pairs: SynthesizedPair[];
  readonly runId: string;
  readonly pollIntervalSeconds: number;
  readonly analysisTimeoutSeconds: number;
  readonly keepResources: boolean;
  readonly cloud: CloudOps;
  /** Aborted when the process receives SIGINT or SIGTERM. */
  readonly interrupt: AbortSignal;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly destroyTimeoutSeconds?: number;
}

/** Display name for an analysis or scope in the console. */
export function analysisName(scopeId: string, stackName: string): string {
  return `guardrail ${scopeId}: ${stackName}`;
}

/** Sleeps for `ms`, resolving early when `signal` aborts. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

class RunState {
  /** Stacks for which this run called CreateStack (in call order). */
  readonly startedStacks: string[] = [];
  /** Analyses this run started. */
  readonly startedAnalyses: string[] = [];
}

function fixtureResult(stack: SynthesizedFixtureStack): FixtureResult {
  return {
    stackName: stack.stackName,
    variant: stack.variant,
    outcome: 'error',
    analysisId: '',
    findings: [],
    excludedFindingCount: 0,
    messages: [],
  };
}

function setOutcome(result: FixtureResult, outcome: Outcome, ...messages: string[]): void {
  result.outcome = outcome;
  result.messages.push(...messages);
}

/**
 * Full_Suite / scope-list execution: deploys every selected Fixture_Pair,
 * analyzes both fixtures, evaluates the findings, and always cleans up.
 */
export async function runFullSuite(options: FullSuiteOptions): Promise<RunReport> {
  const log = options.log ?? (() => undefined);
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const state = new RunState();
  const tags: ResourceTag[] = [{ key: FIXTURE_TAG_KEY, value: fixtureTagValue(options.runId) }];
  const interrupted = () => options.interrupt.aborted;

  const deploy = async (stack: SynthesizedFixtureStack): Promise<void> => {
    if (interrupted()) {
      throw new Error('run interrupted before deployment started');
    }
    state.startedStacks.push(stack.stackName);
    log(`[deploy] ${stack.stackName}: creating stack`);
    try {
      await options.cloud.createStack(stack.stackName, JSON.stringify(stack.template), tags, options.interrupt);
      log(`[deploy] ${stack.stackName}: CREATE_COMPLETE`);
    } catch (e) {
      if (e instanceof StackAlreadyExistsError) {
        // Not created by this run, so this run must not destroy it.
        state.startedStacks.splice(state.startedStacks.indexOf(stack.stackName), 1);
      }
      throw e;
    }
  };

  const analyze = async (result: FixtureResult, scopeId: string, guardrailId: string): Promise<Finding[] | undefined> => {
    if (interrupted()) {
      setOutcome(result, 'error', 'run interrupted before the analysis started');
      return undefined;
    }
    let analysisId: string;
    try {
      analysisId = await options.cloud.startAnalysis(scopeId, [
        ...tags,
        { key: 'Name', value: analysisName(guardrailId, result.stackName) },
      ]);
    } catch (e) {
      setOutcome(result, 'error', `could not start analysis for scope ${scopeId}: ${(e as Error).message}`);
      return undefined;
    }
    state.startedAnalyses.push(analysisId);
    result.analysisId = analysisId;
    log(`[analyze] ${result.stackName}: started ${analysisId}`);
    const started = now();
    const timeoutMs = options.analysisTimeoutSeconds * 1000;
    for (;;) {
      let status;
      try {
        status = await options.cloud.getAnalysisStatus(analysisId);
      } catch (e) {
        setOutcome(result, 'error', `analysis ${analysisId}: status check failed: ${(e as Error).message}`);
        return undefined;
      }
      if (status.status === 'succeeded') {
        break;
      }
      if (status.status === 'failed') {
        setOutcome(
          result,
          'error',
          `analysis ${analysisId} failed for stack ${result.stackName}: ${status.message ?? 'no status message'}`,
        );
        return undefined;
      }
      if (now() - started >= timeoutMs) {
        setOutcome(
          result,
          'error',
          `analysis ${analysisId} for stack ${result.stackName} timed out: not succeeded after ${options.analysisTimeoutSeconds}s`,
        );
        return undefined;
      }
      if (interrupted()) {
        setOutcome(result, 'error', `analysis ${analysisId} abandoned: run interrupted`);
        return undefined;
      }
      await sleep(options.pollIntervalSeconds * 1000, options.interrupt);
    }
    log(`[analyze] ${result.stackName}: ${analysisId} succeeded`);
    try {
      return normalizeFindings(await options.cloud.getAnalysisFindings(analysisId));
    } catch (e) {
      if (e instanceof MalformedFindingError) {
        setOutcome(result, 'fail', `analysis ${analysisId}: ${e.message}`);
      } else {
        setOutcome(result, 'error', `analysis ${analysisId}: could not read findings: ${(e as Error).message}`);
      }
      return undefined;
    }
  };

  const runPair = async (pair: SynthesizedPair): Promise<PairResult> => {
    const expectation = pair.plan.manifest.expectation;
    const c = fixtureResult(pair.compliant);
    const b = fixtureResult(pair.broken);
    const result: PairResult = { scopeId: expectation.scopeId, manifestFile: pair.plan.manifest.file, compliant: c, broken: b };

    // 1. Deploy both stacks.
    const deployed = await Promise.allSettled([deploy(pair.compliant), deploy(pair.broken)]);
    if (deployed.some((d) => d.status === 'rejected')) {
      [c, b].forEach((r, i) => {
        const own = deployed[i];
        const other = deployed[1 - i];
        if (own.status === 'rejected') {
          setOutcome(r, 'error', `stack ${r.stackName} failed to deploy: ${(own.reason as Error).message}`);
        } else if (other.status === 'rejected') {
          setOutcome(r, 'error', `not analyzed because paired stack ${[c, b][1 - i].stackName} failed to deploy`);
        }
      });
      return result;
    }

    // 2. Resolve scope IDs and Planted_Violation resource IDs from stack outputs.
    let compliantOutputs: Record<string, string>;
    let brokenOutputs: Record<string, string>;
    try {
      [compliantOutputs, brokenOutputs] = await Promise.all([
        options.cloud.getStackOutputs(pair.compliant.stackName),
        options.cloud.getStackOutputs(pair.broken.stackName),
      ]);
    } catch (e) {
      const message = `could not read stack outputs: ${(e as Error).message}`;
      setOutcome(c, 'error', message);
      setOutcome(b, 'error', message);
      return result;
    }

    const missingPlanted = expectation.plantedViolationLogicalIds.filter((id) => !brokenOutputs[id]);
    if (missingPlanted.length > 0) {
      const message = missingPlanted.map(
        (id) => `Planted_Violation logical ID '${id}' is not an output of broken stack ${pair.broken.stackName}; no analysis started`,
      );
      setOutcome(c, 'fail', ...message);
      setOutcome(b, 'fail', ...message);
      return result;
    }
    const planted: PlantedViolation[] = expectation.plantedViolationLogicalIds.map((id) => ({
      logicalId: id,
      resourceId: brokenOutputs[id],
    }));
    b.planted = planted;

    const compliantScope = compliantOutputs[pair.compliant.scopeOutputKey];
    const brokenScope = brokenOutputs[pair.broken.scopeOutputKey];
    if (!compliantScope || !brokenScope) {
      const message = `scope ID output '${pair.compliant.scopeOutputKey}' is missing from a fixture stack`;
      setOutcome(c, 'error', message);
      setOutcome(b, 'error', message);
      return result;
    }

    // 3. Analyze both fixtures.
    const [compliantFindings, brokenFindings] = await Promise.all([
      analyze(c, compliantScope, expectation.scopeId),
      analyze(b, brokenScope, expectation.scopeId),
    ]);
    if (!compliantFindings && !brokenFindings) {
      return result;
    }

    // 4. Evaluate against the Expectation_Manifest.
    let runResources: Set<string>;
    try {
      runResources = await options.cloud.listResourceIdsWithTag(FIXTURE_TAG_KEY, fixtureTagValue(options.runId));
    } catch (e) {
      const message = `could not list Fixture_Tag resources: ${(e as Error).message}`;
      if (compliantFindings) setOutcome(c, 'error', message);
      if (brokenFindings) setOutcome(b, 'error', message);
      return result;
    }
    if (compliantFindings) {
      const ev = evaluateCompliant(
        expectation.scopeId,
        c.stackName,
        compliantFindings,
        runResources,
        expectation.expectedCompliantFindingCount,
      );
      c.findings = ev.retained;
      c.excludedFindingCount = ev.excludedCount;
      setOutcome(c, ev.outcome, ...ev.messages);
    }
    if (brokenFindings) {
      const ev = evaluateBroken(expectation.scopeId, b.stackName, brokenFindings, runResources, planted);
      b.findings = ev.retained;
      b.excludedFindingCount = ev.excludedCount;
      setOutcome(b, ev.outcome, ...ev.messages);
    }
    return result;
  };

  const pairs = await Promise.all(
    options.pairs.map((p) =>
      runPair(p).catch((e: Error) => {
        // Defensive: unexpected errors become an errored pair, never an aborted run.
        const c = fixtureResult(p.compliant);
        const b = fixtureResult(p.broken);
        setOutcome(c, 'error', `unexpected error: ${e.message}`);
        setOutcome(b, 'error', `unexpected error: ${e.message}`);
        return { scopeId: p.plan.manifest.expectation.scopeId, manifestFile: p.plan.manifest.file, compliant: c, broken: b };
      }),
    ),
  );

  const cleanup = await cleanUp(state, options, log);
  return { runId: options.runId, pairs, cleanup, interrupted: interrupted() };
}

async function cleanUp(state: RunState, options: FullSuiteOptions, log: (line: string) => void): Promise<CleanupResult> {
  // An interrupted run always cleans up: a half-deployed fixture is not worth keeping.
  if (options.keepResources && !options.interrupt.aborted) {
    log(`[cleanup] keeping resources; leaving ${state.startedStacks.length} stack(s) and ${state.startedAnalyses.length} analysis record(s) in place`);
    for (const name of state.startedStacks) {
      log(`[cleanup] kept stack ${name} (run identifier ${options.runId})`);
    }
    return {
      skipped: true,
      keptStacks: [...state.startedStacks],
      deletedAnalyses: [],
      failedAnalyses: [],
      destroyedStacks: [],
      failedStacks: [],
    };
  }

  const deletedAnalyses: string[] = [];
  const failedAnalyses: { analysisId: string; error: string }[] = [];
  for (const id of state.startedAnalyses) {
    try {
      await options.cloud.deleteAnalysis(id);
      deletedAnalyses.push(id);
      log(`[cleanup] deleted analysis ${id}`);
    } catch (e) {
      failedAnalyses.push({ analysisId: id, error: (e as Error).message });
      log(`[cleanup] FAILED to delete analysis ${id}: ${(e as Error).message}`);
    }
  }

  const timeout = options.destroyTimeoutSeconds ?? DESTROY_TIMEOUT_SECONDS;
  const destroyedStacks: string[] = [];
  const failedStacks: { stackName: string; error: string }[] = [];
  await Promise.all(
    state.startedStacks.map(async (name) => {
      let lastError = '';
      for (let attempt = 1; attempt <= DESTROY_ATTEMPTS; attempt++) {
        log(`[cleanup] destroying ${name} (attempt ${attempt}/${DESTROY_ATTEMPTS})`);
        try {
          await options.cloud.deleteStack(name, timeout);
          destroyedStacks.push(name);
          log(`[cleanup] destroyed ${name}`);
          return;
        } catch (e) {
          lastError = (e as Error).message;
          log(`[cleanup] destroy attempt ${attempt} for ${name} failed: ${lastError}`);
        }
      }
      failedStacks.push({ stackName: name, error: lastError });
    }),
  );

  return { skipped: false, keptStacks: [], deletedAnalyses, failedAnalyses, destroyedStacks, failedStacks };
}

/** True when every fixture passed and every cleanup action succeeded. */
export function runSucceeded(report: RunReport): boolean {
  return (
    !report.interrupted &&
    report.pairs.every((p) => p.compliant.outcome === 'pass' && p.broken.outcome === 'pass') &&
    report.cleanup.failedAnalyses.length === 0 &&
    report.cleanup.failedStacks.length === 0
  );
}
