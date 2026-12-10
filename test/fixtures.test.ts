import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FIXTURE_TAG_KEY } from '../src/constants';
import { FIXTURE_REGISTRY } from '../src/fixtures/registry';
import { FixtureBuildResult, FixtureDefinition, synthesizeFixtureStack } from '../src/fixtures/shared/fixture';
import * as net from '../src/fixtures/shared/network';
import { ProdDevSegmentationScope } from '../src/scopes/prod-dev-segmentation';
import { acknowledgeNagRule } from '../src/nag';
import { formatFastTierReport, runFastTier } from '../src/runner/fast-tier';
import { printManifest } from '../src/runner/manifest';
import { loadRepositoryManifests, planPair, synthesizePair } from '../src/runner/pairs';

const RUN = '20261029T120000Z-abcdef';

function pairFor(scopeId: string) {
  const manifest = loadRepositoryManifests().manifests.find((m) => m.expectation.scopeId === scopeId)!;
  const plan = planPair(manifest);
  if (typeof plan === 'string') throw new Error(plan);
  return synthesizePair(plan, RUN);
}

function resourcesOfType(template: { Resources: Record<string, { Type: string }> }, type: string): string[] {
  return Object.entries(template.Resources)
    .filter(([, r]) => r.Type === type)
    .map(([id]) => id);
}

