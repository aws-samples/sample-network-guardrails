import { ProdDevSegmentationScope } from '../scopes/prod-dev-segmentation';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/**
 * Fixture_Pair for the prod-dev-segmentation scope.
 *
 * Topology (both variants): a prod VPC and a dev VPC attached to one Transit
 * Gateway. Each attachment is associated with its own Transit Gateway route
 * table. `DevTgwRouteTable` learns both VPC CIDRs (dev may reach prod);
 * `ProdTgwRouteTable` has no routes. VPC route tables send the other VPC's
 * CIDR to the Transit Gateway and the dev security group accepts all traffic
 * from the prod CIDR, so Transit Gateway routing is the only control.
 *
 * Planted_Violation (broken only): `ProdAttachmentAssociation` associates the
 * prod attachment with `DevTgwRouteTable`, which contains a route to the dev
 * CIDR, instead of `ProdTgwRouteTable`.
 */
export const prodDevSegmentationFixture: FixtureDefinition = {
  scopeId: ProdDevSegmentationScope.SCOPE_ID,
  cidrs: {
    compliant: { ProdVpc: '10.10.0.0/16', DevVpc: '10.11.0.0/16' },
    broken: { ProdVpc: '10.12.0.0/16', DevVpc: '10.13.0.0/16' },
  },

  build({ stack, variant, cidr }): FixtureBuildResult {
    const tgw = net.transitGateway(stack, 'TransitGateway');

    const prodVpc = net.vpc(stack, 'ProdVpc', cidr('ProdVpc'));
    const devVpc = net.vpc(stack, 'DevVpc', cidr('DevVpc'));
    const prodSubnet = net.subnet(stack, 'ProdSubnet', prodVpc, 0);
    const devSubnet = net.subnet(stack, 'DevSubnet', devVpc, 0);

    const prodAttachment = net.tgwAttachment(stack, 'ProdAttachment', tgw, prodVpc, [prodSubnet]);
    const devAttachment = net.tgwAttachment(stack, 'DevAttachment', tgw, devVpc, [devSubnet]);

    const prodTgwRouteTable = net.tgwRouteTable(stack, 'ProdTgwRouteTable', tgw);
    const devTgwRouteTable = net.tgwRouteTable(stack, 'DevTgwRouteTable', tgw);

    // The only difference between the variants: which table the prod attachment uses.
    net.tgwAssociation(
      stack,
      'ProdAttachmentAssociation',
      variant === 'compliant' ? prodTgwRouteTable : devTgwRouteTable,
      prodAttachment,
    );
    net.tgwAssociation(stack, 'DevAttachmentAssociation', devTgwRouteTable, devAttachment);
    net.tgwPropagation(stack, 'DevTgwRouteTableDevPropagation', devTgwRouteTable, devAttachment);
    net.tgwPropagation(stack, 'DevTgwRouteTableProdPropagation', devTgwRouteTable, prodAttachment);

    const prodRouteTable = net.routeTable(stack, 'ProdRouteTable', prodVpc, [prodSubnet]);
    net.route(stack, 'ProdToDevRoute', prodRouteTable, { destinationCidrBlock: cidr('DevVpc'), transitGatewayId: tgw.ref }, [
      prodAttachment,
    ]);
    const devRouteTable = net.routeTable(stack, 'DevRouteTable', devVpc, [devSubnet]);
    net.route(stack, 'DevToProdRoute', devRouteTable, { destinationCidrBlock: cidr('ProdVpc'), transitGatewayId: tgw.ref }, [
      devAttachment,
    ]);

    const prodSg = net.securityGroup(stack, 'ProdSecurityGroup', prodVpc, 'Prod workload');
    const devSg = net.securityGroup(stack, 'DevSecurityGroup', devVpc, 'Dev workload');
    net.ingressRule(stack, 'DevAllowFromProd', devSg, { ipProtocol: net.ALL_TRAFFIC, cidrIp: cidr('ProdVpc') });

    net.networkInterface(stack, 'ProdEni', prodSubnet, [prodSg], 'Prod endpoint');
    net.networkInterface(stack, 'DevEni', devSubnet, [devSg], 'Dev endpoint');

    const scope = new ProdDevSegmentationScope(stack, 'SegmentationScope', {
      prodVpc: prodVpc.ref,
      devVpc: devVpc.ref,
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }
    return {
      scope,
      plantedViolations: {
        ProdAttachmentAssociation: devTgwRouteTable.ref,
        DevTgwRouteTable: devTgwRouteTable.ref,
      },
    };
  },
};
