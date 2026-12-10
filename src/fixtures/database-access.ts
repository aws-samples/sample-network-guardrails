import { DatabaseAccessScope } from '../scopes/database-access';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/** PostgreSQL port used by the database-tier fixture. */
export const DATABASE_PORT = 5432;

/**
 * Fixture_Pair for the database-access scope.
 *
 * Topology (both variants): one VPC with no internet gateway and three subnets
 * (app, database, batch), each holding one standalone ENI with its own
 * security group. The database security group accepts TCP 5432 from the app
 * security group. The batch ENI stands in for any non-app workload. No RDS
 * resources are created.
 *
 * Planted_Violation (broken only): `DbIngressFromBatch`, an inbound rule on
 * the database security group that accepts TCP 5432 from the batch security
 * group. Its stack output resolves to the database security group ID.
 */
export const databaseAccessFixture: FixtureDefinition = {
  scopeId: DatabaseAccessScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.40.0.0/16' },
    broken: { Vpc: '10.41.0.0/16' },
  },

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const appSubnet = net.subnet(stack, 'AppSubnet', vpc, 0);
    const dbSubnet = net.subnet(stack, 'DbSubnet', vpc, 1);
    const batchSubnet = net.subnet(stack, 'BatchSubnet', vpc, 2);

    const appSg = net.securityGroup(stack, 'AppSecurityGroup', vpc, 'App tier');
    const dbSg = net.securityGroup(stack, 'DbSecurityGroup', vpc, 'Database tier');
    const batchSg = net.securityGroup(stack, 'BatchSecurityGroup', vpc, 'Batch tier');

    net.ingressRule(stack, 'DbIngressFromApp', dbSg, {
      ipProtocol: 'tcp',
      fromPort: DATABASE_PORT,
      toPort: DATABASE_PORT,
      sourceSecurityGroupId: appSg.attrGroupId,
    });

    net.networkInterface(stack, 'AppEni', appSubnet, [appSg], 'App tier endpoint');
    net.networkInterface(stack, 'DbEni', dbSubnet, [dbSg], 'Database tier endpoint');
    net.networkInterface(stack, 'BatchEni', batchSubnet, [batchSg], 'Batch tier endpoint');

    const scope = new DatabaseAccessScope(stack, 'DatabaseScope', {
      databaseSubnets: [dbSubnet.ref],
      appTierSubnets: [appSubnet.ref],
      databasePort: DATABASE_PORT,
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: the batch tier gains database-port access.
    net.ingressRule(stack, 'DbIngressFromBatch', dbSg, {
      ipProtocol: 'tcp',
      fromPort: DATABASE_PORT,
      toPort: DATABASE_PORT,
      sourceSecurityGroupId: batchSg.attrGroupId,
    });
    return { scope, plantedViolations: { DbIngressFromBatch: dbSg.attrGroupId } };
  },
};
