/** Pure helpers for `npm run setup-ci`. Kept free of AWS and process calls so they can be unit-tested. */

export interface GitHubRepo {
  readonly owner: string;
  readonly repo: string;
}

/** Parses an https or ssh GitHub remote URL into owner and repository name. */
export function parseGitRemote(url: string): GitHubRepo | undefined {
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match ? { owner: match[1], repo: match[2] } : undefined;
}

/** Turns `origin/main` or `refs/remotes/origin/main` into `main`. */
export function branchFromRemoteHead(ref: string): string | undefined {
  const match = /(?:^|\/)origin\/(.+)$/.exec(ref.trim());
  return match ? match[1] : undefined;
}

/**
 * The CI_Role trusts exactly one repository. The public sample repository is not
 * the customer's, so refuse to trust it.
 */
export function upstreamSampleOwner(owner: string): boolean {
  return owner.toLowerCase() === 'aws-samples';
}

const GITHUB_OIDC_SUFFIX = 'oidc-provider/token.actions.githubusercontent.com';

/** Returns the ARN of an existing GitHub OIDC provider, if the account already has one. */
export function findGithubOidcProvider(providerArns: string[]): string | undefined {
  return providerArns.find((arn) => arn.endsWith(GITHUB_OIDC_SUFFIX));
}

/** Repository variables that the workflows read. */
export interface WorkflowVariables {
  readonly GUARDRAIL_CI_ROLE_ARN: string;
  readonly SANDBOX_ACCOUNT_ID: string;
  readonly AWS_REGION: string;
}

/** Arguments for `gh variable set` for each workflow variable. */
export function ghVariableCommands(vars: WorkflowVariables, repo: GitHubRepo): string[][] {
  return Object.entries(vars).map(([name, value]) => [
    'variable',
    'set',
    name,
    '--body',
    value,
    '--repo',
    `${repo.owner}/${repo.repo}`,
  ]);
}

/** The same settings as text a person can paste into the GitHub UI. */
export function formatVariables(vars: WorkflowVariables, repo: GitHubRepo): string {
  const lines = Object.entries(vars).map(([name, value]) => `  ${name} = ${value}`);
  return [
    `Set these as repository variables (not secrets) in github.com/${repo.owner}/${repo.repo}`,
    '(Settings > Secrets and variables > Actions > Variables):',
    ...lines,
  ].join('\n');
}
