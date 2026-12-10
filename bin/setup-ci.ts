#!/usr/bin/env node
/**
 * One-command CI setup.
 *
 *   npm run setup-ci
 *
 * Run it from a clone of YOUR fork, with credentials for the sandbox account. It:
 *   1. reads your GitHub owner, repository, and default branch from the git remote,
 *   2. deploys the CI_Role stack (reusing the account's GitHub OIDC provider if it has one),
 *   3. sets the repository variables the workflows read (through the `gh` CLI if it is
 *      installed and signed in, otherwise it prints them for you to paste).
 *
 * Options: --owner <o> --repo <r> --branch <b> --region <r> --yes
 */
import { IAMClient, ListOpenIDConnectProvidersCommand } from '@aws-sdk/client-iam';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  GitHubRepo,
  WorkflowVariables,
  branchFromRemoteHead,
  findGithubOidcProvider,
  formatVariables,
  ghVariableCommands,
  parseGitRemote,
  upstreamSampleOwner,
} from '../src/ci/setup';
import { PreflightError, confirmTarget, resolveTarget } from '../src/runner/preflight';

const ROOT = path.resolve(__dirname, '..', '..');
const STACK_NAME = 'NetworkGuardrailTestsCiRole';

class SetupError extends Error {}

interface Args {
  owner?: string;
  repo?: string;
  branch?: string;
  region?: string;
  yes: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { yes: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new SetupError(`option '${flag}' requires a value`);
      return v;
    };
    if (flag === '--owner') args.owner = value();
    else if (flag === '--repo') args.repo = value();
    else if (flag === '--branch') args.branch = value();
    else if (flag === '--region') args.region = value();
    else if (flag === '--yes') args.yes = true;
    else throw new SetupError(`unknown argument '${flag}'`);
  }
  return args;
}

function git(...args: string[]): string | undefined {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function resolveRepo(args: Args): { repo: GitHubRepo; branch: string } {
  let repo: GitHubRepo | undefined = args.owner && args.repo ? { owner: args.owner, repo: args.repo } : undefined;
  if (!repo) {
    const origin = git('remote', 'get-url', 'origin');
    repo = origin ? parseGitRemote(origin) : undefined;
  }
  if (!repo) {
    throw new SetupError(
      'could not work out your GitHub repository from the git remote. Pass --owner <org-or-user> --repo <name>.',
    );
  }
  if (upstreamSampleOwner(repo.owner)) {
    throw new SetupError(
      `your git remote points at the public ${repo.owner}/${repo.repo} repository. The CI role must trust your own ` +
        'repository: fork it, clone your fork (or run `git remote set-url origin <your fork>`), then run this again.',
    );
  }
  const head = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  const branch = args.branch ?? (head ? branchFromRemoteHead(head) : undefined) ?? 'main';
  return { repo, branch };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const { repo, branch } = resolveRepo(args);

  const target = await resolveTarget(args.region);
  const confirmed = await confirmTarget({
    target,
    action: `create the CI role stack '${STACK_NAME}' for GitHub repository ${repo.owner}/${repo.repo} (branch ${branch})`,
    yes: args.yes,
    interactive: Boolean(process.stdin.isTTY),
  });
  if (!confirmed) {
    console.error('Cancelled. Nothing was created.');
    return 2;
  }

  // Reuse the account's GitHub OIDC provider; an account can have only one per URL.
  const iam = new IAMClient({ region: target.region });
  const providers = await iam.send(new ListOpenIDConnectProvidersCommand({}));
  const existingProvider = findGithubOidcProvider((providers.OpenIDConnectProviderList ?? []).map((p) => p.Arn ?? ''));
  console.log(
    existingProvider
      ? `Reusing the existing GitHub OIDC provider ${existingProvider}`
      : 'No GitHub OIDC provider in this account yet; the stack will create one',
  );

  const outputsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guardrail-ci-')), 'outputs.json');
  const context = [
    `githubOwner=${repo.owner}`,
    `githubRepo=${repo.repo}`,
    `defaultBranch=${branch}`,
    ...(existingProvider ? [`existingOidcProviderArn=${existingProvider}`] : []),
  ].flatMap((c) => ['-c', c]);
  const deploy = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'aws-cdk', 'bin', 'cdk'),
      'deploy',
      STACK_NAME,
      '--app',
      'node dist/bin/ci-role.js',
      '--require-approval',
      'never',
      '--no-notices',
      '--outputs-file',
      outputsFile,
      ...context,
    ],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, AWS_REGION: target.region, AWS_DEFAULT_REGION: target.region, CDK_DEFAULT_REGION: target.region, CDK_DEFAULT_ACCOUNT: target.account },
    },
  );
  if (deploy.status !== 0) {
    throw new SetupError(`deploying the CI role stack failed (exit ${deploy.status}); see the output above`);
  }

  const outputs = JSON.parse(fs.readFileSync(outputsFile, 'utf8'))[STACK_NAME] as Record<string, string> | undefined;
  fs.rmSync(path.dirname(outputsFile), { recursive: true, force: true });
  const roleArn = outputs?.CiRoleArn ?? Object.entries(outputs ?? {}).find(([k]) => k.startsWith('CiRoleArn'))?.[1];
  if (!roleArn) {
    throw new SetupError(`the stack deployed but has no CiRoleArn output (outputs: ${JSON.stringify(outputs)})`);
  }

  const variables: WorkflowVariables = {
    GUARDRAIL_CI_ROLE_ARN: roleArn,
    SANDBOX_ACCOUNT_ID: target.account,
    AWS_REGION: target.region,
  };
  console.log('');
  const ghVersion = spawnSync('gh', ['--version'], { encoding: 'utf8' });
  const ghAuth = ghVersion.status === 0 ? spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' }) : undefined;
  if (ghAuth && ghAuth.status === 0) {
    let failed = false;
    for (const cmd of ghVariableCommands(variables, repo)) {
      const result = spawnSync('gh', cmd, { encoding: 'utf8' });
      if (result.status !== 0) {
        failed = true;
        console.error(`gh ${cmd.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`);
      }
    }
    if (!failed) {
      console.log(`Set GUARDRAIL_CI_ROLE_ARN, SANDBOX_ACCOUNT_ID, and AWS_REGION on ${repo.owner}/${repo.repo}.`);
      console.log('Done. Push to GitHub and open a pull request, or run Actions > network-guardrail-tests > Run workflow to verify the role.');
      return 0;
    }
  } else {
    console.log('The GitHub CLI (gh) is not installed or not signed in, so the variables were not set automatically.');
  }
  console.log(formatVariables(variables, repo));
  console.log('Then push to GitHub and run Actions > network-guardrail-tests > Run workflow to verify the role.');
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof SetupError || e instanceof PreflightError) {
      console.error(`error: ${e.message}`);
      process.exitCode = 2;
    } else {
      console.error(e);
      process.exitCode = 1;
    }
  },
);
