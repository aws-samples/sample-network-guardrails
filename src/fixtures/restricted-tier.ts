import { Aws, Tags } from 'aws-cdk-lib';
import { RestrictedTierScope } from '../scopes/restricted-tier';
import { FixtureBuildResult, FixtureDefinition } from './shared/fixture';
import * as net from './shared/network';

/**
 * Tag that marks the restricted endpoint. Its value is the stack name, so the
 * compliant and broken stacks (deployed together) each select only their own.
 */
export const RESTRICTED_TAG_KEY = 'GuardrailRestricted';

/**
 * Fixture_Pair for the restricted-tier scope.
 *
 * Topology (both variants): one private VPC with app, restricted, and batch
 * subnets, each with one standalone ENI and its own security group. The
 * restricted ENI is selected by tag through a tag-based Resource Group. The
 * restricted security group accepts all traffic from the app security group.
 *
 * Planted_Violation (broken only): `RestrictedFromBatch`, an inbound rule on the
 * restricted security group that also accepts all traffic from the batch
 * security group. Its stack output resolves to the restricted security group ID.
 */
export const restrictedTierFixture: FixtureDefinition = {
  scopeId: RestrictedTierScope.SCOPE_ID,
  cidrs: {
    compliant: { Vpc: '10.70.0.0/16' },
    broken: { Vpc: '10.71.0.0/16' },
  },

  build({ stack, variant, cidr }): FixtureBuildResult {
    const vpc = net.vpc(stack, 'Vpc', cidr('Vpc'));
    const appSubnet = net.subnet(stack, 'AppSubnet', vpc, 0);
    const restrictedSubnet = net.subnet(stack, 'RestrictedSubnet', vpc, 1);
    const batchSubnet = net.subnet(stack, 'BatchSubnet', vpc, 2);

    const appSg = net.securityGroup(stack, 'AppSecurityGroup', vpc, 'App tier');
    const restrictedSg = net.securityGroup(stack, 'RestrictedSecurityGroup', vpc, 'Restricted tier');
    const batchSg = net.securityGroup(stack, 'BatchSecurityGroup', vpc, 'Batch tier');
    net.ingressRule(stack, 'RestrictedFromApp', restrictedSg, {
      ipProtocol: net.ALL_TRAFFIC,
      sourceSecurityGroupId: appSg.attrGroupId,
    });

    net.networkInterface(stack, 'AppEni', appSubnet, [appSg], 'App tier endpoint');
    const restrictedEni = net.networkInterface(stack, 'RestrictedEni', restrictedSubnet, [restrictedSg], 'Restricted endpoint');
    Tags.of(restrictedEni).add(RESTRICTED_TAG_KEY, Aws.STACK_NAME);
    net.networkInterface(stack, 'BatchEni', batchSubnet, [batchSg], 'Batch tier endpoint');

    const scope = new RestrictedTierScope(stack, 'RestrictedScope', {
      restrictedTag: { key: RESTRICTED_TAG_KEY, value: Aws.STACK_NAME },
      allowedSources: [appSg.attrGroupId],
    });

    if (variant === 'compliant') {
      return { scope, plantedViolations: {} };
    }

    // Planted_Violation: the batch tier gains access to the restricted tier.
    net.ingressRule(stack, 'RestrictedFromBatch', restrictedSg, {
      ipProtocol: net.ALL_TRAFFIC,
      sourceSecurityGroupId: batchSg.attrGroupId,
    });
    return { scope, plantedViolations: { RestrictedFromBatch: restrictedSg.attrGroupId } };
  },
};
