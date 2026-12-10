#!/usr/bin/env node
/**
 * Orphan_Sweeper entry point.
 *
 *   node dist/bin/sweep.js [--max-age-hours <1-168>] [--dry-run] [--region <region>]
 *
 * Deletes CloudFormation stacks and EC2 / Network Access Analyzer resources
 * that carry this repository's Fixture_Tag and are older than the threshold
 * (default 6 hours). Exit status is 0 only when no deletion failed.
 */
import { AwsSweeperOps } from '../src/sweeper/aws-sweeper-ops';
import { SweeperUsageError, formatSweepReport, parseMaxAgeHours, runSweeper } from '../src/sweeper/sweeper';

const USAGE = 'Usage: sweep [--max-age-hours <1-168>] [--dry-run] [--region <region>]';

async function main(argv: string[]): Promise<number> {
  let rawAge: string | undefined;
  let dryRun = false;
  let region: string | undefined;
  let maxAgeHours: number;
  try {
    for (let i = 0; i < argv.length; i++) {
      const [flag, inline] = argv[i].includes('=') ? argv[i].split(/=(.*)/s, 2) : [argv[i], undefined];
      const value = () => {
        const v = inline ?? argv[++i];
        if (v === undefined) {
          throw new SweeperUsageError(`option '${flag}' requires a value`);
        }
        return v;
      };
      if (flag === '--max-age-hours') rawAge = value();
      else if (flag === '--dry-run') dryRun = true;
      else if (flag === '--region') region = value();
      else throw new SweeperUsageError(`unknown argument '${argv[i]}'`);
    }
    maxAgeHours = parseMaxAgeHours(rawAge);
  } catch (e) {
    if (e instanceof SweeperUsageError) {
      console.error(`error: ${e.message}\n${USAGE}`);
      return 2;
    }
    throw e;
  }

  console.log(`Orphan_Sweeper: age threshold ${maxAgeHours}h${dryRun ? ' (dry run)' : ''}`);
  const report = await runSweeper({
    ops: new AwsSweeperOps(region),
    maxAgeHours,
    dryRun,
    log: (line) => console.log(line),
  });
  console.log(formatSweepReport(report, dryRun));
  return report.failed.length === 0 ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e);
    process.exitCode = 1;
  },
);
