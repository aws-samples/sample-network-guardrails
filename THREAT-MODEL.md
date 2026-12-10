# Threat model

This document describes what this sample creates, who and what can reach it, the threats that apply, how the sample
mitigates them, and the risks that remain with you. [SECURITY.md](SECURITY.md) lists every intentional misconfiguration
in detail.

## Scope

| Asset | Where it lives | Why it matters |
|---|---|---|
| Your AWS credentials | Your machine (`AWS_PROFILE`), or short-lived GitHub Actions credentials | They can deploy and delete resources in the account they belong to. |
| The sandbox account | AWS | It receives the test networks. It must be dedicated and disposable. |
| The test networks (fixtures) | CloudFormation stacks named `Guardrail*` in the sandbox account | Some of them are deliberately exposed to the internet. |
| The CI role | IAM in the sandbox account, if you run `npm run setup-ci` | GitHub Actions uses it to deploy and delete test networks. |
| Your own network | Your account, if you use `npm run deploy-my-guardrails` | Only guardrail definitions are deployed there. Analysis results describe your network's exposure. |
| Results | `results/guardrail-results.json` on your machine (not committed), the console, and CI artifacts | They contain AWS resource IDs and network paths, not credentials or data. |

Out of scope: the security of AWS services themselves, the security of your machine and your GitHub account, and any
change you make to the sample's code.

## Actors and trust boundaries

```mermaid
flowchart LR
    U["You, with credentials<br/>for the sandbox account"] -->|"AWS APIs"| A
    G["GitHub Actions<br/>(your fork)"] -->|"OIDC, short-lived role session"| A
    I["The internet"] -->|"TCP 443 and 3389 to fixture public IPs and a load balancer"| A
    subgraph A["Sandbox AWS account"]
        C["CloudFormation stacks"] --> N["Test networks"]
        Z["Network Access Analyzer"] -->|"reads configuration only"| N
    end
```

1. **You to AWS.** Commands run on your machine with your credentials and call CloudFormation, EC2, Network Access
   Analyzer, and Service Quotas APIs.
2. **GitHub Actions to AWS.** Only if you set up CI. Workflow jobs exchange a GitHub OIDC token for a short-lived
   session on the CI role. No long-lived keys are stored anywhere.
3. **The internet to the test networks.** The `internet-ingress`, `egress-bypass`, `internet-management-ports`, and
   `ingress-inspection` test networks have public IPs or an internet-facing Network Load Balancer, and some of their
   security groups accept TCP 443 (and, in one broken network, TCP 3389) from anywhere, so the guardrails have real
   internet paths to analyze.
4. **Network Access Analyzer to the test networks.** It reads network configuration. It sends no traffic and changes
   nothing.

## Threats and mitigations

### 1. Deploying into the wrong account

You might run the sample with credentials for an account that holds real workloads.

- **Mitigations.** Before deploying or deleting anything, every command prints the account ID, the caller ARN, and the
  Region, and asks you to confirm. In CI, a job stops before any deployment if the assumed role belongs to an account
  other than the configured `SANDBOX_ACCOUNT_ID`. The README requires a dedicated, disposable account.
- **Remaining risk.** Someone with admin credentials confirms the prompt for the wrong account. The test networks
  would then exist in that account until `npm run destroy`.

### 2. Attack on the exposed test networks

Anyone on the internet can send traffic to the fixtures' public IPs and load balancer on TCP 443, and to one
broken fixture's web server on TCP 3389.

- **Mitigations.** Nothing listens on 443 or 3389, so the load balancer never has a healthy target and serves no
  traffic. The planted management-port rule uses RDP rather than SSH for that reason. The `t3.nano` instances run the stock Amazon Linux 2023 image, with no key
  pair, no instance profile (so no AWS credentials on the instance), no user data, IMDSv2 required, and an encrypted
  root volume. No other inbound port is open, so SSH on port 22 can't be reached. No data is stored anywhere in the
  test networks. They exist only until `npm run destroy`, or until the end of a CI run.
- **Remaining risk.** A newly disclosed vulnerability in the Amazon Linux image could apply while the networks are
  deployed. Deploy them only while you are using them.

### 3. Cleanup deleting resources the sample did not create

`destroy` and the orphan sweeper delete resources.

- **Mitigations.** `destroy` deletes only stacks whose names come from the sample's manifests **and** that carry the
  sample's tag, `GuardrailFixture=sample-network-guardrails-test:<run-id>`. A same-named stack without the tag is
  reported and left alone. It deletes only analyses of those stacks' scopes. The sweeper deletes only resources that
  carry the sample's tag and are older than the threshold (6 hours by default). Its `--dry-run` option lists them first.
- **Remaining risk.** Someone adds the sample's tag to a resource that isn't the sample's.

### 4. Misuse of the CI role

If you set up CI, code from a pull request runs in a job that can use the CI role.

