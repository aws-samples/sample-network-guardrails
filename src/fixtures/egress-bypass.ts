import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { EgressBypassScope } from '../scopes/egress-bypass';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/**
 * Fixture_Pair for the egress-bypass scope.
 *
 * Topology (both variants): one VPC with an internet gateway, a public subnet
 * holding a NAT gateway (the designated inspection point) with a default route
 * to the internet gateway, and a workload subnet holding one ENI attached to a
 * t3.nano instance. The workload ENI has an Elastic IP so that a direct route to
 * the internet gateway is a usable egress path; its security group has no
 * inbound rules.
 *
 * Planted_Violation (broken only): `WorkloadDefaultRoute` in
 * `WorkloadRouteTable` targets the internet gateway instead of the NAT gateway.
 */
export const egressBypassFixture: FixtureDefinition = {
  scopeId: EgressBypassScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.30.0.0/16' },
    broken: { Vpc: '10.31.0.0/16' },
  },
  // The public subnet route is the allowed NAT egress path; the workload route
  // targets the internet gateway only in the broken variant.
  internetGatewayRouteIds: ['PublicDefaultRoute', 'WorkloadDefaultRoute'],

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const igw = net.internetGateway(stack, 'InternetGateway', vpc);

    const publicSubnet = net.subnet(stack, 'PublicSubnet', vpc, 0);
    const workloadSubnet = net.subnet(stack, 'WorkloadSubnet', vpc, 1);

    const publicRouteTable = net.routeTable(stack, 'PublicRouteTable', vpc, [publicSubnet]);
    net.route(
      stack,
      'PublicDefaultRoute',
      publicRouteTable,
      { destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.gateway.ref },
      [igw.attachment],
    );

    const natEip = new ec2.CfnEIP(stack, 'NatEip', { domain: 'vpc' });
    natEip.addResourceDependency(igw.attachment);
    const nat = new ec2.CfnNatGateway(stack, 'NatGateway', {
      subnetId: publicSubnet.ref,
      allocationId: natEip.attrAllocationId,
    });

    const workloadRouteTable = net.routeTable(stack, 'WorkloadRouteTable', vpc, [workloadSubnet]);
    // The only difference between the variants: the default route target.
    net.route(
      stack,
      'WorkloadDefaultRoute',
      workloadRouteTable,
      variant === 'compliant'
        ? { destinationCidrBlock: '0.0.0.0/0', natGatewayId: nat.ref }
        : { destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.gateway.ref },
      [igw.attachment],
    );

    const workloadSg = net.securityGroup(stack, 'WorkloadSecurityGroup', vpc, 'Workload tier');
    const workloadEni = net.networkInterface(stack, 'WorkloadEni', workloadSubnet, [workloadSg], 'Workload endpoint');
    // The direct-to-internet-gateway path in the broken variant uses the ENI's own
    // public IP, which the analyzer only models for an ENI attached to an instance.
    const workloadInstance = net.endpointInstance(stack, 'WorkloadInstance', workloadEni);
    net.elasticIp(stack, 'WorkloadEip', workloadEni, workloadInstance, [igw.attachment]);

    const scope = new EgressBypassScope(stack, 'EgressScope', {
      workloadSources: [workloadSubnet.ref],
      inspectionPoints: [nat.ref],
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }
    return {
      scope,
      plantedViolations: {
        WorkloadDefaultRoute: workloadRouteTable.ref,
        WorkloadRouteTable: workloadRouteTable.ref,
      },
    };
  },
};
