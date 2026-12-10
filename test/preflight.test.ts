import {
  GitHubRepo,
  branchFromRemoteHead,
  findGithubOidcProvider,
  formatVariables,
  ghVariableCommands,
  parseGitRemote,
  upstreamSampleOwner,
} from '../src/ci/setup';
import { PreflightError, TargetIdentity, confirmTarget } from '../src/runner/preflight';
import { parseArgs } from '../src/runner/config';

const target: TargetIdentity = {
  account: '111122223333',
  arn: 'arn:aws:sts::111122223333:assumed-role/Sandbox/me',
  region: 'us-east-1',
};

function confirm(overrides: Partial<Parameters<typeof confirmTarget>[0]>) {
  const lines: string[] = [];
  const promise = confirmTarget({
    target,
    action: 'deploy 2 fixture stack(s)',
    yes: false,
    interactive: true,
    print: (l) => lines.push(l),
    ...overrides,
  });
  return { promise, lines };
}

describe('account confirmation', () => {
  test('always shows the account, ARN, Region, and the sandbox warning', async () => {
    const { promise, lines } = confirm({ yes: true });
    await promise;
    const text = lines.join('\n');
    expect(text).toContain('account 111122223333');
    expect(text).toContain('assumed-role/Sandbox/me');
    expect(text).toContain('us-east-1');
    expect(text).toContain('disposable sandbox account');
  });

  test('--yes continues without asking', async () => {
    const ask = jest.fn();
    await expect(confirm({ yes: true, ask }).promise).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  test.each([
    ['y', true],
    ['Y', true],
    ['yes', true],
    [' YES ', true],
    ['', false],
    ['n', false],
    ['no', false],
    ['yep', false],
  ])('interactive answer %p -> %p', async (answer, expected) => {
    await expect(confirm({ ask: async () => answer }).promise).resolves.toBe(expected);
  });

  test('a non-interactive run without --yes is refused, never assumed', async () => {
    await expect(confirm({ interactive: false, ask: jest.fn() }).promise).rejects.toThrow(PreflightError);
    await expect(confirm({ interactive: false }).promise).rejects.toThrow(/pass --yes/);
  });
});

describe('--yes option', () => {
  test('defaults to false and is parsed', () => {
    expect(parseArgs(['full']).yes).toBe(false);
    expect(parseArgs(['full', '--yes']).yes).toBe(true);
    expect(parseArgs(['scopes', 'egress-bypass', '--yes']).yes).toBe(true);
  });
});

describe('setup-ci helpers', () => {
  test.each([
    ['https://github.com/octo/widgets.git', { owner: 'octo', repo: 'widgets' }],
    ['https://github.com/octo/widgets', { owner: 'octo', repo: 'widgets' }],
    ['https://github.com/octo/widgets/', { owner: 'octo', repo: 'widgets' }],
    ['https://user:token@github.com/octo/widgets.git', { owner: 'octo', repo: 'widgets' }],
    ['git@github.com:octo/widgets.git', { owner: 'octo', repo: 'widgets' }],
    ['ssh://git@github.com/octo/widgets.git', { owner: 'octo', repo: 'widgets' }],
    ['git@github.com:octo/my.repo.git', { owner: 'octo', repo: 'my.repo' }],
    ['  https://github.com/octo/widgets.git\n', { owner: 'octo', repo: 'widgets' }],
  ])('parses remote %p', (url, expected) => {
    expect(parseGitRemote(url)).toEqual(expected);
  });

  test.each(['https://gitlab.com/octo/widgets.git', 'https://github.com/octo', 'not a url', ''])(
    'rejects remote %p',
    (url) => {
      expect(parseGitRemote(url)).toBeUndefined();
    },
  );

  test('finds the default branch name from the remote HEAD', () => {
    expect(branchFromRemoteHead('origin/main')).toBe('main');
    expect(branchFromRemoteHead('refs/remotes/origin/develop')).toBe('develop');
    expect(branchFromRemoteHead('origin/release/1.0')).toBe('release/1.0');
    expect(branchFromRemoteHead('upstream/main')).toBeUndefined();
  });

  test('refuses to trust the public aws-samples repository', () => {
    expect(upstreamSampleOwner('aws-samples')).toBe(true);
    expect(upstreamSampleOwner('AWS-Samples')).toBe(true);
    expect(upstreamSampleOwner('octo')).toBe(false);
  });

  test('finds an existing GitHub OIDC provider and ignores others', () => {
    const github = 'arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com';
    expect(
      findGithubOidcProvider(['arn:aws:iam::111122223333:oidc-provider/accounts.google.com', github]),
    ).toBe(github);
    expect(findGithubOidcProvider(['arn:aws:iam::111122223333:oidc-provider/accounts.google.com'])).toBeUndefined();
    expect(findGithubOidcProvider([])).toBeUndefined();
  });

  test('builds gh commands and a paste-able summary for the three variables', () => {
    const repo: GitHubRepo = { owner: 'octo', repo: 'widgets' };
    const vars = {
      GUARDRAIL_CI_ROLE_ARN: 'arn:aws:iam::111122223333:role/network-guardrail-tests-ci',
      SANDBOX_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'us-east-1',
    };
    const commands = ghVariableCommands(vars, repo);
    expect(commands).toHaveLength(3);
    expect(commands[1]).toEqual(['variable', 'set', 'SANDBOX_ACCOUNT_ID', '--body', '111122223333', '--repo', 'octo/widgets']);
    const text = formatVariables(vars, repo);
    expect(text).toContain('github.com/octo/widgets');
    expect(text).toContain('GUARDRAIL_CI_ROLE_ARN = arn:aws:iam::111122223333:role/network-guardrail-tests-ci');
    expect(text).toContain('not secrets');
  });
});
