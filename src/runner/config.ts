import { RUN_ID_PATTERN } from './run-id';

export const POLL_INTERVAL = { default: 10, min: 5, max: 60 } as const;
export const ANALYSIS_TIMEOUT = { default: 1800, min: 60, max: 7200 } as const;
export const DEFAULT_RESULTS_FILE = 'results/guardrail-results.json';

/** Exit status for configuration and usage errors (nothing was deployed). */
export const EXIT_USAGE = 2;

/**
 * - fast:    no AWS calls
 * - full:    every Fixture_Pair, cleaned up at the end (CI)
 * - scopes:  the listed pairs, cleaned up at the end (CI)
 * - deploy:  the listed pairs (or all), left in place so they can be explored in
 *            the Network Access Analyzer console
 * - destroy: deletes everything `deploy` created
 */
export type RunnerMode = 'fast' | 'full' | 'scopes' | 'deploy' | 'destroy';

export interface RunnerConfig {
  readonly mode: RunnerMode;
  /** Scope identifiers to run (modes `scopes` and `deploy`; empty in `deploy` means all). */
  readonly scopes: string[];
  readonly pollIntervalSeconds: number;
  readonly analysisTimeoutSeconds: number;
  readonly keepResources: boolean;
  /** Skip the account confirmation prompt (required for non-interactive runs). */
  readonly yes: boolean;
  readonly resultsFile: string;
  readonly region?: string;
  readonly runId?: string;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = `Usage:
  guardrail fast
      Synthesize every fixture and scope, run template checks and unit tests. No AWS calls.
  guardrail full [options]
      Deploy, analyze, and evaluate every Fixture_Pair that has an Expectation_Manifest.
  guardrail scopes <scope-id>[,<scope-id>...] [<scope-id> ...] [options]
      Deploy, analyze, and evaluate only the listed scopes.
  guardrail deploy [<scope-id>[,<scope-id>...]] [options]
      Deploy and analyze the listed scopes (all when none are listed) and leave
      everything in place, so you can explore the scopes and findings in the
      Network Access Analyzer console. Remove it all with 'guardrail destroy'.
  guardrail destroy [--yes] [--region <region>]
      Delete every fixture stack this sample deployed, and every analysis of its
      scopes (including ones you started in the console), then check that nothing
      billable is left.

Options (full, scopes, and deploy):
  --poll-interval <seconds>     Analysis status poll interval, ${POLL_INTERVAL.min}-${POLL_INTERVAL.max} (default ${POLL_INTERVAL.default})
  --analysis-timeout <seconds>  Analysis timeout, ${ANALYSIS_TIMEOUT.min}-${ANALYSIS_TIMEOUT.max} (default ${ANALYSIS_TIMEOUT.default})
  --yes                         Skip the account confirmation prompt (required when not run from a terminal)
  --keep-resources              Skip destruction of fixtures and analysis records
  --results-file <path>         Machine-readable results file (default ${DEFAULT_RESULTS_FILE})
  --region <region>             AWS Region (default: from the AWS SDK environment)
  --run-id <id>                 Run identifier, format YYYYMMDDTHHMMSSZ-xxxxxx (default: generated)`;

function wholeSeconds(name: string, raw: string, range: { min: number; max: number }): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(
      `invalid ${name} '${raw}': must be a whole number of seconds from ${range.min} to ${range.max}`,
    );
  }
  const value = Number(raw);
  if (value < range.min || value > range.max) {
    throw new UsageError(`invalid ${name} '${raw}': accepted range is ${range.min} to ${range.max} seconds`);
  }
  return value;
}

/** Parses command-line arguments. Throws UsageError for any invalid input. */
export function parseArgs(argv: string[]): RunnerConfig {
  const [command, ...rest] = argv;
  if (command !== 'fast' && command !== 'full' && command !== 'scopes' && command !== 'deploy' && command !== 'destroy') {
    throw new UsageError(command ? `unknown command '${command}'` : 'missing command');
  }

  let pollIntervalSeconds: number = POLL_INTERVAL.default;
  let analysisTimeoutSeconds: number = ANALYSIS_TIMEOUT.default;
  let keepResources = false;
  let yes = false;
  let resultsFile = DEFAULT_RESULTS_FILE;
  let region: string | undefined;
  let runId: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = (): string => {
      if (inline !== undefined) {
        return inline;
      }
      const next = rest[++i];
      if (next === undefined) {
        throw new UsageError(`option '${flag}' requires a value`);
      }
      return next;
    };
    switch (flag) {
      case '--poll-interval':
        pollIntervalSeconds = wholeSeconds('poll interval (--poll-interval)', value(), POLL_INTERVAL);
        break;
      case '--analysis-timeout':
        analysisTimeoutSeconds = wholeSeconds('analysis timeout (--analysis-timeout)', value(), ANALYSIS_TIMEOUT);
        break;
      case '--keep-resources':
        keepResources = true;
        break;
      case '--yes':
        yes = true;
        break;
      case '--results-file':
        resultsFile = value();
        break;
      case '--region':
        region = value();
        break;
      case '--run-id':
        runId = value();
        if (!RUN_ID_PATTERN.test(runId)) {
          throw new UsageError(`invalid run identifier '${runId}': expected format YYYYMMDDTHHMMSSZ-xxxxxx`);
        }
        break;
      default:
        if (arg.startsWith('--')) {
          throw new UsageError(`unknown option '${arg}'`);
        }
        positional.push(arg);
    }
  }

  if (command === 'fast') {
    if (positional.length > 0 || rest.length > 0) {
      throw new UsageError('the fast command takes no arguments or options');
    }
  }
  if (command === 'full' && positional.length > 0) {
    throw new UsageError(`unexpected argument '${positional[0]}' (use 'scopes' to select scopes)`);
  }

  const scopes = positional
    .flatMap((p) => p.split(','))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (command === 'scopes' && scopes.length === 0) {
    throw new UsageError('the scope list is empty: pass one or more scope identifiers');
  }
  if (command === 'deploy' && keepResources) {
    throw new UsageError('deploy always keeps resources; --keep-resources is not needed');
  }
  if (command === 'destroy') {
    const flags = rest.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]);
    if (positional.length > 0 || flags.some((f) => f !== '--yes' && f !== '--region')) {
      throw new UsageError('destroy takes only --yes and --region');
    }
  }

  return {
    mode: command,
    scopes: [...new Set(scopes)],
    pollIntervalSeconds,
    analysisTimeoutSeconds,
    keepResources: keepResources || command === 'deploy',
    yes,
    resultsFile,
    region,
    runId,
  };
}
