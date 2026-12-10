import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { TgwSpokeIsolationScope } from '../scopes/tgw-spoke-isolation';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

const VPCS = ['SpokeA', 'SpokeB', 'Shared'] as const;
type VpcName = (typeof VPCS)[number];

/**
 * Fixture_Pair for the tgw-spoke-isolation scope.
 *
 * Topology (both variants): two isolated spoke VPCs and one shared-services
 * VPC attached to one Transit Gateway. Each spoke's Transit Gateway route table
 * learns only the shared-services CIDR; the shared-services table learns both
 * spoke CIDRs. VPC route tables send every other fixture VPC CIDR to the
 * Transit Gateway and every security group accepts all traffic from the other
 * two VPCs, so Transit Gateway routing is the only control between spokes.
 *
 * Planted_Violation (broken only): `SpokeATgwRouteTableSpokeBPropagation`
 * propagates spoke B's CIDR into `SpokeATgwRouteTable`.
 */
export const tgwSpokeIsolationFixture: FixtureDefinition = {
  scopeId: TgwSpokeIsolationScope.SCOPE_ID,
  cidrs: {
    compliant: { SpokeAVpc: '10.20.0.0/16', SpokeBVpc: '10.21.0.0/16', SharedVpc: '10.22.0.0/16' },
    broken: { SpokeAVpc: '10.23.0.0/16', SpokeBVpc: '10.24.0.0/16', SharedVpc: '10.25.0.0/16' },
  },

  build({ stack, variant, cidr }): FixtureBuildResult {
    const tgw = net.transitGateway(stack, 'TransitGateway');

    const vpcs = {} as Record<VpcName, ec2.CfnVPC>;
    const attachments = {} as Record<VpcName, ec2.CfnTransitGatewayAttachment>;
    const tgwTables = {} as Record<VpcName, ec2.CfnTransitGatewayRouteTable>;

    for (const name of VPCS) {
      const vpc = net.vpc(stack, `${name}Vpc`, cidr(`${name}Vpc`));
      const subnet = net.subnet(stack, `${name}Subnet`, vpc, 0);
      const attachment = net.tgwAttachment(stack, `${name}Attachment`, tgw, vpc, [subnet]);
      const tgwTable = net.tgwRouteTable(stack, `${name}TgwRouteTable`, tgw);
      net.tgwAssociation(stack, `${name}AttachmentAssociation`, tgwTable, attachment);

      const vpcTable = net.routeTable(stack, `${name}RouteTable`, vpc, [subnet]);
      const sg = net.securityGroup(stack, `${name}SecurityGroup`, vpc, `${name} workload`);
      for (const other of VPCS.filter((v) => v !== name)) {
        net.route(
          stack,
          `${name}To${other}Route`,
          vpcTable,
          { destinationCidrBlock: cidr(`${other}Vpc`), transitGatewayId: tgw.ref },
          [attachment],
        );
        net.ingressRule(stack, `${name}AllowFrom${other}`, sg, { ipProtocol: net.ALL_TRAFFIC, cidrIp: cidr(`${other}Vpc`) });
      }
      net.networkInterface(stack, `${name}Eni`, subnet, [sg], `${name} endpoint`);

      vpcs[name] = vpc;
      attachments[name] = attachment;
      tgwTables[name] = tgwTable;
    }

    // Allowed paths: each spoke <-> shared services.
    net.tgwPropagation(stack, 'SpokeATgwRouteTableSharedPropagation', tgwTables.SpokeA, attachments.Shared);
    net.tgwPropagation(stack, 'SpokeBTgwRouteTableSharedPropagation', tgwTables.SpokeB, attachments.Shared);
    net.tgwPropagation(stack, 'SharedTgwRouteTableSpokeAPropagation', tgwTables.Shared, attachments.SpokeA);
    net.tgwPropagation(stack, 'SharedTgwRouteTableSpokeBPropagation', tgwTables.Shared, attachments.SpokeB);

    const scope = new TgwSpokeIsolationScope(stack, 'SpokeIsolationScope', {
      transitGateway: tgw.ref,
      isolatedSpokeVpcs: [vpcs.SpokeA.ref, vpcs.SpokeB.ref],
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: spoke B's CIDR is propagated into spoke A's table.
    net.tgwPropagation(stack, 'SpokeATgwRouteTableSpokeBPropagation', tgwTables.SpokeA, attachments.SpokeB);
    return {
      scope,
      plantedViolations: {
        SpokeATgwRouteTableSpokeBPropagation: tgwTables.SpokeA.ref,
        SpokeATgwRouteTable: tgwTables.SpokeA.ref,
      },
    };
  },
};
