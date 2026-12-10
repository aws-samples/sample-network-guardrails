import { CfnParameter, CfnResource, Fn, Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Thin helpers over L1 EC2 constructs. Every resource is created directly in
 * the fixture stack with a fixed construct ID, so its CloudFormation logical ID
 * equals that ID and stays stable across compliant and broken variants.
 */

export const ALL_TRAFFIC = '-1';
export const HTTPS_PORT = 443;

export function vpc(stack: Stack, id: string, cidrBlock: string): ec2.CfnVPC {
  return new ec2.CfnVPC(stack, id, { cidrBlock });
}

/** Creates a /24 subnet carved from the VPC CIDR (index 0..15) in the first AZ. */
export function subnet(stack: Stack, id: string, parent: ec2.CfnVPC, index: number): ec2.CfnSubnet {
  return new ec2.CfnSubnet(stack, id, {
    vpcId: parent.ref,
    cidrBlock: Fn.select(index, Fn.cidr(parent.attrCidrBlock, 16, '8')),
    availabilityZone: Fn.select(0, Fn.getAzs()),
  });
}

/** Creates a route table and associates it with the given subnets. */
export function routeTable(
  stack: Stack,
  id: string,
  parent: ec2.CfnVPC,
  subnets: ec2.CfnSubnet[],
): ec2.CfnRouteTable {
  const table = new ec2.CfnRouteTable(stack, id, { vpcId: parent.ref });
  for (const s of subnets) {
    new ec2.CfnSubnetRouteTableAssociation(stack, `${s.node.id}RouteTableAssociation`, {
      subnetId: s.ref,
      routeTableId: table.ref,
    });
  }
  return table;
}

export interface InternetGatewayResources {
  readonly gateway: ec2.CfnInternetGateway;
  readonly attachment: ec2.CfnVPCGatewayAttachment;
}

export function internetGateway(stack: Stack, id: string, parent: ec2.CfnVPC): InternetGatewayResources {
  const gateway = new ec2.CfnInternetGateway(stack, id, {});
  const attachment = new ec2.CfnVPCGatewayAttachment(stack, `${id}Attachment`, {
    vpcId: parent.ref,
    internetGatewayId: gateway.ref,
  });
  return { gateway, attachment };
}

/** Creates a route and makes it depend on the given resources (for example a gateway attachment). */
export function route(
  stack: Stack,
  id: string,
  table: ec2.CfnRouteTable,
  props: Omit<ec2.CfnRouteProps, 'routeTableId'>,
  dependsOn: CfnResource[] = [],
): ec2.CfnRoute {
  const r = new ec2.CfnRoute(stack, id, { routeTableId: table.ref, ...props });
  dependsOn.forEach((d) => r.addResourceDependency(d));
  return r;
}

export function securityGroup(stack: Stack, id: string, parent: ec2.CfnVPC, description: string): ec2.CfnSecurityGroup {
  return new ec2.CfnSecurityGroup(stack, id, { vpcId: parent.ref, groupDescription: description });
}

export function ingressRule(
  stack: Stack,
  id: string,
  group: ec2.CfnSecurityGroup,
  props: Omit<ec2.CfnSecurityGroupIngressProps, 'groupId'>,
): ec2.CfnSecurityGroupIngress {
  return new ec2.CfnSecurityGroupIngress(stack, id, { groupId: group.attrGroupId, ...props });
}

/** Creates a standalone ENI used as a path endpoint (no EC2 instance is launched). */
export function networkInterface(
  stack: Stack,
  id: string,
  parent: ec2.CfnSubnet,
  groups: ec2.CfnSecurityGroup[],
  description: string,
): ec2.CfnNetworkInterface {
  return new ec2.CfnNetworkInterface(stack, id, {
    subnetId: parent.ref,
    groupSet: groups.map((g) => g.attrGroupId),
    description,
  });
}

/** Smallest size in its family; the only instance type fixtures may use. */
export const ENDPOINT_INSTANCE_TYPE = 't3.nano';

/** Public SSM parameter that always holds the latest Amazon Linux 2023 x86_64 AMI ID. */
export const AMI_SSM_PARAMETER = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64';
const AMI_PARAMETER_ID = 'EndpointImageId';

/**
 * Attaches an ENI to a nano instance as its primary interface.
 *
 * Network Access Analyzer models internet paths that use an ENI's own public IP
 * (straight through an internet gateway) only for ENIs attached to an instance.
 * Paths between ENIs, and egress through a NAT gateway, work with standalone
 * ENIs, so only internet-facing endpoints need this.
 *
 * The instance has no key pair, no instance profile, no user data, IMDSv2
 * required, and an encrypted root volume. Its security groups come from the ENI.
 */
export function endpointInstance(stack: Stack, id: string, eni: ec2.CfnNetworkInterface): ec2.CfnInstance {
  const existing = stack.node.tryFindChild(AMI_PARAMETER_ID) as CfnParameter | undefined;
  const image =
    existing ??
    new CfnParameter(stack, AMI_PARAMETER_ID, {
      type: 'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>',
      default: AMI_SSM_PARAMETER,
      description: 'Amazon Linux 2023 AMI for fixture endpoint instances (resolved by CloudFormation at deploy time)',
    });
  return new ec2.CfnInstance(stack, id, {
    instanceType: ENDPOINT_INSTANCE_TYPE,
    imageId: image.valueAsString,
    networkInterfaces: [{ networkInterfaceId: eni.ref, deviceIndex: '0' }],
    metadataOptions: { httpTokens: 'required', httpEndpoint: 'enabled' },
    blockDeviceMappings: [{ deviceName: '/dev/xvda', ebs: { encrypted: true, volumeType: 'gp3', deleteOnTermination: true } }],
    propagateTagsToVolumeOnCreation: true,
  });
}

/**
 * Allocates an Elastic IP and associates it with an ENI.
 *
 * `instance` is the instance the ENI is attached to. The association waits for it, because
 * EC2 rejects an association while the instance is still `pending`
 * ("The pending-instance-running instance ... is not in a valid state for this operation").
 */
export function elasticIp(
  stack: Stack,
  id: string,
  target: ec2.CfnNetworkInterface,
  instance: ec2.CfnInstance,
  dependsOn: CfnResource[] = [],
): ec2.CfnEIP {
  const eip = new ec2.CfnEIP(stack, id, { domain: 'vpc' });
  dependsOn.forEach((d) => eip.addResourceDependency(d));
  const association = new ec2.CfnEIPAssociation(stack, `${id}Association`, {
    allocationId: eip.attrAllocationId,
    networkInterfaceId: target.ref,
  });
  association.addResourceDependency(instance);
  return eip;
}

export function transitGateway(stack: Stack, id: string): ec2.CfnTransitGateway {
  return new ec2.CfnTransitGateway(stack, id, {
    description: 'Network guardrail fixture Transit Gateway',
    defaultRouteTableAssociation: 'disable',
    defaultRouteTablePropagation: 'disable',
    autoAcceptSharedAttachments: 'disable',
    dnsSupport: 'enable',
  });
}

export function tgwAttachment(
  stack: Stack,
  id: string,
  tgw: ec2.CfnTransitGateway,
  parent: ec2.CfnVPC,
  subnets: ec2.CfnSubnet[],
): ec2.CfnTransitGatewayAttachment {
  return new ec2.CfnTransitGatewayAttachment(stack, id, {
    transitGatewayId: tgw.ref,
    vpcId: parent.ref,
    subnetIds: subnets.map((s) => s.ref),
  });
}

export function tgwRouteTable(stack: Stack, id: string, tgw: ec2.CfnTransitGateway): ec2.CfnTransitGatewayRouteTable {
  return new ec2.CfnTransitGatewayRouteTable(stack, id, { transitGatewayId: tgw.ref });
}

export function tgwAssociation(
  stack: Stack,
  id: string,
  table: ec2.CfnTransitGatewayRouteTable,
  attachment: ec2.CfnTransitGatewayAttachment,
): ec2.CfnTransitGatewayRouteTableAssociation {
  return new ec2.CfnTransitGatewayRouteTableAssociation(stack, id, {
    transitGatewayRouteTableId: table.ref,
    transitGatewayAttachmentId: attachment.attrId,
  });
}

export function tgwPropagation(
  stack: Stack,
  id: string,
  table: ec2.CfnTransitGatewayRouteTable,
  attachment: ec2.CfnTransitGatewayAttachment,
): ec2.CfnTransitGatewayRouteTablePropagation {
  return new ec2.CfnTransitGatewayRouteTablePropagation(stack, id, {
    transitGatewayRouteTableId: table.ref,
    transitGatewayAttachmentId: attachment.attrId,
  });
}
