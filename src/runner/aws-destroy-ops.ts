import {
  CloudFormationClient,
  DescribeStacksCommand,
  ListStackResourcesCommand,
} from '@aws-sdk/client-cloudformation';
import {
  DescribeAddressesCommand,
  DescribeInstancesCommand,
  DescribeNatGatewaysCommand,
  DescribeNetworkInsightsAccessScopeAnalysesCommand,
  DescribeNetworkInsightsAccessScopesCommand,
  DescribeTransitGatewayAttachmentsCommand,
  DescribeTransitGatewaysCommand,
  DescribeVpcsCommand,
  EC2Client,
  Filter,
  Tag,
} from '@aws-sdk/client-ec2';
import {
  DescribeLoadBalancersCommand,
  DescribeTagsCommand as ElbDescribeTagsCommand,
  ElasticLoadBalancingV2Client,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { FIXTURE_TAG_KEY, REPOSITORY_ID } from '../constants';
import { AwsCloudOps } from './aws-cloud-ops';
import { DeployedStack, DestroyOps } from './destroy';

const OUR_TAG: Filter = { Name: `tag:${FIXTURE_TAG_KEY}`, Values: [`${REPOSITORY_ID}:*`] };

function ours(tags: Tag[] | undefined): boolean {
  return (tags ?? []).some((t) => t.Key === FIXTURE_TAG_KEY && (t.Value ?? '').startsWith(`${REPOSITORY_ID}:`));
}

/** DestroyOps backed by the AWS SDK for JavaScript v3. */
export class AwsDestroyOps implements DestroyOps {
  private readonly cfn: CloudFormationClient;
  private readonly ec2: EC2Client;
  private readonly cloud: AwsCloudOps;
  private readonly elb: ElasticLoadBalancingV2Client;

  constructor(region: string) {
    this.cfn = new CloudFormationClient({ region });
    this.ec2 = new EC2Client({ region });
    this.elb = new ElasticLoadBalancingV2Client({ region });
    this.cloud = new AwsCloudOps(region);
  }

  async describeStack(stackName: string): Promise<DeployedStack | undefined> {
    try {
      const result = await this.cfn.send(new DescribeStacksCommand({ StackName: stackName }));
      const s = result.Stacks?.[0];
      if (!s || s.StackStatus === 'DELETE_COMPLETE') {
        return undefined;
      }
      return {
        stackName,
        status: s.StackStatus ?? 'UNKNOWN',
        fixtureTag: s.Tags?.find((t) => t.Key === FIXTURE_TAG_KEY)?.Value,
      };
    } catch (e) {
      if (/does not exist/.test((e as Error).message)) {
        return undefined;
      }
      throw e;
    }
  }

  async listStackScopes(stackName: string): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.cfn.send(new ListStackResourcesCommand({ StackName: stackName, NextToken: token }));
      for (const r of page.StackResourceSummaries ?? []) {
        if (r.ResourceType === 'AWS::EC2::NetworkInsightsAccessScope' && r.PhysicalResourceId && r.ResourceStatus !== 'DELETE_COMPLETE') {
          ids.push(r.PhysicalResourceId);
        }
      }
      token = page.NextToken;
    } while (token);
    return ids;
  }

  async listScopeAnalyses(scopeId: string): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.ec2.send(
        new DescribeNetworkInsightsAccessScopeAnalysesCommand({ NetworkInsightsAccessScopeId: scopeId, NextToken: token }),
      );
      for (const a of page.NetworkInsightsAccessScopeAnalyses ?? []) {
        if (a.NetworkInsightsAccessScopeAnalysisId) {
          ids.push(a.NetworkInsightsAccessScopeAnalysisId);
        }
      }
      token = page.NextToken;
    } while (token);
    return ids;
  }

  deleteAnalysis(analysisId: string): Promise<void> {
    return this.cloud.deleteAnalysis(analysisId);
  }

  deleteStack(stackName: string, timeoutSeconds: number): Promise<void> {
    return this.cloud.deleteStack(stackName, timeoutSeconds);
  }

  async listLeftovers(): Promise<string[]> {
    const found: string[] = [];

    const scopes = await this.ec2.send(new DescribeNetworkInsightsAccessScopesCommand({}));
    for (const s of scopes.NetworkInsightsAccessScopes ?? []) {
      if (ours(s.Tags)) found.push(`Network Access Scope ${s.NetworkInsightsAccessScopeId}`);
    }
    const analyses = await this.ec2.send(new DescribeNetworkInsightsAccessScopeAnalysesCommand({}));
    for (const a of analyses.NetworkInsightsAccessScopeAnalyses ?? []) {
      if (ours(a.Tags)) found.push(`Network Access Scope analysis ${a.NetworkInsightsAccessScopeAnalysisId}`);
    }

    const nats = await this.ec2.send(
      new DescribeNatGatewaysCommand({ Filter: [OUR_TAG, { Name: 'state', Values: ['pending', 'available', 'deleting'] }] }),
    );
    for (const n of nats.NatGateways ?? []) found.push(`NAT gateway ${n.NatGatewayId} (${n.State})`);

    const tgws = await this.ec2.send(
      new DescribeTransitGatewaysCommand({
        Filters: [OUR_TAG, { Name: 'state', Values: ['pending', 'available', 'modifying', 'deleting'] }],
      }),
    );
    for (const t of tgws.TransitGateways ?? []) found.push(`Transit Gateway ${t.TransitGatewayId} (${t.State})`);

    const attachments = await this.ec2.send(
      new DescribeTransitGatewayAttachmentsCommand({
        Filters: [OUR_TAG, { Name: 'state', Values: ['initiating', 'pending', 'available', 'modifying', 'deleting'] }],
      }),
    );
    for (const a of attachments.TransitGatewayAttachments ?? []) {
      found.push(`Transit Gateway attachment ${a.TransitGatewayAttachmentId} (${a.State})`);
    }

    const instances = await this.ec2.send(
      new DescribeInstancesCommand({
        Filters: [OUR_TAG, { Name: 'instance-state-name', Values: ['pending', 'running', 'shutting-down', 'stopping', 'stopped'] }],
      }),
    );
    for (const r of instances.Reservations ?? []) {
      for (const i of r.Instances ?? []) found.push(`EC2 instance ${i.InstanceId} (${i.State?.Name})`);
    }

    const addresses = await this.ec2.send(new DescribeAddressesCommand({ Filters: [OUR_TAG] }));
    for (const a of addresses.Addresses ?? []) found.push(`Elastic IP ${a.PublicIp} (${a.AllocationId})`);

    const vpcs = await this.ec2.send(new DescribeVpcsCommand({ Filters: [OUR_TAG] }));
    for (const v of vpcs.Vpcs ?? []) found.push(`VPC ${v.VpcId}`);

    // Load balancers are billed per hour and aren't EC2 resources, so check them separately.
    const arns: string[] = [];
    let marker: string | undefined;
    do {
      const page = await this.elb.send(new DescribeLoadBalancersCommand({ Marker: marker }));
      for (const lb of page.LoadBalancers ?? []) if (lb.LoadBalancerArn) arns.push(lb.LoadBalancerArn);
      marker = page.NextMarker;
    } while (marker);
    for (let i = 0; i < arns.length; i += 20) {
      const tags = await this.elb.send(new ElbDescribeTagsCommand({ ResourceArns: arns.slice(i, i + 20) }));
      for (const d of tags.TagDescriptions ?? []) {
        if (ours(d.Tags)) found.push(`Load balancer ${d.ResourceArn}`);
      }
    }

    return found;
  }
}
