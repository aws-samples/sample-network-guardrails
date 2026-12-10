import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { IngressInspectionScope } from '../scopes/ingress-inspection';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/**
 * Fixture_Pair for the ingress-inspection scope.
 *
 * Topology (both variants): one VPC with an internet gateway. An internet-facing
 * Network Load Balancer in a public subnet forwards TCP 443 to an app server (a
 * t3.nano) in a private app subnet with no public IP and no internet route. The
 * load balancer preserves client IPs, so the app security group accepts TCP 443
 * from 0.0.0.0/0; the server has no public IP, so the load balancer is the only
 * way in. Nothing listens on 443.
 *
 * Planted_Violation (broken only): `AppEip` and `AppEipAssociation`, an Elastic
 * IP on the app server, which gives the internet a path that skips the load
 * balancer. Both outputs resolve to the app server's network interface ID.
 */
export const ingressInspectionFixture: FixtureDefinition = {
  scopeId: IngressInspectionScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.60.0.0/16' },
    broken: { Vpc: '10.61.0.0/16' },
  },
  // Intentional 0.0.0.0/0 on 443 (documented in SECURITY.md): the load balancer
  // preserves client IPs, so the target must accept them.
  internetIngressRuleIds: ['AppHttpsFromClients'],
  internetGatewayRouteIds: ['PublicDefaultRoute'],

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const igw = net.internetGateway(stack, 'InternetGateway', vpc);

    const publicSubnet = net.subnet(stack, 'PublicSubnet', vpc, 0);
    const appSubnet = net.subnet(stack, 'AppSubnet', vpc, 1);
    const publicRouteTable = net.routeTable(stack, 'PublicRouteTable', vpc, [publicSubnet]);
    net.route(
      stack,
      'PublicDefaultRoute',
      publicRouteTable,
      { destinationCidrBlock: '0.0.0.0/0', gatewayId: igw.gateway.ref },
      [igw.attachment],
    );
    net.routeTable(stack, 'AppRouteTable', vpc, [appSubnet]);

    const appSg = net.securityGroup(stack, 'AppSecurityGroup', vpc, 'App tier behind the load balancer');
    net.ingressRule(stack, 'AppHttpsFromClients', appSg, {
      ipProtocol: 'tcp',
      fromPort: net.HTTPS_PORT,
      toPort: net.HTTPS_PORT,
      cidrIp: '0.0.0.0/0',
    });
    const appEni = net.networkInterface(stack, 'AppEni', appSubnet, [appSg], 'App server endpoint');
    const appInstance = net.endpointInstance(stack, 'AppInstance', appEni);

    const loadBalancer = new elbv2.CfnLoadBalancer(stack, 'LoadBalancer', {
      type: 'network',
      scheme: 'internet-facing',
      subnets: [publicSubnet.ref],
    });
    loadBalancer.addResourceDependency(igw.attachment);
    const targetGroup = new elbv2.CfnTargetGroup(stack, 'AppTargetGroup', {
      vpcId: vpc.ref,
      protocol: 'TCP',
      port: net.HTTPS_PORT,
      targetType: 'instance',
      targets: [{ id: appInstance.ref, port: net.HTTPS_PORT }],
      healthCheckProtocol: 'TCP',
    });
    new elbv2.CfnListener(stack, 'HttpsListener', {
      loadBalancerArn: loadBalancer.ref,
      port: net.HTTPS_PORT,
      protocol: 'TCP',
      defaultActions: [{ type: 'forward', targetGroupArn: targetGroup.ref }],
    });

    const scope = new IngressInspectionScope(stack, 'InspectionScope', {
      protectedSources: [appSubnet.ref],
      inspectionPoints: [loadBalancer.ref],
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: a public IP on the app server, bypassing the load balancer.
    net.elasticIp(stack, 'AppEip', appEni, appInstance, [igw.attachment]);
    return { scope, plantedViolations: { AppEip: appEni.ref, AppEipAssociation: appEni.ref } };
  },
};
