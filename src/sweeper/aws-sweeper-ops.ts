import {
  CloudFormationClient,
  DeleteStackCommand,
  DescribeStacksCommand,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import {
  DeleteInternetGatewayCommand,
  DeleteNatGatewayCommand,
  DeleteNetworkInsightsAccessScopeAnalysisCommand,
  DeleteNetworkInsightsAccessScopeCommand,
  DeleteNetworkInterfaceCommand,
  DeleteRouteTableCommand,
  DeleteSecurityGroupCommand,
  DeleteSubnetCommand,
  DeleteTransitGatewayCommand,
  DeleteTransitGatewayRouteTableCommand,
  DeleteTransitGatewayVpcAttachmentCommand,
  DeleteVpcCommand,
  DescribeAddressesCommand,
  DescribeInternetGatewaysCommand,
  DescribeNetworkInsightsAccessScopeAnalysesCommand,
  DescribeNetworkInsightsAccessScopesCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeTagsCommand,
  DescribeTransitGatewayAttachmentsCommand,
  DetachInternetGatewayCommand,
  DisassociateAddressCommand,
  EC2Client,
  ReleaseAddressCommand,
  RevokeSecurityGroupIngressCommand,
  Tag,
  TerminateInstancesCommand,
  DeleteVolumeCommand,
  waitUntilInstanceTerminated,
  waitUntilNatGatewayDeleted,
} from '@aws-sdk/client-ec2';
import { FIXTURE_TAG_KEY, REPOSITORY_ID } from '../constants';
import { SweeperOps, TaggedResource, TaggedStack } from './sweeper';

const STACK_NAME_TAG = 'aws:cloudformation:stack-name';
const ATTACHMENT_DELETE_TIMEOUT_MS = 15 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function tagValue(tags: Tag[] | undefined, key: string): string | undefined {
  return tags?.find((t) => t.Key === key)?.Value;
}

/** SweeperOps backed by the AWS SDK for JavaScript v3. */
export class AwsSweeperOps implements SweeperOps {
  private readonly cfn: CloudFormationClient;
  private readonly ec2: EC2Client;

  constructor(region?: string) {
    this.cfn = new CloudFormationClient({ region });
    this.ec2 = new EC2Client({ region });
  }

  async listTaggedStacks(): Promise<TaggedStack[]> {
    const stacks: TaggedStack[] = [];
    let token: string | undefined;
    do {
      const page = await this.cfn.send(new DescribeStacksCommand({ NextToken: token }));
      for (const s of page.Stacks ?? []) {
        const value = s.Tags?.find((t) => t.Key === FIXTURE_TAG_KEY)?.Value;
        if (value && s.StackName && s.CreationTime && s.StackStatus !== 'DELETE_COMPLETE') {
          stacks.push({ stackName: s.StackName, creationTime: s.CreationTime, tagValue: value });
        }
      }
      token = page.NextToken;
    } while (token);
    return stacks;
  }

  async listTaggedResources(): Promise<TaggedResource[]> {
    const found = new Map<string, { resourceType: string; tagValue: string; ownerStack?: string }>();

    let token: string | undefined;
    do {
      const page = await this.ec2.send(
        new DescribeTagsCommand({
          Filters: [
            { Name: 'key', Values: [FIXTURE_TAG_KEY] },
            { Name: 'value', Values: [`${REPOSITORY_ID}:*`] },
          ],
          MaxResults: 1000,
          NextToken: token,
        }),
      );
      for (const t of page.Tags ?? []) {
        if (t.ResourceId && t.ResourceType && t.Value) {
          found.set(t.ResourceId, { resourceType: t.ResourceType, tagValue: t.Value });
        }
      }
      token = page.NextToken;
    } while (token);

    // Owning stack (CloudFormation adds this tag to taggable resources it creates).
    const ids = [...found.keys()];
    for (let i = 0; i < ids.length; i += 200) {
      let next: string | undefined;
      do {
        const page = await this.ec2.send(
          new DescribeTagsCommand({
            Filters: [
              { Name: 'key', Values: [STACK_NAME_TAG] },
              { Name: 'resource-id', Values: ids.slice(i, i + 200) },
            ],
            NextToken: next,
          }),
        );
        for (const t of page.Tags ?? []) {
          const entry = t.ResourceId ? found.get(t.ResourceId) : undefined;
          if (entry && t.Value) {
            entry.ownerStack = t.Value;
          }
        }
        next = page.NextToken;
      } while (next);
    }

    // Network Access Analyzer scopes and analyses.
    let scopeToken: string | undefined;
    do {
      const page = await this.ec2.send(new DescribeNetworkInsightsAccessScopesCommand({ NextToken: scopeToken }));
      for (const s of page.NetworkInsightsAccessScopes ?? []) {
        const value = tagValue(s.Tags, FIXTURE_TAG_KEY);
        if (s.NetworkInsightsAccessScopeId && value) {
          found.set(s.NetworkInsightsAccessScopeId, {
            resourceType: 'network-insights-access-scope',
            tagValue: value,
            ownerStack: tagValue(s.Tags, STACK_NAME_TAG),
          });
        }
      }
      scopeToken = page.NextToken;
    } while (scopeToken);

    let analysisToken: string | undefined;
    do {
      const page = await this.ec2.send(
        new DescribeNetworkInsightsAccessScopeAnalysesCommand({ NextToken: analysisToken }),
      );
      for (const a of page.NetworkInsightsAccessScopeAnalyses ?? []) {
        const value = tagValue(a.Tags, FIXTURE_TAG_KEY);
        if (a.NetworkInsightsAccessScopeAnalysisId && value) {
          found.set(a.NetworkInsightsAccessScopeAnalysisId, {
            resourceType: 'network-insights-access-scope-analysis',
            tagValue: value,
          });
        }
      }
      analysisToken = page.NextToken;
    } while (analysisToken);

    return [...found.entries()].map(([resourceId, v]) => ({ resourceId, ...v }));
  }

  async deleteStack(stackName: string, timeoutSeconds: number): Promise<void> {
    await this.cfn.send(new DeleteStackCommand({ StackName: stackName }));
    await waitUntilStackDeleteComplete({ client: this.cfn, maxWaitTime: timeoutSeconds }, { StackName: stackName });
  }

  async prepareResourceDeletion(resources: TaggedResource[]): Promise<void> {
    // Security groups that reference each other cannot be deleted until the
    // referencing ingress rules are revoked.
    for (const r of resources.filter((x) => x.resourceType === 'security-group')) {
      const rules = await this.ec2.send(
        new DescribeSecurityGroupRulesCommand({ Filters: [{ Name: 'group-id', Values: [r.resourceId] }] }),
      );
      const ingress = (rules.SecurityGroupRules ?? []).filter((x) => !x.IsEgress && x.SecurityGroupRuleId);
      if (ingress.length > 0) {
        await this.ec2.send(
          new RevokeSecurityGroupIngressCommand({
            GroupId: r.resourceId,
            SecurityGroupRuleIds: ingress.map((x) => x.SecurityGroupRuleId as string),
          }),
        );
      }
    }
  }

  async deleteResource(r: TaggedResource): Promise<void> {
    try {
      await this.deleteOne(r);
    } catch (e) {
      // Already gone (for example a root volume deleted with its instance): nothing left to delete.
      if (/NotFound$/.test((e as Error).name ?? '')) {
        return;
      }
      throw e;
    }
  }

  private async deleteOne(r: TaggedResource): Promise<void> {
    const id = r.resourceId;
    switch (r.resourceType) {
      case 'network-insights-access-scope-analysis':
        await this.ec2.send(new DeleteNetworkInsightsAccessScopeAnalysisCommand({ NetworkInsightsAccessScopeAnalysisId: id }));
        return;
      case 'network-insights-access-scope':
        await this.ec2.send(new DeleteNetworkInsightsAccessScopeCommand({ NetworkInsightsAccessScopeId: id }));
        return;
      case 'instance':
        await this.ec2.send(new TerminateInstancesCommand({ InstanceIds: [id] }));
        await waitUntilInstanceTerminated({ client: this.ec2, maxWaitTime: 900 }, { InstanceIds: [id] });
        return;
      case 'volume':
        // Root volumes are deleted with their instance; this removes any that were not.
        await this.ec2.send(new DeleteVolumeCommand({ VolumeId: id }));
        return;
      case 'natgateway':
        await this.ec2.send(new DeleteNatGatewayCommand({ NatGatewayId: id }));
        await waitUntilNatGatewayDeleted({ client: this.ec2, maxWaitTime: 900 }, { NatGatewayIds: [id] });
        return;
      case 'elastic-ip': {
        const addresses = await this.ec2.send(new DescribeAddressesCommand({ AllocationIds: [id] }));
        const association = addresses.Addresses?.[0]?.AssociationId;
        if (association) {
          await this.ec2.send(new DisassociateAddressCommand({ AssociationId: association }));
        }
        await this.ec2.send(new ReleaseAddressCommand({ AllocationId: id }));
        return;
      }
      case 'network-interface':
        await this.ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: id }));
        return;
      case 'transit-gateway-attachment':
        await this.ec2.send(new DeleteTransitGatewayVpcAttachmentCommand({ TransitGatewayAttachmentId: id }));
        await this.waitForAttachmentDeleted(id);
        return;
      case 'transit-gateway-route-table':
        await this.ec2.send(new DeleteTransitGatewayRouteTableCommand({ TransitGatewayRouteTableId: id }));
        return;
      case 'transit-gateway':
        await this.ec2.send(new DeleteTransitGatewayCommand({ TransitGatewayId: id }));
        return;
      case 'internet-gateway': {
        const igws = await this.ec2.send(new DescribeInternetGatewaysCommand({ InternetGatewayIds: [id] }));
        for (const a of igws.InternetGateways?.[0]?.Attachments ?? []) {
          if (a.VpcId) {
            await this.ec2.send(new DetachInternetGatewayCommand({ InternetGatewayId: id, VpcId: a.VpcId }));
          }
        }
        await this.ec2.send(new DeleteInternetGatewayCommand({ InternetGatewayId: id }));
        return;
      }
      case 'subnet':
        await this.ec2.send(new DeleteSubnetCommand({ SubnetId: id }));
        return;
      case 'route-table':
        await this.ec2.send(new DeleteRouteTableCommand({ RouteTableId: id }));
        return;
      case 'security-group':
        await this.ec2.send(new DeleteSecurityGroupCommand({ GroupId: id }));
        return;
      case 'vpc':
        await this.ec2.send(new DeleteVpcCommand({ VpcId: id }));
        return;
      default:
        throw new Error(`unsupported resource type '${r.resourceType}'; delete it manually`);
    }
  }

  private async waitForAttachmentDeleted(id: string): Promise<void> {
    const deadline = Date.now() + ATTACHMENT_DELETE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const result = await this.ec2.send(
        new DescribeTransitGatewayAttachmentsCommand({ TransitGatewayAttachmentIds: [id] }),
      );
      const state = result.TransitGatewayAttachments?.[0]?.State;
      if (!state || state === 'deleted') {
        return;
      }
      await sleep(15000);
    }
    throw new Error(`transit gateway attachment ${id} was not deleted within 15 minutes`);
  }
}
