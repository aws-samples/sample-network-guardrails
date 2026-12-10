import { Aws, BootstraplessSynthesizer, CfnOutput, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { FIXTURE_STACK_PREFIX, FIXTURE_TAG_KEY, REPOSITORY_ID } from '../constants';
import { ENDPOINT_INSTANCE_TYPE } from '../fixtures/shared/network';
import { acknowledgeNagRule } from '../nag';

export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const STS_AUDIENCE = 'sts.amazonaws.com';
export const MIN_SESSION_SECONDS = 3600;
export const MAX_SESSION_SECONDS = 14400;
export const DEFAULT_SESSION_SECONDS = 10800;

export interface CiRoleStackProps extends StackProps {
  /** GitHub organization or user that owns the repository. */
  readonly githubOwner: string;
  /** GitHub repository name. */
  readonly githubRepo: string;
  /** Default branch used by scheduled runs (default `main`). */
  readonly defaultBranch?: string;
  /** Maximum session duration of the CI_Role, 3600 to 14400 seconds (default 10800). */
  readonly maxSessionDurationSeconds?: number;
  /** ARN of an existing GitHub OIDC provider. When omitted, the stack creates one. */
  readonly existingOidcProviderArn?: string;
  /** Role name (default `network-guardrail-tests-ci`). */
  readonly roleName?: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Value pattern every Fixture_Tag carries: `<repository-id>:<run-id>`. */
const FIXTURE_TAG_PATTERN = `${REPOSITORY_ID}:*`;

/**
 * One EC2 or Network Access Analyzer action that creates a resource.
 *
 * EC2 authorizes such a call against every resource it names: the resource it
 * creates, and the existing resources it acts in or on (a subnet is created in a
 * VPC, a NAT gateway uses a subnet and an Elastic IP). The two need different
 * conditions. `aws:RequestTag` describes the request, so it is the same for every
 * resource in the call, and it cannot show whether an existing VPC carries the
 * Fixture_Tag. Existing resources are therefore checked with `aws:ResourceTag`.
 * Resource types follow the Service Authorization Reference for Amazon EC2.
 */
export interface CreateActionSpec {
  readonly action: string;
  /** Resource type the call creates; the request must carry the Fixture_Tag. */
  readonly creates: string;
  /** Resource types the call acts in or on; each existing resource must carry the Fixture_Tag. */
  readonly within: readonly string[];
}

export const CREATE_SPECS: readonly CreateActionSpec[] = [
  { action: 'ec2:AllocateAddress', creates: 'elastic-ip', within: [] },
  { action: 'ec2:CreateInternetGateway', creates: 'internet-gateway', within: [] },
  { action: 'ec2:CreateNatGateway', creates: 'natgateway', within: ['subnet', 'elastic-ip', 'vpc'] },
  { action: 'ec2:CreateNetworkInsightsAccessScope', creates: 'network-insights-access-scope', within: [] },
  { action: 'ec2:CreateNetworkInterface', creates: 'network-interface', within: ['subnet', 'security-group'] },
  { action: 'ec2:CreateRouteTable', creates: 'route-table', within: ['vpc'] },
  { action: 'ec2:CreateSecurityGroup', creates: 'security-group', within: ['vpc'] },
  { action: 'ec2:CreateSubnet', creates: 'subnet', within: ['vpc'] },
  { action: 'ec2:CreateTransitGateway', creates: 'transit-gateway', within: [] },
  { action: 'ec2:CreateTransitGatewayRouteTable', creates: 'transit-gateway-route-table', within: ['transit-gateway'] },
  {
    action: 'ec2:CreateTransitGatewayVpcAttachment',
    creates: 'transit-gateway-attachment',
    within: ['transit-gateway', 'vpc', 'subnet'],
  },
  { action: 'ec2:CreateVpc', creates: 'vpc', within: [] },
  {
    action: 'ec2:StartNetworkInsightsAccessScopeAnalysis',
    creates: 'network-insights-access-scope-analysis',
    within: ['network-insights-access-scope'],
  },
];

export const CREATE_ACTIONS = CREATE_SPECS.map((s) => s.action);

const SPEC_BY_CREATED_TYPE = new Map(CREATE_SPECS.map((s) => [s.creates, s]));

/**
 * How many layers of existing resources an action sits on. A VPC is tier 0 (it acts
 * in nothing), a subnet is tier 1 (it is created in a VPC), and a NAT gateway is tier 2
 * (it uses a subnet). Resource types nothing in CREATE_SPECS creates count as tier -1.
 */
export function createTier(spec: CreateActionSpec, path: readonly string[] = []): number {
  if (path.includes(spec.creates)) {
    throw new Error(`CREATE_SPECS has a dependency cycle through '${spec.creates}'`);
  }
  const below = spec.within.map((type) => {
    const creator = SPEC_BY_CREATED_TYPE.get(type);
    return creator ? createTier(creator, [...path, spec.creates]) : -1;
  });
  return below.length === 0 ? 0 : 1 + Math.max(...below);
}

/**
 * Builds the statements for CREATE_SPECS.
 *
 * - Create statements, one per tier. An action is allowed on the type it creates when the
 *   request carries the Fixture_Tag. An action only acts in or on types from lower tiers, so
 *   a statement never lists a type that one of its own actions acts in or on. Putting
 *   `CreateSubnet` and `CreateVpc` in one statement would let `CreateSubnet` match `vpc/*`
 *   on the request tag alone, and so create a subnet in a VPC the sample did not create.
 * - One statement for existing resources: each type an action acts in or on must already
 *   carry the Fixture_Tag. `aws:ResourceTag` cannot match a resource that does not exist
 *   yet, so listing every action against every such type grants nothing extra.
 */
export function createActionStatements(
  ec2Arn: (resource: string) => string,
  tagCondition: (kind: 'RequestTag' | 'ResourceTag') => Record<string, unknown>,
): iam.PolicyStatement[] {
  const tiers = new Map<number, CreateActionSpec[]>();
  for (const spec of CREATE_SPECS) {
    const tier = createTier(spec);
    tiers.set(tier, [...(tiers.get(tier) ?? []), spec]);
  }
  const existing = CREATE_SPECS.filter((s) => s.within.length > 0);
  return [
    ...[...tiers.entries()]
      .sort(([a], [b]) => a - b)
      .map(
        ([tier, specs]) =>
          new iam.PolicyStatement({
            sid: `CreateTaggedFixtureResourcesTier${tier + 1}`,
            actions: specs.map((s) => s.action),
            resources: specs.map((s) => ec2Arn(`${s.creates}/*`)),
            conditions: tagCondition('RequestTag'),
          }),
      ),
    new iam.PolicyStatement({
      sid: 'UseTaggedFixtureResources',
      actions: existing.map((s) => s.action),
      resources: [...new Set(existing.flatMap((s) => s.within))].sort().map((type) => ec2Arn(`${type}/*`)),
      conditions: tagCondition('ResourceTag'),
    }),
  ];
}

/** Actions that modify or delete existing resources; every resource must carry the Fixture_Tag. */
export const TAGGED_RESOURCE_ACTIONS = [
  'ec2:AssociateAddress',
  'ec2:AssociateRouteTable',
  'ec2:AssociateTransitGatewayRouteTable',
  'ec2:AttachInternetGateway',
  'ec2:AuthorizeSecurityGroupEgress',
  'ec2:AuthorizeSecurityGroupIngress',
  'ec2:CreateRoute',
  'ec2:CreateTags',
  'ec2:CreateTransitGatewayRoute',
  'ec2:DeleteInternetGateway',
  'ec2:DeleteNatGateway',
  'ec2:DeleteNetworkInsightsAccessScope',
  'ec2:DeleteNetworkInsightsAccessScopeAnalysis',
  'ec2:DeleteNetworkInterface',
  'ec2:DeleteRoute',
  'ec2:DeleteRouteTable',
  'ec2:DeleteSecurityGroup',
  'ec2:DeleteSubnet',
  'ec2:DeleteTransitGateway',
  'ec2:DeleteTransitGatewayRoute',
  'ec2:DeleteTransitGatewayRouteTable',
  'ec2:DeleteTransitGatewayVpcAttachment',
  'ec2:DeleteVpc',
  'ec2:DetachInternetGateway',
  'ec2:DisableTransitGatewayRouteTablePropagation',
  'ec2:DisassociateAddress',
  'ec2:DisassociateRouteTable',
  'ec2:DisassociateTransitGatewayRouteTable',
  'ec2:EnableTransitGatewayRouteTablePropagation',
  'ec2:ModifyVpcAttribute',
  'ec2:ReleaseAddress',
  'ec2:ReplaceRoute',
  'ec2:ReplaceRouteTableAssociation',
  'ec2:RevokeSecurityGroupEgress',
  'ec2:RevokeSecurityGroupIngress',
  'ec2:TerminateInstances',
  'ec2:DeleteVolume',
];

/** Public SSM parameter path prefix for Amazon Linux AMI IDs (read by CloudFormation at deploy time). */
const AMI_PARAMETER_PATH = 'aws/service/ami-amazon-linux-latest/*';

/** Read-only actions (these do not support resource-level permissions). */
export const READ_ACTIONS = [
  'ec2:DescribeAccountAttributes',
  'ec2:DescribeAddresses',
  'ec2:DescribeAvailabilityZones',
  'ec2:DescribeCustomerGateways',
  'ec2:DescribeImages',
  'ec2:DescribeInstanceAttribute',
  'ec2:DescribeInstanceCreditSpecifications',
  'ec2:DescribeInstanceStatus',
  'ec2:DescribeInstanceTypes',
  'ec2:DescribeInstances',
  'ec2:DescribeInternetGateways',
  'ec2:DescribeVolumes',
  'ec2:DescribeManagedPrefixLists',
  'ec2:DescribeNatGateways',
  'ec2:DescribeNetworkAcls',
  'ec2:DescribeNetworkInsightsAccessScopeAnalyses',
  'ec2:DescribeNetworkInsightsAccessScopes',
  'ec2:DescribeNetworkInterfaceAttribute',
  'ec2:DescribeNetworkInterfaces',
  'ec2:DescribePrefixLists',
  'ec2:DescribeRegions',
  'ec2:DescribeRouteTables',
  'ec2:DescribeSecurityGroupRules',
  'ec2:DescribeSecurityGroups',
  'ec2:DescribeSubnets',
  'ec2:DescribeTags',
  'ec2:DescribeTransitGatewayAttachments',
  'ec2:DescribeTransitGatewayConnects',
  'ec2:DescribeTransitGatewayPeeringAttachments',
  'ec2:DescribeTransitGatewayPolicyTables',
  'ec2:DescribeTransitGatewayRouteTables',
  'ec2:DescribeTransitGatewayVpcAttachments',
  'ec2:DescribeTransitGateways',
  'ec2:DescribeVpcAttribute',
  'ec2:DescribeVpcEndpointServiceConfigurations',
  'ec2:DescribeVpcEndpoints',
  'ec2:DescribeVpcPeeringConnections',
  'ec2:DescribeVpcs',
  'ec2:DescribeVpnConnections',
  'ec2:DescribeVpnGateways',
  'ec2:GetManagedPrefixListEntries',
  'ec2:GetNetworkInsightsAccessScopeAnalysisFindings',
  'ec2:GetNetworkInsightsAccessScopeContent',
  'ec2:GetTransitGatewayPolicyTableAssociations',
  'ec2:GetTransitGatewayPolicyTableEntries',
  'ec2:GetTransitGatewayRouteTableAssociations',
  'ec2:GetTransitGatewayRouteTablePropagations',
  'ec2:SearchTransitGatewayRoutes',
  // Read access Network Access Analyzer needs to model paths (from the
  // AmazonVPCNetworkAccessAnalyzerFullAccessPolicy managed policy).
  'elasticloadbalancing:DescribeListeners',
  'elasticloadbalancing:DescribeLoadBalancerAttributes',
  'elasticloadbalancing:DescribeLoadBalancers',
  'elasticloadbalancing:DescribeRules',
  'elasticloadbalancing:DescribeTags',
  'elasticloadbalancing:DescribeTargetGroupAttributes',
  'elasticloadbalancing:DescribeTargetGroups',
  'elasticloadbalancing:DescribeTargetHealth',
  'elasticloadbalancing:DescribeListenerAttributes',
  'network-firewall:DescribeFirewall',
  'network-firewall:DescribeFirewallMetadata',
  'network-firewall:DescribeFirewallPolicy',
  'network-firewall:DescribeResourcePolicy',
  'network-firewall:DescribeRuleGroup',
  'network-firewall:ListFirewallPolicies',
  'network-firewall:ListFirewalls',
  'network-firewall:ListRuleGroups',
  'resource-groups:ListGroupResources',
  // CloudFormation reads these while managing the restricted-tier Resource Group.
  'resource-groups:GetGroup',
  'resource-groups:GetGroupConfiguration',
  'resource-groups:GetGroupQuery',
  'resource-groups:GetTags',
  'tag:GetResources',
  'tiros:CreateQuery',
  'tiros:GetQueryAnswer',
  // CloudFormation listing for the Orphan_Sweeper (DescribeStacks without a stack name).
  'cloudformation:DescribeStacks',
  // Pre-deployment VPC and Elastic IP quota check.
  'servicequotas:GetServiceQuota',
];

/**
 * Acknowledges each cdk-nag IAM5 (wildcard) finding on the CI policy by its exact
 * finding ID, so a new wildcard added later still fails synthesis.
 */
function acknowledgeCiPolicyWildcards(policy: iam.Policy): void {
  const ec2 = 'arn:<AWS::Partition>:ec2:<AWS::Region>:<AWS::AccountId>';
  const findings: Record<string, string> = {
    [`arn:<AWS::Partition>:cloudformation:<AWS::Region>:<AWS::AccountId>:stack/${FIXTURE_STACK_PREFIX}*/*`]:
      'Fixture stack names are generated per run. The prefix limits access to fixture stacks, and create and delete also require the Fixture_Tag.',
    '*': 'Actions on * either do not support resource-level permissions (Describe, Get, tiros) or are limited by an aws:RequestTag or aws:ResourceTag Fixture_Tag condition or an ec2:CreateAction condition.',
    [`${ec2}:instance/*`]:
      'Instance IDs are not known before launch. RunInstances requires the Fixture_Tag and the t3.nano instance type.',
    [`${ec2}:volume/*`]: 'Volume IDs are not known before launch. RunInstances requires the Fixture_Tag on new volumes.',
    'arn:<AWS::Partition>:ec2:<AWS::Region>::image/*':
      'AMI IDs change with each Amazon Linux release. The ec2:Owner condition allows only Amazon-owned images.',
    [`arn:<AWS::Partition>:ssm:<AWS::Region>::parameter/${AMI_PARAMETER_PATH}`]:
      'Read-only access to the public Amazon Linux AMI parameters that CloudFormation resolves at deploy time.',
    'arn:<AWS::Partition>:resource-groups:<AWS::Region>:<AWS::AccountId>:group/*':
      'Fixture Resource Group names are generated per run. Every action requires the Fixture_Tag on the group.',
  };
  // One finding per EC2 resource type the create actions name. Fixture resource IDs are generated per
  // run, so they cannot be listed. The condition on each statement is what limits them.
  const created = new Set(CREATE_SPECS.map((s) => s.creates));
  const used = new Set(CREATE_SPECS.flatMap((s) => s.within));
  const launchTypes = new Set(['network-interface', 'subnet', 'security-group']);
  for (const type of new Set([...created, ...used])) {
    const parts = [`Fixture ${type} IDs are generated per run and cannot be listed in advance.`];
    if (created.has(type)) parts.push('Create actions require the Fixture_Tag on the request.');
    if (used.has(type)) parts.push(`Actions that act in or on an existing ${type} require the Fixture_Tag on that resource.`);
    if (launchTypes.has(type)) parts.push('RunInstances requires the Fixture_Tag on this resource too.');
    findings[`${ec2}:${type}/*`] = parts.join(' ');
  }
  for (const [resource, reason] of Object.entries(findings)) {
    acknowledgeNagRule(policy, `AwsSolutions-IAM5[Resource::${resource}]`, reason);
  }
}

/**
 * IAM definition of the CI_Role: a GitHub Actions OIDC trust policy limited to
 * this repository's pull_request events and default-branch ref, and a
 * permissions policy with no wildcard actions whose mutating actions are
 * restricted to Fixture_Tag resources and fixture stacks.
 */
export class CiRoleStack extends Stack {
  public readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: CiRoleStackProps) {
    super(scope, id, { synthesizer: new BootstraplessSynthesizer(), ...props });

    for (const [name, value] of [
      ['githubOwner', props.githubOwner],
      ['githubRepo', props.githubRepo],
      ['defaultBranch', props.defaultBranch ?? 'main'],
    ] as const) {
      if (!value || !NAME_PATTERN.test(value) || value.includes('*')) {
        throw new Error(`CiRoleStack: '${name}' must be a literal GitHub name without wildcards (got '${value}')`);
      }
    }
    const session = props.maxSessionDurationSeconds ?? DEFAULT_SESSION_SECONDS;
    if (!Number.isInteger(session) || session < MIN_SESSION_SECONDS || session > MAX_SESSION_SECONDS) {
      throw new Error(
        `CiRoleStack: 'maxSessionDurationSeconds' must be an integer from ${MIN_SESSION_SECONDS} to ${MAX_SESSION_SECONDS} (got ${session})`,
      );
    }

    const providerArn =
      props.existingOidcProviderArn ??
      new iam.CfnOIDCProvider(this, 'GitHubOidcProvider', {
        url: `https://${GITHUB_OIDC_HOST}`,
        clientIdList: [STS_AUDIENCE],
      }).attrArn;

    const repo = `repo:${props.githubOwner}/${props.githubRepo}`;
    const branch = props.defaultBranch ?? 'main';

    this.role = new iam.Role(this, 'CiRole', {
      roleName: props.roleName ?? 'network-guardrail-tests-ci',
      description: 'Assumed by the network-guardrail-tests GitHub Actions workflow to deploy and analyze fixtures',
      maxSessionDuration: Duration.seconds(session),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: STS_AUDIENCE,
          // Exact subjects only: pull requests in this repository, and pushes or
          // schedules on the default branch. No wildcards.
          [`${GITHUB_OIDC_HOST}:sub`]: [`${repo}:pull_request`, `${repo}:ref:refs/heads/${branch}`],
        },
      }),
    });

    const fixtureStacks = `arn:${Aws.PARTITION}:cloudformation:${Aws.REGION}:${Aws.ACCOUNT_ID}:stack/${FIXTURE_STACK_PREFIX}*/*`;
    const ec2Arn = (resource: string) => `arn:${Aws.PARTITION}:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;
    const tagCondition = (kind: 'RequestTag' | 'ResourceTag') => ({
      StringLike: { [`aws:${kind}/${FIXTURE_TAG_KEY}`]: FIXTURE_TAG_PATTERN },
    });

    const policy = new iam.Policy(this, 'CiPolicy', {
      statements: [
        new iam.PolicyStatement({
          sid: 'CreateFixtureStacks',
          actions: ['cloudformation:CreateStack', 'cloudformation:TagResource'],
          resources: [fixtureStacks],
          conditions: tagCondition('RequestTag'),
        }),
        new iam.PolicyStatement({
          sid: 'ManageTaggedFixtureStacks',
          actions: ['cloudformation:DeleteStack'],
          resources: [fixtureStacks],
          conditions: tagCondition('ResourceTag'),
        }),
        new iam.PolicyStatement({
          sid: 'ReadFixtureStacks',
          actions: [
            'cloudformation:DescribeStackEvents',
            'cloudformation:DescribeStackResources',
            'cloudformation:GetTemplate',
            'cloudformation:ListStackResources',
          ],
          resources: [fixtureStacks],
        }),
        ...createActionStatements((resource) => ec2Arn(resource), tagCondition),
        new iam.PolicyStatement({
          sid: 'TagOnCreate',
          actions: ['ec2:CreateTags'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'ec2:CreateAction': [...CREATE_ACTIONS, 'ec2:RunInstances'].map((a) => a.replace('ec2:', '')) },
          },
        }),
        // Endpoint instances. RunInstances is authorized per resource type, so each
        // gets its own condition: new instances must carry the Fixture_Tag and be
        // the fixtures' nano type (so code in a pull request cannot launch larger,
        // costlier instances), new volumes must carry the Fixture_Tag, the attached
        // ENI must already carry it, and the image must be an Amazon-owned AMI.
        new iam.PolicyStatement({
          sid: 'LaunchTaggedEndpointInstances',
          actions: ['ec2:RunInstances'],
          resources: [ec2Arn('instance/*')],
          conditions: {
            ...tagCondition('RequestTag'),
            StringEquals: { 'ec2:InstanceType': [ENDPOINT_INSTANCE_TYPE] },
          },
        }),
        new iam.PolicyStatement({
          sid: 'CreateTaggedEndpointVolumes',
          actions: ['ec2:RunInstances'],
          resources: [ec2Arn('volume/*')],
          conditions: tagCondition('RequestTag'),
        }),
        new iam.PolicyStatement({
          sid: 'LaunchIntoTaggedNetwork',
          actions: ['ec2:RunInstances'],
          resources: [ec2Arn('network-interface/*'), ec2Arn('subnet/*'), ec2Arn('security-group/*')],
          conditions: tagCondition('ResourceTag'),
        }),
        new iam.PolicyStatement({
          sid: 'LaunchFromAmazonImages',
          actions: ['ec2:RunInstances'],
          resources: [`arn:${Aws.PARTITION}:ec2:${Aws.REGION}::image/*`],
          conditions: { StringEquals: { 'ec2:Owner': 'amazon' } },
        }),
        new iam.PolicyStatement({
          sid: 'ResolveAmazonLinuxAmi',
          actions: ['ssm:GetParameters'],
          resources: [`arn:${Aws.PARTITION}:ssm:${Aws.REGION}::parameter/${AMI_PARAMETER_PATH}`],
        }),
        new iam.PolicyStatement({
          sid: 'ModifyTaggedFixtureResources',
          actions: TAGGED_RESOURCE_ACTIONS,
          resources: ['*'],
          conditions: tagCondition('ResourceTag'),
        }),
        // Network Load Balancer for the ingress-inspection fixture: created only with
        // the Fixture_Tag, changed or deleted only when it carries the tag.
        new iam.PolicyStatement({
          sid: 'CreateTaggedLoadBalancing',
          actions: [
            'elasticloadbalancing:CreateListener',
            'elasticloadbalancing:CreateLoadBalancer',
            'elasticloadbalancing:CreateTargetGroup',
          ],
          resources: ['*'],
          conditions: tagCondition('RequestTag'),
        }),
        new iam.PolicyStatement({
          sid: 'TagLoadBalancingOnCreate',
          actions: ['elasticloadbalancing:AddTags'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'elasticloadbalancing:CreateAction': ['CreateListener', 'CreateLoadBalancer', 'CreateTargetGroup'] },
          },
        }),
        new iam.PolicyStatement({
          sid: 'ModifyTaggedLoadBalancing',
          actions: [
            'elasticloadbalancing:AddTags',
            'elasticloadbalancing:DeleteListener',
            'elasticloadbalancing:DeleteLoadBalancer',
            'elasticloadbalancing:DeleteTargetGroup',
            'elasticloadbalancing:DeregisterTargets',
            'elasticloadbalancing:ModifyListener',
            'elasticloadbalancing:ModifyLoadBalancerAttributes',
            'elasticloadbalancing:ModifyTargetGroup',
            'elasticloadbalancing:ModifyTargetGroupAttributes',
            'elasticloadbalancing:RegisterTargets',
            'elasticloadbalancing:RemoveTags',
            'elasticloadbalancing:SetSubnets',
          ],
          resources: ['*'],
          conditions: tagCondition('ResourceTag'),
        }),
        // The first load balancer in an account creates the Elastic Load Balancing
        // service-linked role. Only that role, for that service.
        new iam.PolicyStatement({
          sid: 'CreateLoadBalancingServiceLinkedRole',
          actions: ['iam:CreateServiceLinkedRole'],
          resources: [
            `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing`,
          ],
          conditions: { StringEquals: { 'iam:AWSServiceName': 'elasticloadbalancing.amazonaws.com' } },
        }),
        // Tag-based Resource Group for the restricted-tier fixture.
        new iam.PolicyStatement({
          sid: 'CreateTaggedResourceGroups',
          actions: ['resource-groups:CreateGroup'],
          resources: ['*'],
          conditions: tagCondition('RequestTag'),
        }),
        new iam.PolicyStatement({
          sid: 'ModifyTaggedResourceGroups',
          actions: [
            'resource-groups:DeleteGroup',
            'resource-groups:PutGroupConfiguration',
            'resource-groups:Tag',
            'resource-groups:Untag',
            'resource-groups:UpdateGroup',
            'resource-groups:UpdateGroupQuery',
          ],
          resources: [`arn:${Aws.PARTITION}:resource-groups:${Aws.REGION}:${Aws.ACCOUNT_ID}:group/*`],
          conditions: tagCondition('ResourceTag'),
        }),
      ],
    });
    policy.attachToRole(this.role);
    // The read-only actions are a managed policy because IAM caps the inline policies on a role at
    // 10,240 characters in total, and the create and modify statements use most of it.
    const readPolicy = new iam.ManagedPolicy(this, 'ReadPolicy', {
      description: 'Read-only network and Network Access Analyzer actions for the network-guardrail-tests CI role',
      roles: [this.role],
      statements: [
        new iam.PolicyStatement({
          sid: 'ReadNetwork',
          actions: READ_ACTIONS,
          resources: ['*'],
        }),
      ],
    });
    acknowledgeNagRule(
      readPolicy,
      'AwsSolutions-IAM5[Resource::*]',
      'Describe, Get, List, and Search actions that do not support resource-level permissions. Network Access Analyzer needs them to model paths.',
    );
    acknowledgeCiPolicyWildcards(policy);

    new CfnOutput(this, 'CiRoleArn', {
      value: this.role.roleArn,
      description: 'Set this ARN as GUARDRAIL_CI_ROLE_ARN in the workflow',
    });
  }
}
