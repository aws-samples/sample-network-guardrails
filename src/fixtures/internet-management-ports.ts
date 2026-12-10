import { Validations } from 'aws-cdk-lib';
import { InternetManagementPortsScope } from '../scopes/internet-management-ports';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/** RDP. Nothing listens on it on the Linux fixture instance. */
const RDP_PORT = 3389;

/**
 * Fixture_Pair for the internet-management-ports scope.
 *
 * Topology (both variants): one VPC with an internet gateway and a public subnet
 * routed to it. One web server (a t3.nano with an Elastic IP) whose security
 * group accepts TCP 443 from 0.0.0.0/0, so the server is reachable from the
 * internet, but not on a management port. The guardrail must not flag it.
 *
 * Planted_Violation (broken only): `RdpFromInternet`, an inbound rule on the web
 * security group that accepts TCP 3389 from 0.0.0.0/0. RDP is used rather than
 * SSH because nothing listens on 3389 on the Amazon Linux instance.
 */
export const internetManagementPortsFixture: FixtureDefinition = {
  scopeId: InternetManagementPortsScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.50.0.0/16' },
    broken: { Vpc: '10.51.0.0/16' },
  },
  // Intentional 0.0.0.0/0 rules (documented in SECURITY.md): 443 is the allowed
  // internet path; 3389 is the planted violation (broken only). Nothing listens on either.
  internetIngressRuleIds: ['WebHttpsFromInternet', 'RdpFromInternet'],
  internetGatewayRouteIds: ['PublicDefaultRoute'],

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const igw = net.internetGateway(stack, 'InternetGateway', vpc);
    const publicSubnet = net.subnet(stack, 'PublicSubnet', vpc, 0);
    const publicRouteTable = net.routeTable(stack, 'PublicRouteTable', vpc, [publicSubnet]);
    net.route(
      stack,
      'PublicDefaultRoute',
      publicRouteTable,
      { destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.gateway.ref },
      [igw.attachment],
    );

    const webSg = net.securityGroup(stack, 'WebSecurityGroup', vpc, 'Web server');
    net.ingressRule(stack, 'WebHttpsFromInternet', webSg, {
      ipProtocol: 'tcp',
      fromPort: net.HTTPS_PORT,
      toPort: net.HTTPS_PORT,
      cidrIp: '0.0.0.0/0',
    });
    const webEni = net.networkInterface(stack, 'WebEni', publicSubnet, [webSg], 'Web server endpoint');
    // Internet paths to an ENI's own public IP are only modeled for ENIs attached to an instance.
    const webInstance = net.endpointInstance(stack, 'WebInstance', webEni);
    net.elasticIp(stack, 'WebEip', webEni, webInstance, [igw.attachment]);

    const scope = new InternetManagementPortsScope(stack, 'ManagementPortsScope', { destinationVpcs: [vpc.ref] });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: RDP opened to the internet.
    const rdp = net.ingressRule(stack, 'RdpFromInternet', webSg, {
      ipProtocol: 'tcp',
      fromPort: RDP_PORT,
      toPort: RDP_PORT,
      cidrIp: '0.0.0.0/0',
    });
    Validations.of(rdp).acknowledge({
      id: 'CloudFormation-Validate::W2508',
      reason: 'Planted violation the guardrail must catch; nothing listens on 3389 (see SECURITY.md)',
    });
    return { scope, plantedViolations: { RdpFromInternet: webSg.attrGroupId } };
  },
};
