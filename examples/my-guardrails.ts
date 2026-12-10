#!/usr/bin/env node
/**
 * Example: deploy the eight guardrails against your own VPCs.
 *
 * Replace every placeholder ID below with IDs from your account (delete the
 * scopes you do not need), then run:
 *
 *   npm run deploy-my-guardrails
 *
 * Remove them with `npm run destroy-my-guardrails`. If you started analyses in the
 * console, delete those analyses first so the scopes can be deleted.
 *
 * Each construct exports its Network Access Scope ID as a stack output. Start an
 * analysis with:
 *
 *   aws ec2 start-network-insights-access-scope-analysis \
 *     --network-insights-access-scope-id <scope-id-from-stack-output>
 */
import { App, BootstraplessSynthesizer, Stack } from 'aws-cdk-lib';
import {
  DatabaseAccessScope,
  EgressBypassScope,
  IngressInspectionScope,
  InternetIngressScope,
  InternetManagementPortsScope,
  ProdDevSegmentationScope,
  RestrictedTierScope,
  TgwSpokeIsolationScope,
} from '../src/scopes';
import { addNagChecks } from '../src/nag';

const app = new App();
addNagChecks(app);
const stack = new Stack(app, 'MyNetworkGuardrails', {
  // The scopes are plain CloudFormation resources with no assets, so this stack
  // deploys without `cdk bootstrap`.
  synthesizer: new BootstraplessSynthesizer(),
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});

new InternetIngressScope(stack, 'PublicIngress', {
  loadBalancerSubnets: ['subnet-0aaaaaaaaaaaaaaa1', 'subnet-0aaaaaaaaaaaaaaa2'], // ALB subnets
  destinationVpcs: ['vpc-0aaaaaaaaaaaaaaa0'], // optional: limit evaluation to these VPCs
});

new ProdDevSegmentationScope(stack, 'ProdDevSegmentation', {
  prodVpc: 'vpc-0bbbbbbbbbbbbbbb0',
  devVpc: 'vpc-0ccccccccccccccc0',
});

new TgwSpokeIsolationScope(stack, 'SpokeIsolation', {
  transitGateway: 'tgw-0ddddddddddddddd0',
  isolatedSpokeVpcs: ['vpc-0eeeeeeeeeeeeee01', 'vpc-0eeeeeeeeeeeeee02', 'vpc-0eeeeeeeeeeeeee03'],
});

new EgressBypassScope(stack, 'EgressInspection', {
  workloadSources: ['subnet-0fffffffffffffff1', 'subnet-0fffffffffffffff2'], // or VPC IDs
  inspectionPoints: ['nat-0aaaaaaaaaaaaaaa0'], // NAT gateway IDs or Network Firewall ARNs
});

new DatabaseAccessScope(stack, 'DatabaseAccess', {
  databaseSubnets: ['subnet-0111111111111111a', 'subnet-0111111111111111b'],
  appTierSecurityGroups: ['sg-0222222222222222a'], // and/or appTierSubnets
  databasePort: 5432,
});

// SSH and RDP are never reachable from the internet (ports are configurable).
new InternetManagementPortsScope(stack, 'ManagementPorts', {
  destinationVpcs: ['vpc-0aaaaaaaaaaaaaaa0'], // optional: omit to check the whole account
});

new IngressInspectionScope(stack, 'IngressInspection', {
  protectedSources: ['subnet-0333333333333333a', 'subnet-0333333333333333b'], // app subnets (or VPC IDs)
  inspectionPoints: [
    'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/web/0123456789abcdef', // load balancer or Network Firewall ARNs
  ],
});

// Selects targets by tag, so resources tagged later are covered automatically.
new RestrictedTierScope(stack, 'RestrictedTier', {
  restrictedTag: { key: 'DataClass', value: 'restricted' },
  allowedSources: ['sg-0222222222222222a'], // subnets, security groups, or VPCs allowed in
});
