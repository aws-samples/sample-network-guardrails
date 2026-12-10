import { InternetIngressScope } from '../scopes/internet-ingress';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/**
 * Fixture_Pair for the internet-ingress scope.
 *
 * Topology (both variants): one VPC with an internet gateway, a load balancer
 * subnet routed to the internet gateway, and an app subnet with no internet
 * route. Each subnet holds one ENI with an Elastic IP, attached to a t3.nano
 * instance. The load balancer security group accepts TCP 443 from 0.0.0.0/0
 * (the allowed path); the app security group accepts TCP 443 only from the load
 * balancer security group. Nothing on the instances listens on 443.
 *
 * The app ENI has a public IP in both variants, so its security group is the
 * only control keeping it off the internet. The subnet route table is not a
 * control for inbound traffic: the internet gateway delivers to a public IP
 * whatever the subnet's routes are, and Network Access Analyzer reports
 * inbound reachability that way (observed in testing).
 *
 * Planted_Violation (broken only): `AppHttpsFromInternet`, an inbound rule on
 * the app security group that accepts TCP 443 from 0.0.0.0/0. Its stack output
 * resolves to the app security group ID, which the finding path traverses.
 */
export const internetIngressFixture: FixtureDefinition = {
  scopeId: InternetIngressScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.0.0.0/16' },
    broken: { Vpc: '10.1.0.0/16' },
  },
  // Intentional 0.0.0.0/0 on TCP 443 (documented in SECURITY.md):
  // LbHttpsFromInternet is the allowed internet-to-load-balancer path in both
  // variants; AppHttpsFromInternet is the planted violation (broken only).
  internetIngressRuleIds: ['LbHttpsFromInternet', 'AppHttpsFromInternet'],
  internetGatewayRouteIds: ['LbDefaultRoute'],

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const igw = net.internetGateway(stack, 'InternetGateway', vpc);

    const lbSubnet = net.subnet(stack, 'LbSubnet', vpc, 0);
    const appSubnet = net.subnet(stack, 'AppSubnet', vpc, 1);

    const lbRouteTable = net.routeTable(stack, 'LbRouteTable', vpc, [lbSubnet]);
    net.route(stack, 'LbDefaultRoute', lbRouteTable, { destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.gateway.ref }, [
      igw.attachment,
    ]);
    net.routeTable(stack, 'AppRouteTable', vpc, [appSubnet]);

    const lbSg = net.securityGroup(stack, 'LbSecurityGroup', vpc, 'Load balancer tier');
    net.ingressRule(stack, 'LbHttpsFromInternet', lbSg, {
      ipProtocol: 'tcp',
      fromPort: net.HTTPS_PORT,
      toPort: net.HTTPS_PORT,
      cidrIp: '0.0.0.0/0',
    });
    const appSg = net.securityGroup(stack, 'AppSecurityGroup', vpc, 'App tier');
    net.ingressRule(stack, 'AppHttpsFromLb', appSg, {
      ipProtocol: 'tcp',
      fromPort: net.HTTPS_PORT,
      toPort: net.HTTPS_PORT,
      sourceSecurityGroupId: lbSg.attrGroupId,
    });

    const lbEni = net.networkInterface(stack, 'LbEni', lbSubnet, [lbSg], 'Load balancer tier endpoint');
    const appEni = net.networkInterface(stack, 'AppEni', appSubnet, [appSg], 'App tier endpoint');
    // Internet ingress to an ENI's own public IP is only modeled for ENIs attached
    // to an instance. Nothing on the instances listens on 443.
    const lbInstance = net.endpointInstance(stack, 'LbInstance', lbEni);
    const appInstance = net.endpointInstance(stack, 'AppInstance', appEni);
    net.elasticIp(stack, 'LbEip', lbEni, lbInstance, [igw.attachment]);
    net.elasticIp(stack, 'AppEip', appEni, appInstance, [igw.attachment]);

    const scope = new InternetIngressScope(stack, 'IngressScope', {
      loadBalancerSubnets: [lbSubnet.ref],
      destinationVpcs: [vpc.ref],
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: the app security group is opened to the internet.
    net.ingressRule(stack, 'AppHttpsFromInternet', appSg, {
      ipProtocol: 'tcp',
      fromPort: net.HTTPS_PORT,
      toPort: net.HTTPS_PORT,
      cidrIp: '0.0.0.0/0',
    });
    return { scope, plantedViolations: { AppHttpsFromInternet: appSg.attrGroupId } };
  },
};