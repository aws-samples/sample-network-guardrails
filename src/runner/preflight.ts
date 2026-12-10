import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import * as readline from 'readline';

/** The AWS account and Region a command is about to act on. */
export interface TargetIdentity {
  readonly account: string;
  readonly arn: string;
  readonly region: string;
}

export class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreflightError';
  }
}

/**
 * Resolves the account and Region from the default AWS credential chain, so the
 * operator sees exactly where resources will be created before anything is deployed.
 */
export async function resolveTarget(regionOverride?: string): Promise<TargetIdentity> {
  const sts = new STSClient({ region: regionOverride });
  let region: string;
  try {
    region = await sts.config.region();
  } catch {
    throw new PreflightError('no AWS Region is set: pass --region or set AWS_REGION (for example AWS_REGION=us-east-1)');
  }
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    if (!identity.Account || !identity.Arn) {
      throw new Error('the response had no account or ARN');
    }
    return { account: identity.Account, arn: identity.Arn, region };
  } catch (e) {
    throw new PreflightError(
      `could not use your AWS credentials: ${(e as Error).message}. ` +
        'Set AWS_PROFILE (or AWS_ACCESS_KEY_ID and friends) for your sandbox account.',
    );
  }
}

export interface ConfirmOptions {
  readonly target: TargetIdentity;
  /** What is about to happen, for example "deploy 10 fixture stacks". */
  readonly action: string;
  /** Skip the question (`--yes`). */
  readonly yes: boolean;
  /** True when stdin is a terminal that can answer. */
  readonly interactive: boolean;
  readonly ask?: (question: string) => Promise<string>;
  readonly print?: (line: string) => void;
}

function askOnTerminal(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/**
 * Shows the target account and asks the operator to confirm. Returns false when
 * the operator declines. Throws when no one can answer and `--yes` was not given,
 * so an unattended run never acts on an account nobody confirmed.
 */
export async function confirmTarget(options: ConfirmOptions): Promise<boolean> {
  const print = options.print ?? ((line: string) => console.log(line));
  print(`About to ${options.action}:`);
  print(`  account ${options.target.account} (${options.target.arn})`);
  print(`  Region  ${options.target.region}`);
  print('Use a dedicated, disposable sandbox account only. It must hold no production workloads or data.');
  if (options.yes) {
    return true;
  }
  if (!options.interactive) {
    throw new PreflightError('this is not an interactive terminal: pass --yes to confirm the account above');
  }
  const answer = await (options.ask ?? askOnTerminal)('Continue? [y/N] ');
  return /^y(es)?$/i.test(answer.trim());
}