describe('repository fixtures', () => {
  test('every Fast_Tier template and manifest check passes', () => {
    const report = runFastTier({ runUnitTests: false });
    if (report.failed.length > 0) {
      throw new Error(formatFastTierReport(report));
    }
    expect(report.checks.length).toBeGreaterThan(50);
  });

  test('there is exactly one Fixture_Pair per scope (eight pairs, sixteen stacks)', () => {
    const loaded = loadRepositoryManifests();
    expect(loaded.errors).toEqual([]);
    expect(loaded.manifests).toHaveLength(8);
    expect(FIXTURE_REGISTRY.size).toBe(8);
  });

  // Only internet-facing endpoints (and load balancer targets) need an instance
  // (see endpointInstance in shared/network.ts).
  const expectedInstances: Record<string, string[]> = {
    'internet-ingress': ['AppInstance', 'LbInstance'],
    'egress-bypass': ['WorkloadInstance'],
    'prod-dev-segmentation': [],
    'tgw-spoke-isolation': [],
    'database-access': [],
    'internet-management-ports': ['WebInstance'],
    'ingress-inspection': ['AppInstance'],
    'restricted-tier': [],
  };

  test('management ports: only the broken copy opens 3389 to the internet; both open 443', () => {
    const { compliant, broken } = pairFor('internet-management-ports');
    expect(compliant.template.Resources.RdpFromInternet).toBeUndefined();
    expect(broken.template.Resources.RdpFromInternet.Properties).toMatchObject({ FromPort: 3389, ToPort: 3389, CidrIp: '0.0.0.0/0' });
    for (const t of [compliant.template, broken.template]) {
      expect(t.Resources.WebHttpsFromInternet.Properties).toMatchObject({ FromPort: 443, CidrIp: '0.0.0.0/0' });
    }
  });

  test('ingress inspection: a Network Load Balancer fronts the app; only the broken copy gives the app a public IP', () => {
    const { compliant, broken } = pairFor('ingress-inspection');
    for (const t of [compliant.template, broken.template]) {
      expect(t.Resources.LoadBalancer.Properties).toMatchObject({ Type: 'network', Scheme: 'internet-facing' });
      expect(t.Resources.HttpsListener.Properties).toMatchObject({ Port: 443, Protocol: 'TCP' });
      expect(t.Resources.AppTargetGroup.Properties.Targets).toEqual([{ Id: { Ref: 'AppInstance' }, Port: 443 }]);
    }
    expect(resourcesOfType(compliant.template, 'AWS::EC2::EIP')).toEqual([]);
    expect(resourcesOfType(broken.template, 'AWS::EC2::EIP')).toEqual(['AppEip']);
  });

  test('restricted tier: the restricted interface is selected by a stack-specific tag through a resource group', () => {
    const { compliant, broken } = pairFor('restricted-tier');
    const tagOf = (t: typeof compliant.template) =>
      t.Resources.RestrictedEni.Properties.Tags.find((tag: { Key: string }) => tag.Key === 'GuardrailRestricted')?.Value;
    expect(tagOf(compliant.template)).toEqual({ Ref: 'AWS::StackName' });
    expect(resourcesOfType(compliant.template, 'AWS::ResourceGroups::Group')).toHaveLength(1);
    expect(compliant.template.Resources.RestrictedFromBatch).toBeUndefined();
    expect(broken.template.Resources.RestrictedFromBatch.Properties.SourceSecurityGroupId).toEqual({
      'Fn::GetAtt': ['BatchSecurityGroup', 'GroupId'],
    });
  });

  test.each([...FIXTURE_REGISTRY.keys()])('%s uses ENIs as endpoints, nano instances only where needed, no RDS, and tags resources', (scopeId) => {
    const pair = pairFor(scopeId);
    for (const stack of [pair.compliant, pair.broken]) {
      expect(resourcesOfType(stack.template, 'AWS::EC2::NetworkInterface').length).toBeGreaterThan(0);
      expect(resourcesOfType(stack.template, 'AWS::EC2::Instance').sort()).toEqual(expectedInstances[scopeId]);
      for (const id of expectedInstances[scopeId]) {
        const p = stack.template.Resources[id].Properties;
        expect(p.InstanceType).toBe('t3.nano');
        expect(p.KeyName).toBeUndefined();
        expect(p.IamInstanceProfile).toBeUndefined();
        expect(p.UserData).toBeUndefined();
        expect(p.MetadataOptions.HttpTokens).toBe('required');
        expect(p.BlockDeviceMappings[0].Ebs.Encrypted).toBe(true);
        expect(p.PropagateTagsToVolumeOnCreation).toBe(true);
        expect(p.NetworkInterfaces).toEqual([{ NetworkInterfaceId: { Ref: id.replace('Instance', 'Eni') }, DeviceIndex: '0' }]);
        expect(stack.template.Parameters.EndpointImageId).toMatchObject({
          Type: 'AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>',
          Default: '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
        });
      }
      expect(Object.values<{ Type: string }>(stack.template.Resources).some((r) => r.Type.startsWith('AWS::RDS::'))).toBe(false);
      const vpc = Object.values<{ Type: string; Properties: { Tags: { Key: string; Value: string }[] } }>(stack.template.Resources).find(
        (r) => r.Type === 'AWS::EC2::VPC',
      )!;
      expect(vpc.Properties.Tags).toContainEqual({ Key: FIXTURE_TAG_KEY, Value: `sample-network-guardrails-test:${RUN}` });
    }
  });

  test('segmentation: each attachment has its own TGW route table and the prod table is empty when compliant', () => {
    const { compliant, broken } = pairFor('prod-dev-segmentation');
    const assoc = (t: typeof compliant.template) => t.Resources.ProdAttachmentAssociation.Properties.TransitGatewayRouteTableId;
    expect(assoc(compliant.template)).toEqual({ Ref: 'ProdTgwRouteTable' });
    expect(assoc(broken.template)).toEqual({ Ref: 'DevTgwRouteTable' });
    const propagations = Object.values<{ Type: string; Properties: { TransitGatewayRouteTableId: { Ref: string } } }>(
      compliant.template.Resources,
    ).filter((r) => r.Type === 'AWS::EC2::TransitGatewayRouteTablePropagation');
    expect(propagations.every((p) => p.Properties.TransitGatewayRouteTableId.Ref === 'DevTgwRouteTable')).toBe(true);
    expect(resourcesOfType(compliant.template, 'AWS::EC2::TransitGatewayRoute')).toEqual([]);
  });

  test('spoke isolation: the broken fixture adds exactly one propagation', () => {
    const { compliant, broken } = pairFor('tgw-spoke-isolation');
    const type = 'AWS::EC2::TransitGatewayRouteTablePropagation';
    const added = resourcesOfType(broken.template, type).filter((id) => !resourcesOfType(compliant.template, type).includes(id));
    expect(added).toEqual(['SpokeATgwRouteTableSpokeBPropagation']);
    expect(resourcesOfType(compliant.template, 'AWS::EC2::VPC')).toHaveLength(3);
  });

  test('egress: the default route targets the NAT gateway when compliant and the internet gateway when broken', () => {
    const { compliant, broken } = pairFor('egress-bypass');
    expect(compliant.template.Resources.WorkloadDefaultRoute.Properties).toMatchObject({ NatGatewayId: { Ref: 'NatGateway' } });
    expect(broken.template.Resources.WorkloadDefaultRoute.Properties).toMatchObject({ GatewayId: { Ref: 'InternetGateway' } });
  });

  test('every taggable resource gets a Name built from the stack name, so both variants match', () => {
    const { compliant, broken } = pairFor('internet-ingress');
    const nameOf = (t: typeof compliant.template, id: string) =>
      t.Resources[id].Properties.Tags.find((tag: { Key: string }) => tag.Key === 'Name')?.Value;
    for (const id of compliant.taggableLogicalIds) {
      expect({ id, name: nameOf(compliant.template, id) }).toEqual({ id, name: expect.anything() });
    }
    expect(nameOf(compliant.template, 'AppSecurityGroup')).toEqual({
      'Fn::Join': ['', [{ Ref: 'AWS::StackName' }, '/AppSecurityGroup']],
    });
    const scopeId = Object.keys(compliant.template.Resources).find(
      (k) => compliant.template.Resources[k].Type === 'AWS::EC2::NetworkInsightsAccessScope',
    )!;
    expect(nameOf(compliant.template, scopeId)).toEqual({
      'Fn::Join': ['', ['guardrail internet-ingress: ', { Ref: 'AWS::StackName' }, '/IngressScope']],
    });
    expect(nameOf(broken.template, scopeId)).toEqual(nameOf(compliant.template, scopeId));
    expect(broken.scopeName).toBe('guardrail internet-ingress: GuardrailInternetIngressBroken/IngressScope');
  });

  test('broken fixtures export every planted ID and compliant fixtures export none', () => {
    for (const scopeId of FIXTURE_REGISTRY.keys()) {
      const pair = pairFor(scopeId);
      const planted = pair.plan.manifest.expectation.plantedViolationLogicalIds;
      expect(Object.keys(pair.broken.template.Outputs)).toEqual(expect.arrayContaining(planted));
      expect(Object.keys(pair.compliant.template.Outputs)).toEqual([pair.compliant.scopeOutputKey]);
    }
  });
});

