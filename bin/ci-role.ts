#!/usr/bin/env node
/**
 * CDK app for the CI_Role in the Sandbox_Account.
 *
 *   npx cdk deploy --app "node dist/bin/ci-role.js" \
 *     -c githubOwner=<owner> -c githubRepo=<repo> \
 *     [-c defaultBranch=main] [-c maxSessionDurationSeconds=10800] \
 *     [-c existingOidcProviderArn=arn:aws:iam::<account>:oidc-provider/token.actions.githubusercontent.com]
 */
import { App } from 'aws-cdk-lib';
import { CiRoleStack } from '../src/ci/ci-role-stack';
import { addNagChecks } from '../src/nag';

const app = new App({ analyticsReporting: false });
addNagChecks(app);
const ctx = (key: string): string | undefined => {
  const v = app.node.tryGetContext(key);
  return v === undefined || v === null || v === '' ? undefined : String(v);
};

const owner = ctx('githubOwner');
const repo = ctx('githubRepo');
if (!owner || !repo) {
  throw new Error('Pass -c githubOwner=<owner> -c githubRepo=<repo>');
}
const session = ctx('maxSessionDurationSeconds');

new CiRoleStack(app, 'NetworkGuardrailTestsCiRole', {
  githubOwner: owner,
  githubRepo: repo,
  defaultBranch: ctx('defaultBranch'),
  maxSessionDurationSeconds: session === undefined ? undefined : Number(session),
  existingOidcProviderArn: ctx('existingOidcProviderArn'),
});
