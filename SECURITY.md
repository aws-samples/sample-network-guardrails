# Security

This sample deploys **intentionally misconfigured networks** so it can prove that each Network Access Analyzer
guardrail catches them. Deploy the fixtures only in a dedicated, disposable sandbox AWS account with no production
workloads or data. `npm run deploy` leaves the fixtures in place so you can explore them, and `npm run destroy`
deletes them; the CI commands (`full`, `scopes`) delete them at the end of each run, and the orphan sweeper removes
anything a crashed run left behind. [THREAT-MODEL.md](THREAT-MODEL.md) describes the threats, mitigations, and the
risks that remain your responsibility.

## Planted violations (what each guardrail should find)

Each broken fixture contains exactly one planted mistake. The paired compliant fixture does not contain it.

| Scope | Planted violation (logical ID) | Where | What it opens |
|---|---|---|---|
| `internet-ingress` | `AppHttpsFromInternet` on `AppSecurityGroup` | `src/fixtures/internet-ingress.ts` | TCP 443 from 0.0.0.0/0 on the app security group, exposing the app ENI's public IP |
| `prod-dev-segmentation` | `ProdAttachmentAssociation` to `DevTgwRouteTable` | `src/fixtures/prod-dev-segmentation.ts` | Prod VPC can route to the dev VPC through the Transit Gateway |
| `tgw-spoke-isolation` | `SpokeATgwRouteTableSpokeBPropagation` in `SpokeATgwRouteTable` | `src/fixtures/tgw-spoke-isolation.ts` | Spoke A can route to spoke B |
| `egress-bypass` | `WorkloadDefaultRoute` in `WorkloadRouteTable` | `src/fixtures/egress-bypass.ts` | Workload subnet egresses directly to the internet gateway, skipping the NAT gateway |
| `database-access` | `DbIngressFromBatch` on `DbSecurityGroup` | `src/fixtures/database-access.ts` | Batch tier can reach the database ENI on TCP 5432 |
| `internet-management-ports` | `RdpFromInternet` on `WebSecurityGroup` | `src/fixtures/internet-management-ports.ts` | TCP 3389 (RDP) from 0.0.0.0/0 on the web server. RDP rather than SSH, because nothing listens on 3389 on the Amazon Linux instance. |
| `ingress-inspection` | `AppEip` and `AppEipAssociation` on `AppEni` | `src/fixtures/ingress-inspection.ts` | A public IP on the app server, giving the internet a path that skips the load balancer |
| `restricted-tier` | `RestrictedFromBatch` on `RestrictedSecurityGroup` | `src/fixtures/restricted-tier.ts` | Batch tier can reach the restricted ENI |

### Standing conditions (present in both compliant and broken fixtures)

