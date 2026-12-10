# Reference

Details behind the [README](../README.md): every command and option, quotas, CI setup, cost, cleanup, limits,
and how to add your own guardrail.

- [Repository layout](#repository-layout)
- [How a result is decided](#how-a-result-is-decided)
- [Prerequisites and quotas](#prerequisites)
- [Commands and options](#commands-and-options)
- [Use the guardrails against your own VPCs](#use-the-guardrails-against-your-own-vpcs)
- [Configure CI](#configure-ci)
- [Cost and duration](#cost-and-duration)
- [Orphan sweeper](#orphan-sweeper)
- [What the analysis cannot see](#what-the-analysis-cannot-see)
- [Add a new guardrail](#add-a-new-guardrail)

## Repository layout

| Path | What it is |
|---|---|
| [`src/scopes`](../src/scopes) | The eight guardrails as CDK constructs. Use these against your own VPCs. |
| [`src/fixtures`](../src/fixtures), [`manifests`](../manifests) | The correct and broken networks for each guardrail, and the expected result of each. `src/fixtures/shared` holds the shared network building blocks. |
| [`bin/guardrail.ts`](../bin/guardrail.ts), [`src/runner`](../src/runner) | The commands `fast`, `deploy`, `destroy`, `full`, and `scopes`, and the code that checks results. |
| [`bin/sweep.ts`](../bin/sweep.ts), [`src/sweeper`](../src/sweeper) | The orphan sweeper, which removes leftovers from interrupted runs. |
| [`bin/setup-ci.ts`](../bin/setup-ci.ts), [`src/ci`](../src/ci) | The CI role and its one-command setup. |
| [`examples/my-guardrails.ts`](../examples/my-guardrails.ts) | The eight guardrails bound to your own VPC and subnet IDs. |
| [`.github/workflows`](../.github/workflows) | Pull request check and daily cleanup. `npm run setup-ci` configures them. |
| [`test`](../test) | Unit tests, run by `npm run fast` and `npm test`. |

## How a result is decided

Each planted mistake is identified by its CloudFormation logical ID in the guardrail's manifest (for example
[`manifests/prod-dev-segmentation.json`](../manifests/prod-dev-segmentation.json)). After deployment, the broken
stack reports the AWS resource ID each logical ID became: for a route, the route table that holds it; for a
security group rule, the security group. The broken copy passes only if a **single** finding contains every one of
those resource IDs. Findings that involve none of the sample's resources are ignored, so other resources in the
account can't affect the result.

## Prerequisites

- Node.js 22 or later, npm, and git. (Node.js 20 still works, but the AWS SDK prints a support warning on every
  run.) The AWS CLI, for checking your identity and requesting quota increases.
- **`npm run fast`:** nothing else. It synthesizes and checks templates locally, makes no AWS calls, and needs no
  AWS credentials. It never deploys anything.
- **`deploy`, `destroy`, `full`, and `scopes`:** AWS credentials for the sandbox account (for example
  `AWS_PROFILE=guardrail-sandbox`) and `AWS_REGION` set (or pass `--region`). Administrator access to the
  sandbox account is the simplest choice; the permissions the CI role grants (see [Configure CI](#configure-ci))
  are also enough. No CDK bootstrap is needed; the runner deploys templates directly with CloudFormation.
  Before it deploys anything, the runner prints the account, identity, and Region it will use and asks you to
  confirm, so a wrong profile is caught early.

The sandbox account must be a **dedicated, disposable AWS account that contains no production workloads and no
production data**. The fixtures create internet gateways, Elastic IPs, and Transit Gateways, and the cleanup
tooling deletes tagged resources.

### Quotas

All sixteen stacks of a full run exist at the same time, so they need more than a new account allows:

| Per Region | A full run needs | AWS default | Quota code |
|---|---|---|---|
| VPCs | 22, plus the VPCs already there (the default VPC makes 23) | 5 | `vpc` / `L-F678F1CE` |
| Elastic IP addresses | 11, plus any already allocated | 5 | `ec2` / `L-0263D0A3` |

The other resources a full run uses stay under their defaults: 4 internet gateways, 2 NAT gateways, and 4 Transit
Gateways. Before deploying, the runner reads both quotas and your current usage. If either looks too small, it
warns you before the account confirmation and prints the exact request. It doesn't stop, because some accounts
allow more than their reported quota. If you continue and a quota is really reached, the stacks that failed are
reported as errors and everything is still cleaned up.

To request the increases in the [Service Quotas console](https://console.aws.amazon.com/servicequotas/home), in
the Region you'll deploy to:

| Service | Quota name | Quota code | Request |
|---|---|---|---|
| Amazon Virtual Private Cloud (Amazon VPC) | VPCs per Region | `L-F678F1CE` | 25 |
| Amazon Elastic Compute Cloud (Amazon EC2) | EC2-VPC Elastic IPs | `L-0263D0A3` | 15 |

1. Choose **AWS services**, then the service from the table.
2. Search for the quota name and select it.
3. Choose **Request increase at account level**, enter the value from the table, and choose **Request**.

If you already have VPCs or Elastic IPs in that Region, add them to the requested value. **Quota request history**
shows the status. Or use the AWS CLI:

```bash
aws service-quotas request-service-quota-increase --service-code vpc --quota-code L-F678F1CE --desired-value 25
aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-0263D0A3 --desired-value 15
```

Increases are free and usually approved within hours. You don't need them to deploy one rule at a time:
`npm run deploy -- <rule>` needs at most 6 VPCs and 4 Elastic IPs. Run `npm run destroy` before deploying the
next rule.

## Commands and options

```bash
npm ci

# Fast tier: synth every fixture and scope, template checks, unit tests. No AWS.
npm run fast

# Deploy and analyze, then leave everything in place to explore. Put options after the extra "--".
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 npm run deploy
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 npm run deploy -- internet-ingress

# Delete everything deploy created.
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 npm run destroy

# Deploy, analyze, evaluate, and clean up in one go (what CI runs).
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 npm run full
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 npm run scopes -- prod-dev-segmentation,egress-bypass
```

Each npm script builds first, then runs `node dist/bin/guardrail.js <command>`; you can call that directly
after `npm run build`. Every command that deploys refuses to start if fixture stacks from an earlier `deploy` are
still there, and tells you to run `npm run destroy` first.

Options for `deploy`, `full`, and `scopes` (`destroy` takes only `--yes` and `--region`; `deploy` always keeps
resources):

| Option | Default | Notes |
|---|---|---|
| `--poll-interval <s>` | 10 | Analysis status poll interval, 5 to 60 seconds. |
| `--analysis-timeout <s>` | 1800 | Per-analysis timeout, 60 to 7200 seconds. |
| `--yes` | off | Skip the account confirmation. Required when there is no terminal (for example in CI). |
| `--keep-resources` | off | Skip destruction; prints every stack left deployed and its run identifier. |
| `--results-file <path>` | `results/guardrail-results.json` | Machine-readable results, written on every run. |
| `--region <region>` | SDK default | AWS Region. |
| `--run-id <id>` | generated | Format `YYYYMMDDTHHMMSSZ-xxxxxx`. |

Exit status: `0` everything passed (and, for `full`, `scopes`, and `destroy`, cleanup succeeded); `1` a fixture failed or errored, or cleanup failed; `2`
usage, manifest, credentials, or configuration error, or you declined the account confirmation (nothing
deployed); `130`/`143` interrupted by SIGINT/SIGTERM (after
cleanup). On SIGINT or SIGTERM the runner starts nothing new, deletes the analysis records it created, and
destroys every stack it started; a second signal does not stop the cleanup.

`npm test` builds and runs the unit tests alone.

## Use the guardrails against your own VPCs

The fixtures consume the same constructs you deploy; there are no fixture-only code paths. Each construct
creates one `AWS::EC2::NetworkInsightsAccessScope` and one stack output with the scope ID. Construct
parameters accept literal IDs or CDK tokens. Synthesis fails with an error naming the construct and parameter
if a required parameter is missing or empty.

| Construct | Required parameters | Optional |
|---|---|---|
| `InternetIngressScope` | `loadBalancerSubnets: string[]` (subnet IDs) | `destinationVpcs: string[]` |
| `ProdDevSegmentationScope` | `prodVpc: string`, `devVpc: string` (different VPC IDs) | |
| `TgwSpokeIsolationScope` | `transitGateway: string`, `isolatedSpokeVpcs: string[]` (2 to 20 distinct VPC IDs) | |
| `EgressBypassScope` | `workloadSources: string[]` (VPC or subnet IDs), `inspectionPoints: string[]` (NAT gateway IDs or Network Firewall ARNs) | |
| `DatabaseAccessScope` | `databaseSubnets: string[]`, `databasePort: number` (1 to 65535), and at least one of `appTierSubnets` / `appTierSecurityGroups` | |
| `InternetManagementPortsScope` | none | `ports: number[]` (default 22 and 3389), `destinationVpcs: string[]` |
| `IngressInspectionScope` | `protectedSources: string[]` (subnet or VPC IDs), `inspectionPoints: string[]` (load balancer or Network Firewall ARNs) | |
| `RestrictedTierScope` | `allowedSources: string[]` (subnet, security group, or VPC IDs), and exactly one of `restrictedTag: { key, value }` (creates a tag-based Resource Group) or `restrictedResourceGroupArn: string` | |

With `restrictedTag`, resources tagged later are covered without changing the guardrail. The scope shows the
Resource Group's ARN; the group itself is in the Resource Groups console.

[`examples/my-guardrails.ts`](../examples/my-guardrails.ts) binds all eight to placeholder IDs:

```ts
new ProdDevSegmentationScope(stack, 'ProdDevSegmentation', {
  prodVpc: 'vpc-0bbbbbbbbbbbbbbb0',
  devVpc: 'vpc-0ccccccccccccccc0',
});

new DatabaseAccessScope(stack, 'DatabaseAccess', {
  databaseSubnets: ['subnet-0111111111111111a', 'subnet-0111111111111111b'],
  appTierSecurityGroups: ['sg-0222222222222222a'],
  databasePort: 5432,
});
```

Replace the IDs (delete any scope you don't need), then deploy and analyze:

```bash
npm ci
npm run deploy-my-guardrails   # builds, then runs `cdk deploy`; no `cdk bootstrap` needed
aws ec2 start-network-insights-access-scope-analysis --network-insights-access-scope-id <ScopeId output>
```

The scopes are plain CloudFormation resources with no assets, so the example uses `BootstraplessSynthesizer`
and deploys with your current credentials. Remove them later with `npm run destroy-my-guardrails`. If you ran
analyses on these scopes in the console, delete those analyses first, so CloudFormation can delete the scopes.

## Configure CI

[`guardrail-tests.yml`](../.github/workflows/guardrail-tests.yml) runs the fast tier on every pull request (forks
included, no AWS access), deploys only the set of changed guardrails for same-repository pull requests (or the full suite
when the runner, normalizer, manifest parser, shared fixture code, or dependencies change), and runs the full
suite weekly. [`orphan-sweep.yml`](../.github/workflows/orphan-sweep.yml) runs the orphan sweeper daily.

**Until you run `setup-ci`, the deploying jobs are skipped**, so a fresh fork runs only the fast tier and never
tries to reach AWS.

1. **Fork this repository and clone your fork.** The CI role trusts exactly one GitHub repository, yours.
2. **Run `npm run setup-ci`** with credentials for a dedicated, disposable sandbox account (no production
   workloads or data). It:

   - reads your GitHub owner, repository name, and default branch from `git remote` (override with
     `--owner`, `--repo`, `--branch`; it refuses to trust `aws-samples/*`),
   - shows the account and Region and asks you to confirm (`--yes` skips the question),
   - reuses the account's GitHub OIDC provider if it already has one, and deploys the CI role stack,
   - sets three repository **variables** (not secrets) with the `gh` CLI if it is installed and signed in, and
     otherwise prints them for you to paste under Settings > Secrets and variables > Actions > Variables:

     | Variable | Value |
     |---|---|
     | `GUARDRAIL_CI_ROLE_ARN` | The `CiRoleArn` output of the CI role stack |
     | `SANDBOX_ACCOUNT_ID` | The 12-digit sandbox account ID. Jobs stop before deploying if the assumed role is in another account. |
     | `AWS_REGION` | The Region the fixtures deploy to |

   The concurrency group is derived from `SANDBOX_ACCOUNT_ID`, so there is nothing else to edit.
3. **Push, then verify the role** (below).

What the role stack ([`src/ci/ci-role-stack.ts`](../src/ci/ci-role-stack.ts)) creates, in case you'd rather deploy
it yourself with `npx cdk deploy --app "node dist/bin/ci-role.js" -c githubOwner=<org> -c githubRepo=<repo>`
(optionally `-c defaultBranch=main -c maxSessionDurationSeconds=10800 -c existingOidcProviderArn=<arn>`):

   - The OIDC identity provider for `token.actions.githubusercontent.com` with audience `sts.amazonaws.com`
     (unless you pass an existing one).
   - The `network-guardrail-tests-ci` role. **Trust condition:** `aud` must equal `sts.amazonaws.com` and `sub`
     must equal exactly `repo:<owner>/<repo>:pull_request` or `repo:<owner>/<repo>:ref:refs/heads/<default-branch>`.
     No wildcards, so no other repository, owner, or branch can assume it.
   - **Maximum session duration:** 10800 seconds by default (3600 to 14400 accepted). The workflow requests
     10800 seconds for a 180-minute job.
   - **Permissions** (no wildcard actions): create CloudFormation stacks named `Guardrail*` only when the
     request carries the `GuardrailFixture` tag, and delete them only when they carry it; create EC2 and Network
     Access Analyzer resources only when the request carries the tag (`aws:RequestTag`) and only inside existing
     resources that carry it too (`aws:ResourceTag`), so a subnet can be created only in a VPC that carries the
     tag; `ec2:CreateTags` is allowed only as part of those create calls; modify or delete EC2 resources only when
     they carry the tag; and read-only `Describe*`/`Get*` actions that Network Access Analyzer and the sweeper
     need. The read-only actions are a managed policy (`ReadPolicy`), because IAM caps the inline policies on a role
     at 10,240 characters in total. For the `ingress-inspection` and `restricted-tier` test networks it can also create Network Load
     Balancers, target groups, listeners, and Resource Groups only with the tag, change or delete them only when they
     carry it, and create the Elastic Load Balancing service-linked role (that role only). Instances it launches must be
     `t3.nano`.

**Verify the role.** The role trusts only GitHub OIDC, so verify it through the workflow, not a local profile:
in GitHub, open **Actions > network-guardrail-tests > Run workflow** on the default branch. This runs the full
suite under the CI role. It should end with eight `pass  pass` rows and exit 0. If CloudFormation reports an
`AccessDenied` error, the CloudTrail event names the action to add to
[`src/ci/ci-role-stack.ts`](../src/ci/ci-role-stack.ts).

**Values you might change.** Each is marked `CHANGE ME` where it is used in the workflows: the three variables
above, the schedules (weekly full suite, daily sweep), and the scope selection. No AWS secrets are stored in
GitHub; the jobs use OIDC only.

Anyone with write access to your repository can open a pull request whose code runs with the CI role. To require a
reviewer's approval before each deploy, use a GitHub environment, as described in
[Recommended hardening](../THREAT-MODEL.md#recommended-hardening).

Every external action is pinned to a full commit SHA. Only the jobs that assume the CI role get
`id-token: write`; no job gets any other write permission.

## Cost and duration

Estimate for **us-east-1**, using on-demand prices published at the time of writing (check the
[VPC pricing page](https://aws.amazon.com/vpc/pricing/) and
[Transit Gateway pricing page](https://aws.amazon.com/transit-gateway/pricing/) before relying on it). Assumes
an otherwise empty sandbox account, all sixteen stacks deployed concurrently, and a run that finishes within one
clock hour.

| Item | Quantity | Unit price | Cost |
|---|---|---|---|
| Transit Gateway attachments (**billed per hour**, partial hours rounded up) | 10 attachment-hours | $0.05 | $0.50 |
| NAT gateways | 2 gateway-hours | $0.045 | $0.09 |
| Public IPv4 addresses (Elastic IPs) | 11 address-hours | $0.005 | $0.06 |
| `t3.nano` endpoint instances (internet-ingress, egress-bypass, internet-management-ports, ingress-inspection) | 10 instance-hours | $0.0052 | $0.05 |
| Network Load Balancers (ingress-inspection), with their public IPv4 address | 2 load-balancer-hours | $0.0225 + $0.005 | $0.06 |
| Instance root volumes (8 GiB gp3) | 80 GiB-hours | $0.08 per GiB-month | under $0.01 |
| Network Access Analyzer | 16 analyses × ~46 ENIs | $0.002 per ENI analyzed | $1.47 |
| **Total** | | | **about US$2.20** |

If the run crosses a clock-hour boundary, hourly items bill twice (about US$3.00). Expected wall-clock duration is
**35 to 50 minutes**: about 10 minutes to deploy (Transit Gateway attachments are the slowest), 5 to 15 minutes
of analysis, and 10 to 20 minutes to destroy. The fast tier costs nothing and takes about one to two minutes.

## Orphan sweeper

Crashed or cancelled runs can leave hourly-billed resources behind. Every fixture resource, fixture stack, and
analysis record carries the fixture tag `GuardrailFixture=sample-network-guardrails-test:<run-id>`, where the run
identifier begins with its UTC start time. The sweeper selects only items with this repository's tag that are
older than the threshold (whole hours, 1 to 168, default 6):

1. CloudFormation stacks with the tag (age from the stack creation time) are deleted first.
2. Then tagged EC2 and Network Access Analyzer resources that did not belong to a stack it just deleted (age from
   the run identifier): analysis records, access scopes, instances (terminated), volumes, NAT gateways, Elastic
   IPs, network interfaces, Transit
   Gateway attachments, Transit Gateway route tables, Transit Gateways, internet gateways, subnets, route tables,
   security groups, and VPCs, in that order.

Load balancers, target groups, listeners, and Resource Groups are removed with their stack, not one by one. If a
stack can't be deleted, `npm run destroy` lists any load balancer it left behind; delete it in the EC2 console.

It continues past failures, reports listed, deleted, and failed counts, and exits non-zero if anything failed.
Resources whose run identifier has no timestamp are reported and left alone.

```bash
# Report only
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 node dist/bin/sweep.js --max-age-hours 6 --dry-run
# Delete
AWS_PROFILE=guardrail-sandbox AWS_REGION=us-east-1 node dist/bin/sweep.js --max-age-hours 6
```

[`orphan-sweep.yml`](../.github/workflows/orphan-sweep.yml) runs it daily without `--dry-run`, once `setup-ci` has
run.

## What the analysis cannot see

- Network Access Analyzer evaluates paths **within a single AWS account** (and Region). It cannot see
  cross-account paths, on-premises networks, or paths through third-party appliances outside the account.
- An analysis that returns **zero findings does not show that paths outside the evaluated account are
  compliant**.
- It analyzes IPv4 TCP and UDP only and reports one direction at a time.
- An internet gateway (or virtual private gateway) can be the **start or end** of a path, which is exactly how
  `internet-ingress` (gateway as source) and `egress-bypass` (gateway as destination) use it. What the analyzer
  does not report is a path that **continues through** the gateway, such as one that leaves a VPC, crosses the
  internet, and enters another VPC. No scope here can detect VPC-to-VPC reachability over the public internet.
- AWS Network Firewall can appear on a path, but its rules are not evaluated. A path through a firewall may be
  reported even when the firewall's rules would block that traffic.
- See [How Network Access Analyzer works](https://docs.aws.amazon.com/vpc/latest/network-access-analyzer/how-network-access-analyzer-works.html).
- Paths that use an ENI's own public IP straight through an internet gateway are only reported when the ENI is
  attached to an instance. We observed that a standalone ENI with an Elastic IP and a direct internet route
  produced no finding, while the same ENI's egress through a NAT gateway was reported. The fixtures therefore use
  standalone ENIs as endpoints except in `internet-ingress` and `egress-bypass`, where the internet-facing ENIs are
  attached to `t3.nano` instances. The same applies to your own network: unattached ENIs won't show up in internet
  ingress or direct-egress findings.
- A subnet's route table does not stop inbound internet traffic to a public IP. If an ENI has a public IP and a
  security group open to the internet, it is reported as reachable even when its subnet has no route to the
  internet gateway (the route table only governs the return direction, and the analyzer reports one direction at
  a time). We observed this in testing. For inbound exposure, the controls that count are the public IP, the
  security group, and the network ACL.
- Network Access Analyzer shows paths that **are** possible, not where traffic is stopped: a network that follows
  the rule simply shows "No findings". To ask why one specific source can't reach one specific destination, use
  Reachability Analyzer in the same console.
- The fixtures prove the scope logic, not the behavior of your applications.

## Add a new guardrail

1. **The guardrail construct:** add `src/scopes/<scope-id>.ts` extending `GuardrailScope`, and register it in
   [`src/scopes/registry.ts`](../src/scopes/registry.ts) (and export it from `src/scopes/index.ts`).
2. **Compliant and broken fixtures:** add `src/fixtures/<scope-id>.ts` exporting a `FixtureDefinition` whose
   `build()` creates the compliant topology and, for the broken variant only, exactly one planted mistake
   (1 to 10 logical IDs) returned in `plantedViolations`. Give it VPC CIDRs that overlap no other fixture, and
   register it in [`src/fixtures/registry.ts`](../src/fixtures/registry.ts).
3. **The manifest:** add `manifests/<scope-id>.json` with `scopeId`, `compliantStackName` and
   `brokenStackName` (starting with `Guardrail`), `expectedCompliantFindingCount`, and
   `plantedViolationLogicalIds`.
4. Run the fast tier, then only the new scope:

   ```bash
   npm run fast
   npm run scopes -- <scope-id>
   ```

The fast tier fails if the broken template differs from the compliant template anywhere other than the
declared logical IDs, if CIDRs overlap, if a taggable resource lacks the fixture tag, or if a fixture opens
0.0.0.0/0 ingress or an internet gateway route it did not declare.

