# Network-Access-Analyzer-GuardRails

Unit tests for your network design, built on
[Amazon VPC Network Access Analyzer](https://docs.aws.amazon.com/vpc/latest/network-access-analyzer/what-is-network-access-analyzer.html).
Read the companion article, [AWS Network Access Analyzer: Prove Your Network Is Secure Before Your Auditor Does](https://builder.aws.com/content/3FFGbW48cwPjMw8F63gu4hJpbiB/aws-network-access-analyzer-prove-your-network-is-secure-before-your-auditor-does), for the concepts and a console walkthrough.

> [!IMPORTANT]
> This sample is for demonstration and testing only and is not intended for production use. The broken test
> networks contain insecure configurations on purpose, such as security group rules open to the internet. Deploy
> them only in a dedicated, disposable AWS account. Review and test the guardrails before you rely on them.

## What this sample does

A **Network Access Scope** is a rule describing traffic that must never be possible, such as "nothing in prod may
reach dev". Network Access Analyzer reports every path in your account that breaks it. But a rule can be quietly
wrong: it might never match anything, or flag traffic you meant to allow.

This sample gives you **eight ready-made guardrails** as Network Access Scopes in AWS CDK, and **proves each one
works**. For every guardrail it deploys a **correct** network and a **broken** copy with **one realistic mistake**,
then analyzes both:

- The correct copy must have **no findings**: no false alarms.
- The broken copy must have a **finding whose path goes through the planted mistake**: it catches the real problem.

You then explore the results in the console, delete everything with one command, and use the same guardrails on
your own VPCs. Every resource is tagged `GuardrailFixture=sample-network-guardrails-test:<run-id>`, so cleanup only
touches this sample's resources.

![Architecture: CloudFormation deploys a correct and a broken copy of each network, Network Access Analyzer analyzes both, and the results are compared](docs/architecture.png)

## Prerequisites

- Node.js 22 or later, npm, git, and the AWS CLI.
- A **dedicated, disposable AWS account** with no production workloads or data, and credentials for it
  (administrator access is simplest). No `cdk bootstrap` is needed.
- To deploy all eight at once, raise two quotas in the Region: VPCs per Region (`L-F678F1CE`) to 25 and EC2-VPC
  Elastic IPs (`L-0263D0A3`) to 15. A new account has 5 of each; one guardrail at a time fits within that. See
  [Quotas](docs/REFERENCE.md#quotas) for the console steps.

## Deploy, explore, destroy

```bash
git clone https://github.com/aws-samples/sample-network-guardrails.git
cd sample-network-guardrails
npm ci
npm run fast                         # optional: about 5 seconds, no AWS calls

export AWS_PROFILE=<your-sandbox-profile> AWS_REGION=us-east-1
npm run deploy                       # all eight guardrails, about 15 to 20 minutes
npm run deploy -- database-access    # or just one, a few minutes
```

`deploy` asks you to confirm the account and Region, then prints `pass  pass` for each guardrail, the console link,
and the scope names to open. **Nothing is deleted until you say so.** All eight cost about **US$0.75 per hour**
while deployed. When you're done:

```bash
npm run destroy
```

`destroy` deletes every analysis and stack, then checks nothing billable is left (`DESTROY: COMPLETE`). NAT and
Transit Gateways may show as **deleted** for about an hour; they're gone and not billed.

## The eight guardrails and what to check in the console

In the [Network Access Analyzer console](https://console.aws.amazon.com/networkinsights/), choose **Network access
scopes**. Each guardrail has a `…Compliant/…` and a `…Broken/…` scope. Open a scope to see its rule, then its latest
analysis: Compliant shows **No findings**; Broken has a finding whose path goes through the mistake below.

| Guardrail | Rule | Correct copy: no findings | Broken copy: the finding's path goes through |
|---|---|---|---|
| `internet-ingress` | Only the load balancer tier may be reachable from the internet. | The load balancer is reachable (allowed); the app server accepts 443 only from the load balancer. | The **app security group rule allowing 443 from 0.0.0.0/0**: internet gateway → app security group → app server |
| `prod-dev-segmentation` | Nothing in prod may reach dev. | Prod and dev share a Transit Gateway, but prod's route table has no route to dev. | The **dev Transit Gateway route table** that prod's attachment was wrongly associated with: prod → `DevTgwRouteTable` → dev |
| `tgw-spoke-isolation` | Isolated spokes may not reach each other. | Both spokes reach shared services (allowed), but not each other. | **Spoke A's Transit Gateway route table with spoke B's route propagated into it**: spoke A → `SpokeATgwRouteTable` → spoke B |
| `egress-bypass` | Internet traffic must go through the NAT gateway or firewall. | The workload reaches the internet only through the NAT gateway (allowed). | The **workload route table sending 0.0.0.0/0 straight to the internet gateway**: workload → `WorkloadRouteTable` → internet gateway |
| `database-access` | Only the app tier may reach the database port. | The app tier reaches the database on 5432 (allowed); nothing else does. | The **database security group rule allowing 5432 from the batch tier**: batch server → database security group → database |
| `internet-management-ports` | SSH (22) and RDP (3389) are never reachable from the internet. | A public server is reachable on 443, but not on a management port. | The **web security group rule allowing 3389 from 0.0.0.0/0**: internet gateway → web security group → web server |
| `ingress-inspection` | Internet traffic to protected subnets must pass through a load balancer or firewall. | The app server is reachable only through the Network Load Balancer (allowed). | The **Elastic IP added to the app server**: internet gateway → app security group → app server, skipping the load balancer |
| `restricted-tier` | Resources tagged as restricted are reachable only from approved sources. | Only the app tier reaches the tagged server. | The **restricted security group rule allowing the batch tier**: batch server → restricted security group → restricted server |

The networks are `Guardrail*` stacks in CloudFormation; in the VPC console, resources are named
`<stack>/<resource>`, for example `GuardrailInternetIngressBroken/AppSecurityGroup`.

## Check your own network with the guardrails

This deploys **only the scopes**, with no test networks. Analyzing a scope reads your configuration without
changing it, so you can use it in the account that holds the network you want to check.

1. Put your VPC, subnet, and security group IDs in [`examples/my-guardrails.ts`](examples/my-guardrails.ts), and
   delete the guardrails you don't need. Parameters are listed in
   [the reference](docs/REFERENCE.md#use-the-guardrails-against-your-own-vpcs).
2. Run `npm run deploy-my-guardrails` with credentials for that account and Region.
3. In the console, open each `MyNetworkGuardrails/<name>` scope and choose **Analyze** (charged per network
   interface analyzed). **No findings** means the rule holds; each **finding** is a real path, showing the exact
   rule, route, or route table to fix.
4. When done, delete those analyses in the console, then run `npm run destroy-my-guardrails`.

To cover several accounts, deploy the guardrails into each one (for example with CloudFormation StackSets), bound
to that account's own IDs.

## Gate pull requests (optional)

In your fork, run `npm run setup-ci` with sandbox credentials. It creates an IAM role only your repository's GitHub
Actions can assume (OIDC, no stored keys), and every pull request then re-runs the proof for the guardrails it
changes. See [Configure CI](docs/REFERENCE.md#configure-ci).

## Good to know

- **Cost:** a full run of all eight, deployed under an hour, costs about US$2.20 in us-east-1. See
  [Cost and duration](docs/REFERENCE.md#cost-and-duration).
- **Scope:** Network Access Analyzer works in one account and Region, and doesn't evaluate firewall rules. See
  [What the analysis cannot see](docs/REFERENCE.md#what-the-analysis-cannot-see).
- **Article:** [AWS Network Access Analyzer: Prove Your Network Is Secure Before Your Auditor Does](https://builder.aws.com/content/3FFGbW48cwPjMw8F63gu4hJpbiB/aws-network-access-analyzer-prove-your-network-is-secure-before-your-auditor-does) explains how Network Access Analyzer works and walks through a manual lab.
- [docs/REFERENCE.md](docs/REFERENCE.md) covers every command and option, the CI role, the orphan sweeper, and how
  to add your own guardrail.

## Security

This sample is not intended for production use. The fixtures open some network paths on purpose, and the CDK apps
run the [cdk-nag](https://github.com/cdklabs/cdk-nag) AWS Solutions checks; each rule the fixtures break on purpose
is acknowledged with its reason in the code. [SECURITY.md](SECURITY.md) lists each open path, and
[THREAT-MODEL.md](THREAT-MODEL.md) describes the threats and mitigations.

If you discover a potential security issue in this project, notify AWS/Amazon Security through the
[AWS vulnerability reporting page](https://aws.amazon.com/security/vulnerability-reporting/). Please do **not**
open a public GitHub issue. See also [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications).

## License

This library is licensed under the MIT-0 License. See the [LICENSE](LICENSE) file.