| Condition | Where | Why it is here |
|---|---|---|
| Security group ingress open to `0.0.0.0/0` on **TCP 443** on the load balancer tier (`LbHttpsFromInternet`) | `src/fixtures/internet-ingress.ts` | The `internet-ingress` scope needs a real internet path to the load balancer tier: the allowed path its exclusion must cover. In the compliant fixture the app security group accepts 443 only from the load balancer security group. Nothing on the attached instances listens on 443, and no other port is open. Sandbox-only; exists until `npm run destroy` (or the end of a CI run). |
| App ENI with a public IP (`AppEip`) | `src/fixtures/internet-ingress.ts` | Present in both variants so that the app security group is the only control, and the planted rule is the single difference. |
| Security group ingress open to `0.0.0.0/0` on **TCP 443** on a web server (`WebHttpsFromInternet`) | `src/fixtures/internet-management-ports.ts` | An internet path that is not a management port, so the guardrail is shown not to flag ordinary internet traffic. Nothing listens on 443. |
| Internet-facing Network Load Balancer with a TCP 443 listener, forwarding to the app server; app security group open to `0.0.0.0/0` on **TCP 443** (`AppHttpsFromClients`) | `src/fixtures/ingress-inspection.ts` | The inspected path the guardrail must allow. The load balancer preserves client IP addresses, so its target must accept them. In the compliant fixture the app server has no public IP and no internet route, so the load balancer is the only way in. Nothing listens on 443, so the target is never healthy and no traffic is served. |
| Elastic IPs on ENIs (`LbEip`, `AppEip`, `WorkloadEip`, `WebEip`) | `src/fixtures/internet-ingress.ts`, `src/fixtures/egress-bypass.ts`, `src/fixtures/internet-management-ports.ts` | Without a public address, Network Access Analyzer reports no internet path, and the ingress and egress scopes could not be exercised. `WorkloadEip`'s security group has no inbound rules. |
| `t3.nano` instances behind those ENIs and as the load balancer target (`LbInstance`, `AppInstance`, `WorkloadInstance`, `WebInstance`), at most 10 per full run | `src/fixtures/shared/network.ts` (`endpointInstance`) | Network Access Analyzer only reports internet paths that use an ENI's own public IP when the ENI is attached to an instance; we confirmed in testing that a standalone ENI produces no such finding. Each instance runs the stock Amazon Linux 2023 AMI with **no key pair, no instance profile, no user data, IMDSv2 required, and an encrypted root volume**. The only inbound ports opened are TCP 443, where nothing listens, and TCP 3389 in the `internet-management-ports` broken fixture, where nothing listens either; sshd's port 22 is never reachable. The fast tier fails if any fixture instance is larger than nano or has a key pair, instance profile, user data, or optional IMDSv1. |
| Routes to an internet gateway (`LbDefaultRoute`, `PublicDefaultRoute`) | same files | The allowed internet path (load balancer tier) and the allowed NAT egress path. The fast tier fails if any other fixture route targets an internet gateway or any other rule opens 0.0.0.0/0 or ::/0. |
| All-traffic security group rules between fixture VPC CIDRs (`DevAllowFromProd`, `*AllowFrom*`) | `src/fixtures/prod-dev-segmentation.ts`, `src/fixtures/tgw-spoke-isolation.ts` | Makes Transit Gateway routing the only control, so the planted route is what the finding must traverse. Sources are private fixture CIDRs only. |
| CI role statements on `Resource: "*"` | `src/ci/ci-role-stack.ts` | Read-only `Describe*`/`Get*`/`List*` actions that do not support resource-level permissions, and modify or delete actions that need the `GuardrailFixture` tag on the resource. EC2 create actions are not on `*`. Each is allowed only on the resource type it creates, and only when the request carries the tag. Every existing VPC, subnet, security group, Elastic IP, Transit Gateway, or scope that a create call acts in or on must already carry the tag, so a tagged request cannot reach resources the sample did not create. `ec2:RunInstances` is split by resource type: new instances must carry the tag and be `t3.nano`, new volumes must carry the tag, the subnet, security group, and ENI must already carry it, and the image must be Amazon-owned. Load balancers, target groups, listeners, and Resource Groups follow the same tag rules, and `iam:CreateServiceLinkedRole` is limited to the Elastic Load Balancing service-linked role. No wildcard actions. |

## What is NOT planted

- No application, container, or process listening on an exposed port. Endpoints are standalone ENIs, except the
  internet-facing ones and the load balancer target, which are attached to the locked-down nano instances above.
- No databases or data. The database tier is a standalone ENI; the fixtures create zero RDS resources.
- No credentials. CI uses GitHub OIDC with a role that trusts only this repository's pull requests and default
  branch; no AWS access keys are stored in the repository or in GitHub secrets.
- No public S3 buckets, snapshots, or AMIs.

## Security scanners

Because the fixtures create exposed network conditions on purpose, security scanners will report them. The
planted violations and standing conditions above are intentional; check these tables before reporting a scanner
result as an issue.

## Reporting a genuine issue

If you find a security issue in this sample that is **not** one of the intentional conditions documented above,
notify AWS/Amazon Security via the
[vulnerability reporting page](https://aws.amazon.com/security/vulnerability-reporting/).
Please do **not** create a public GitHub issue.