describe('Fast_Tier failure reporting', () => {
  // A deliberately bad fixture: the broken variant changes a resource that is
  // not declared as planted, and its CIDRs collide with the segmentation fixture.
  const badFixture: FixtureDefinition = {
    scopeId: 'prod-dev-segmentation',
    cidrs: {
      compliant: { ProdVpc: '10.10.0.0/16', DevVpc: '10.99.0.0/16' },
      broken: { ProdVpc: '10.98.0.0/16', DevVpc: '10.97.0.0/16' },
    },
    build({ stack, variant, cidr }): FixtureBuildResult {
      const prod = net.vpc(stack, 'ProdVpc', cidr('ProdVpc'));
      const dev = net.vpc(stack, 'DevVpc', cidr('DevVpc'));
      const sg = net.securityGroup(stack, 'Sg', prod, variant === 'compliant' ? 'one' : 'two');
      // Synthesized only, never deployed: exercises the undeclared-internet-ingress check.
      const open = net.ingressRule(stack, 'Open', sg, { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: '0.0.0.0/0' });
      // Acknowledged so synthesis passes and the later Fast_Tier check is the one that fails.
      acknowledgeNagRule(open, 'AwsSolutions-EC23', 'Test-only rule for the undeclared-internet-ingress check.');
      const scope = new ProdDevSegmentationScope(stack, 'Scope', { prodVpc: prod.ref, devVpc: dev.ref });
      return { scope, plantedViolations: variant === 'broken' ? { Sg: sg.attrGroupId } : {} };
    },
  };

  test('reports each failed check with its subject and keeps going', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bad-manifests-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'prod-dev-segmentation.json'),
        printManifest({
          scopeId: 'prod-dev-segmentation',
          compliantStackName: 'GuardrailBadCompliant',
          brokenStackName: 'GuardrailBadBroken',
          expectedCompliantFindingCount: 0,
          plantedViolationLogicalIds: ['Missing'],
        }),
      );
      fs.writeFileSync(path.join(dir, 'broken-manifest.json'), '{"scopeId": "nope"}');
      const report = runFastTier({
        manifestDir: dir,
        registry: new Map([['prod-dev-segmentation', badFixture]]),
        runUnitTests: false,
      });
      const failed = report.failed.map((c) => c.name);
      expect(failed).toEqual(
        expect.arrayContaining([
          'manifest-parse',
          'fixture-pair-coverage',
          'planted-ids-in-template',
          'planted-outputs',
          'template-diff',
          'internet-ingress-rules',
        ]),
      );
      const diff = report.failed.find((c) => c.name === 'template-diff')!;
      expect(diff.subject).toBe('Fixture_Pair prod-dev-segmentation');
      expect(diff.details.join('\n')).toContain("unattributed difference: resource 'Sg' modified");
      // Synthesis and tagging still ran and passed for both stacks.
      expect(report.checks.filter((c) => c.name === 'synthesize' && c.passed)).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects CIDR overlap between Fixture_Stacks and names both stacks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlap-'));
    try {
      for (const [scopeId, prefix] of [
        ['prod-dev-segmentation', 'GuardrailA'],
        ['egress-bypass', 'GuardrailB'],
      ]) {
        fs.writeFileSync(
          path.join(dir, `${scopeId}.json`),
          printManifest({
            scopeId,
            compliantStackName: `${prefix}Compliant`,
            brokenStackName: `${prefix}Broken`,
            expectedCompliantFindingCount: 0,
            plantedViolationLogicalIds: ['Sg'],
          }),
        );
      }
      const registry = new Map([
        ['prod-dev-segmentation', badFixture],
        ['egress-bypass', { ...badFixture, scopeId: 'egress-bypass' }],
      ]);
      const report = runFastTier({ manifestDir: dir, registry, runUnitTests: false });
      const overlap = report.failed.find((c) => c.name === 'cidr-overlap')!;
      expect(overlap.subject).toBe('all Fixture_Stacks');
      expect(overlap.details).toContain(
        "Fixture_Stacks 'GuardrailBCompliant' (ProdVpc 10.10.0.0/16) and 'GuardrailACompliant' (ProdVpc 10.10.0.0/16) have overlapping VPC CIDR ranges",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cdk-nag on fixtures', () => {
  test('an internet ingress rule not listed in internetIngressRuleIds fails synthesis (AwsSolutions-EC23)', () => {
    const fixture: FixtureDefinition = {
      scopeId: 'prod-dev-segmentation',
      cidrs: {
        compliant: { ProdVpc: '10.96.0.0/16', DevVpc: '10.95.0.0/16' },
        broken: { ProdVpc: '10.94.0.0/16', DevVpc: '10.93.0.0/16' },
      },
      build({ stack, cidr }): FixtureBuildResult {
        const prod = net.vpc(stack, 'ProdVpc', cidr('ProdVpc'));
        const dev = net.vpc(stack, 'DevVpc', cidr('DevVpc'));
        const sg = net.securityGroup(stack, 'Sg', prod, 'unlisted internet rule');
        net.ingressRule(stack, 'Unlisted', sg, { ipProtocol: 'tcp', fromPort: 22, toPort: 22, cidrIp: '0.0.0.0/0' });
        const scope = new ProdDevSegmentationScope(stack, 'Scope', { prodVpc: prod.ref, devVpc: dev.ref });
        return { scope, plantedViolations: {} };
      },
    };
    const names = { compliant: 'GuardrailNagCompliant', broken: 'GuardrailNagBroken' };
    const quiet = [jest.spyOn(console, 'error'), jest.spyOn(console, 'log')].map((s) => s.mockImplementation(() => undefined));
    try {
      expect(() => synthesizeFixtureStack(fixture, names, 'compliant', RUN)).toThrow(/GuardrailNagCompliant\/Unlisted[\s\S]*AwsSolutions-EC23/);
    } finally {
      quiet.forEach((s) => s.mockRestore());
    }
  });
});

describe('Elastic IP association order', () => {
  type TemplateResource = { Type: string; DependsOn?: string | string[]; Properties: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const scopeIds = [...FIXTURE_REGISTRY.keys()];

  test.each(scopeIds)('%s: every Elastic IP association waits for the instance its ENI is attached to', (scopeId) => {
    const pair = pairFor(scopeId);
    for (const stack of [pair.compliant, pair.broken]) {
      const resources = Object.entries<TemplateResource>(stack.template.Resources);
      const associations = resources.filter(([, r]) => r.Type === 'AWS::EC2::EIPAssociation');
      for (const [id, association] of associations) {
        const eni = association.Properties.NetworkInterfaceId.Ref;
        // EC2 rejects an association while the instance is still pending, so CloudFormation must create the instance first.
        const instances = resources
          .filter(([, r]) => r.Type === 'AWS::EC2::Instance')
          .filter(([, r]) => r.Properties.NetworkInterfaces?.some((n: { NetworkInterfaceId: { Ref: string } }) => n.NetworkInterfaceId.Ref === eni))
          .map(([instanceId]) => instanceId);
        const dependsOn = ([] as string[]).concat(association.DependsOn ?? []);
        expect({ stack: stack.stackName, association: id, attachedInstances: instances.length > 0, waitsForThem: instances.every((i) => dependsOn.includes(i)) }).toEqual({
          stack: stack.stackName,
          association: id,
          attachedInstances: true,
          waitsForThem: true,
        });
      }
    }
  });

  test('at least one fixture has an Elastic IP association, so the check above is not empty', () => {
    const count = scopeIds.flatMap((id) => {
      const pair = pairFor(id);
      return Object.values<TemplateResource>(pair.broken.template.Resources).filter((r) => r.Type === 'AWS::EC2::EIPAssociation');
    }).length;
    expect(count).toBeGreaterThanOrEqual(4);
  });
});