- **Mitigations.**
  - **Who can assume it.** The trust policy accepts only GitHub OIDC tokens for your repository's `pull_request`
    events and your default branch. There are no wildcards, so no other repository, owner, or branch can assume it.
  - **Forks.** Pull requests from forks never reach the deploy job, and never request a token.
  - **What it can do.** The role has no wildcard actions. It can modify or delete resources only when they carry the
    sample's tag, and delete stacks only if they are named `Guardrail*` and tagged. It can launch only `t3.nano`
    instances from Amazon-owned images, into tagged subnets and security groups. Load balancers and Resource Groups
    follow the same tag rules, and the only IAM change it can make is creating the Elastic Load Balancing
    service-linked role. Statements on `Resource: "*"` are either read-only actions that don't support
    resource-level permissions, or modify and delete actions that need the tag on the resource.
  - **Where it can create.** A create call names more than the new resource. `CreateSubnet` also names the VPC, and
    `CreateNatGateway` names the subnet and Elastic IP. EC2 checks every resource in the call, but a request tag
    describes the request, not the VPC, so it can't show that the VPC is the sample's. The policy therefore has two
    kinds of statement. Create statements allow each action only on the resource type it creates, and only when the
    request carries the tag. They are split into tiers, so no create statement lists a type that one of its own actions
    acts in or on (a VPC is created in the first tier, a subnet in the second, a NAT gateway in the third). One more
    statement allows the actions that act in or on existing resources only when each of those resources already
    carries the tag. A tagged request against a VPC, subnet, Transit Gateway, security group, Elastic IP, or scope
    that isn't the sample's is denied. The role can't add the tag to an existing resource either: it can tag only in
    the call that creates a resource, or a resource that already has the tag.
  - **Limits.** Sessions last at most 3 hours (4 hours is the hard maximum). Only one deploy or sweep job runs in the
    account at a time. GitHub token permissions are read-only, apart from `id-token: write` on the jobs that need it.
- **Remaining risk.** Anyone with **write access** to your repository can open a pull request whose code runs with
  the role. That code could create tagged resources the sample doesn't need, such as extra NAT gateways, Transit
  Gateways, or load balancers, and run up cost. It can't create, change, or attach to resources outside the sample's
  tag, and it can't create long-lived credentials. If people you don't fully trust have write access, require approval before deploy jobs run (see
  [Recommended hardening](#recommended-hardening)).

### 5. Compromised dependencies

The sample installs npm packages and uses third-party GitHub Actions.

- **Mitigations.** Every direct dependency is pinned to an exact version, and `package-lock.json` pins every
  transitive one. CI installs with `npm ci`, which fails if the lock file doesn't match. Every GitHub Action is pinned
  to a full commit SHA.
- **Remaining risk.** A pinned version was already compromised upstream when it was pinned. Review dependency updates
  before you accept them.

### 6. Unexpected cost

Transit Gateway attachments, NAT gateways, instances, and public IPs are billed per hour while deployed.

- **Mitigations.** `deploy` prints the hourly cost, and `destroy` ends with a check that nothing billable is left. If
  you stop `deploy` partway (Ctrl-C), it deletes what it created. CI runs always clean up, retrying failed deletions,
  and the daily sweeper removes anything a crashed run left behind. The README gives a cost estimate.
- **Remaining risk.** You forget to run `npm run destroy` and don't use the CI sweeper.

### 7. Credential exposure

- **Mitigations.** The sample stores no credentials. CI uses OIDC sessions that expire, and no AWS secrets are kept in
  GitHub. Commands never print credential values. The fixture instances have no instance profile.
- **Remaining risk.** None specific to the sample. Protect your own AWS profile as usual.

### 8. False assurance

A guardrail that shows no findings can be read as proof that a network is secure.

- **Mitigations.** The README and [docs/REFERENCE.md](docs/REFERENCE.md#what-the-analysis-cannot-see) state the limits.
  Network Access Analyzer covers one account and Region. It doesn't see on-premises or cross-account paths, and it
  doesn't evaluate firewall rules. Zero findings says nothing about paths outside the analyzed account.
- **Remaining risk.** Results are misread. Treat the guardrails as one control among several.

### 9. Using the guardrails in your own account

`npm run deploy-my-guardrails` deploys guardrail definitions into the account you choose, which may be a real one.

- **Mitigations.** Only Network Access Scopes are deployed: no networks, no instances, no IAM roles. Analysis reads
  configuration and changes nothing.
- **Remaining risk.** Each finding describes a real exposure in your network, and anyone who can read Network Access
  Analyzer results in that account can see it. Limit who can read them, as you would for any security finding.

## Your responsibilities

- Use a dedicated, disposable sandbox account with no production workloads or data.
- Run `npm run destroy` when you finish exploring, and check the result ends with `DESTROY: COMPLETE`.
- If you set up CI, control who has write access to your repository, and review pull requests before they run.
- Review dependency and workflow updates before accepting them.

## Recommended hardening

These are optional. They aren't on by default because they add manual steps.

- **Require approval before CI deploys.** Create a GitHub environment, for example `guardrail-sandbox`, with required
  reviewers. Add `environment: guardrail-sandbox` to the `deploy-tests` job in
  [`.github/workflows/guardrail-tests.yml`](.github/workflows/guardrail-tests.yml). A job that uses an environment
  presents the OIDC subject `repo:<owner>/<repo>:environment:guardrail-sandbox`, so also add that subject to the trust
  policy in [`src/ci/ci-role-stack.ts`](src/ci/ci-role-stack.ts). Every deploy then waits for a reviewer's approval.
- **Run the sweeper more often** if many people use the same sandbox account, by changing its schedule in
  [`.github/workflows/orphan-sweep.yml`](.github/workflows/orphan-sweep.yml).
- **Set an AWS Budgets alert** on the sandbox account.
