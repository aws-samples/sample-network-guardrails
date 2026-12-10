import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CfnVPC } from 'aws-cdk-lib/aws-ec2';
import {
  DatabaseAccessScope,
  EgressBypassScope,
  GuardrailScope,
  IngressInspectionScope,
  InternetIngressScope,
  InternetManagementPortsScope,
  ProdDevSegmentationScope,
  RestrictedTierScope,
  SCOPE_REGISTRY,
  TgwSpokeIsolationScope,
} from '../src/scopes';

function newStack(): Stack {
  return new Stack(new App(), 'TestStack');
}

/** Collects every literal string ID in the scope's match and exclude paths. */
function scopeIds(template: Template): string[] {
  const resources = template.findResources('AWS::EC2::NetworkInsightsAccessScope');
  const ids: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, c] of Object.entries(v)) {
        if (k === 'Resources' && Array.isArray(c)) ids.push(...(c as string[]));
        else walk(c);
      }
    }
  };
  for (const r of Object.values(resources)) {
    walk((r as { Properties: unknown }).Properties);
  }
  return ids;
}

const NLB_ARN = 'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/net/web/0123456789abcdef';
const GROUP_ARN = 'arn:aws:resource-groups:us-east-1:111122223333:group/restricted';

const builders: Record<string, (s: Stack, id: string) => GuardrailScope> = {
  'internet-ingress': (s, id) =>
    new InternetIngressScope(s, id, { loadBalancerSubnets: ['subnet-lb1', 'subnet-lb2'], destinationVpcs: ['vpc-1'] }),
  'prod-dev-segmentation': (s, id) => new ProdDevSegmentationScope(s, id, { prodVpc: 'vpc-prod', devVpc: 'vpc-dev' }),
  'tgw-spoke-isolation': (s, id) =>
    new TgwSpokeIsolationScope(s, id, { transitGateway: 'tgw-1', isolatedSpokeVpcs: ['vpc-a', 'vpc-b', 'vpc-c'] }),
  'egress-bypass': (s, id) => new EgressBypassScope(s, id, { workloadSources: ['subnet-w'], inspectionPoints: ['nat-1'] }),
  'database-access': (s, id) =>
    new DatabaseAccessScope(s, id, {
      databaseSubnets: ['subnet-db'],
      appTierSubnets: ['subnet-app'],
      appTierSecurityGroups: ['sg-app'],
      databasePort: 5432,
    }),
  'internet-management-ports': (s, id) => new InternetManagementPortsScope(s, id, { destinationVpcs: ['vpc-1'] }),
  'ingress-inspection': (s, id) =>
    new IngressInspectionScope(s, id, { protectedSources: ['subnet-app'], inspectionPoints: [NLB_ARN] }),
  'restricted-tier': (s, id) =>
    new RestrictedTierScope(s, id, { restrictedResourceGroupArn: GROUP_ARN, allowedSources: ['sg-app'] }),
};

const expectedIds: Record<string, string[]> = {
  'internet-ingress': ['subnet-lb1', 'subnet-lb2', 'vpc-1'],
  'prod-dev-segmentation': ['vpc-prod', 'vpc-dev'],
  'tgw-spoke-isolation': ['vpc-a', 'vpc-b', 'vpc-c'],
  'egress-bypass': ['subnet-w', 'nat-1'],
  'database-access': ['subnet-db', 'subnet-app', 'sg-app'],
  'internet-management-ports': ['vpc-1'],
  'ingress-inspection': ['subnet-app', NLB_ARN],
  'restricted-tier': [GROUP_ARN, 'sg-app'],
};

describe('Scope_Library', () => {
  test('registers exactly eight scopes, one per construct', () => {
    expect(SCOPE_REGISTRY.map((s) => s.scopeId).sort()).toEqual(Object.keys(builders).sort());
  });

  test.each(Object.keys(builders))('%s synthesizes exactly one access scope using only supplied IDs', (scopeId) => {
    const stack = newStack();
    builders[scopeId](stack, 'Guardrail');
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::EC2::NetworkInsightsAccessScope', 1);
    const ids = scopeIds(template);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids)).toEqual(new Set(expectedIds[scopeId]));
    expect(Object.keys(template.toJSON().Outputs ?? {})).toHaveLength(1);
  });

  test('stack output names are unique per instance and stable across syntheses', () => {
    const outputs = () => {
      const stack = newStack();
      for (const [scopeId, build] of Object.entries(builders)) {
        build(stack, `${scopeId}-one`);
        build(stack, `${scopeId}-two`);
      }
      return Object.keys(Template.fromStack(stack).toJSON().Outputs);
    };
    const first = outputs();
    expect(first).toHaveLength(16);
    expect(new Set(first).size).toBe(16);
    expect(outputs()).toEqual(first);
  });

  test('outputKey matches the synthesized output logical ID', () => {
    const stack = newStack();
    const scope = builders['prod-dev-segmentation'](stack, 'Seg');
    expect(Template.fromStack(stack).toJSON().Outputs[scope.outputKey]).toBeDefined();
  });

  test('segmentation matches prod -> dev only, with no exclusions', () => {
    const stack = newStack();
    builders['prod-dev-segmentation'](stack, 'Seg');
    const props = Object.values(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope'))[0]
      .Properties;
    expect(props.MatchPaths).toEqual([
      { Source: { ResourceStatement: { Resources: ['vpc-prod'] } }, Destination: { ResourceStatement: { Resources: ['vpc-dev'] } } },
    ]);
    expect(props.ExcludePaths).toBeUndefined();
  });

  test('spoke isolation matches every ordered pair of distinct spokes', () => {
    const stack = newStack();
    builders['tgw-spoke-isolation'](stack, 'Spokes');
    const props = Object.values(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope'))[0]
      .Properties;
    const pairs = props.MatchPaths.map(
      (p: { Source: { ResourceStatement: { Resources: string[] } }; Destination: { ResourceStatement: { Resources: string[] } } }) =>
        `${p.Source.ResourceStatement.Resources[0]}>${p.Destination.ResourceStatement.Resources[0]}`,
    );
    expect(pairs.sort()).toEqual(['vpc-a>vpc-b', 'vpc-a>vpc-c', 'vpc-b>vpc-a', 'vpc-b>vpc-c', 'vpc-c>vpc-a', 'vpc-c>vpc-b']);
  });

  test('database scope filters on TCP and the database port', () => {
    const stack = newStack();
    builders['database-access'](stack, 'Db');
    const props = Object.values(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope'))[0]
      .Properties;
    expect(props.MatchPaths[0].Destination.PacketHeaderStatement).toEqual({ Protocols: ['tcp'], DestinationPorts: ['5432'] });
    expect(props.ExcludePaths[0].Source.ResourceStatement.Resources).toEqual(['subnet-app', 'sg-app']);
  });

  test('egress scope excludes paths through the inspection point', () => {
    const stack = newStack();
    builders['egress-bypass'](stack, 'Egress');
    const props = Object.values(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope'))[0]
      .Properties;
    expect(props.ExcludePaths[0].ThroughResources).toEqual([{ ResourceStatement: { Resources: ['nat-1'] } }]);
    expect(props.MatchPaths[0].Destination).toEqual({ ResourceStatement: { ResourceTypes: ['AWS::EC2::InternetGateway'] } });
  });

  const propsOf = (stack: Stack) =>
    Object.values(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope'))[0].Properties;

  test('management ports scope matches TCP 22 and 3389 from any internet gateway by default', () => {
    const stack = newStack();
    new InternetManagementPortsScope(stack, 'Mgmt');
    const props = propsOf(stack);
    expect(props.MatchPaths).toEqual([
      {
        Source: { ResourceStatement: { ResourceTypes: ['AWS::EC2::InternetGateway'] } },
        Destination: { PacketHeaderStatement: { Protocols: ['tcp'], DestinationPorts: ['22', '3389'] } },
      },
    ]);
    expect(props.ExcludePaths).toBeUndefined();
  });

  test('ingress inspection scope excludes paths through the inspection points', () => {
    const stack = newStack();
    builders['ingress-inspection'](stack, 'Inspect');
    const props = propsOf(stack);
    expect(props.MatchPaths[0].Destination).toEqual({ ResourceStatement: { Resources: ['subnet-app'] } });
    expect(props.ExcludePaths[0].ThroughResources).toEqual([{ ResourceStatement: { Resources: [NLB_ARN] } }]);
  });

  test('restricted tier scope can create a tag-based resource group and target it', () => {
    const stack = newStack();
    new RestrictedTierScope(stack, 'Restricted', {
      restrictedTag: { key: 'DataClass', value: 'restricted' },
      allowedSources: ['sg-app'],
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::ResourceGroups::Group', {
      ResourceQuery: {
        Type: 'TAG_FILTERS_1_0',
        Query: { ResourceTypeFilters: ['AWS::AllSupported'], TagFilters: [{ Key: 'DataClass', Values: ['restricted'] }] },
      },
    });
    const groupId = Object.keys(template.findResources('AWS::ResourceGroups::Group'))[0];
    const props = propsOf(stack);
    expect(props.MatchPaths[0].Destination.ResourceStatement.Resources).toEqual([{ 'Fn::GetAtt': [groupId, 'Arn'] }]);
    expect(props.ExcludePaths[0].Source.ResourceStatement.Resources).toEqual(['sg-app']);
  });

  describe('parameter validation', () => {
    const cases: [string, () => void, RegExp][] = [
      ['ingress missing subnets', () => new InternetIngressScope(newStack(), 'I', {} as never), /InternetIngressScope 'I'.*'loadBalancerSubnets' is missing/],
      ['ingress empty subnets', () => new InternetIngressScope(newStack(), 'I', { loadBalancerSubnets: [] }), /'loadBalancerSubnets' is empty/],
      ['ingress empty-string subnet', () => new InternetIngressScope(newStack(), 'I', { loadBalancerSubnets: [''] }), /'loadBalancerSubnets' element 0/],
      ['ingress empty destination vpcs', () => new InternetIngressScope(newStack(), 'I', { loadBalancerSubnets: ['s'], destinationVpcs: [] }), /'destinationVpcs' is empty/],
      ['segmentation null prod', () => new ProdDevSegmentationScope(newStack(), 'S', { prodVpc: null as never, devVpc: 'v' }), /ProdDevSegmentationScope 'S'.*'prodVpc' is missing/],
      ['segmentation empty dev', () => new ProdDevSegmentationScope(newStack(), 'S', { prodVpc: 'v', devVpc: '' }), /'devVpc' is empty/],
      ['segmentation same vpc', () => new ProdDevSegmentationScope(newStack(), 'S', { prodVpc: 'vpc-1', devVpc: 'vpc-1' }), /must be different VPCs/],
      ['spoke missing tgw', () => new TgwSpokeIsolationScope(newStack(), 'T', { isolatedSpokeVpcs: ['a', 'b'] } as never), /'transitGateway' is missing/],
      ['spoke one vpc', () => new TgwSpokeIsolationScope(newStack(), 'T', { transitGateway: 't', isolatedSpokeVpcs: ['a'] }), /'isolatedSpokeVpcs' must contain at least 2/],
      ['spoke duplicate', () => new TgwSpokeIsolationScope(newStack(), 'T', { transitGateway: 't', isolatedSpokeVpcs: ['a', 'b', 'a'] }), /'isolatedSpokeVpcs' must list different VPCs/],
      ['spoke too many', () => new TgwSpokeIsolationScope(newStack(), 'T', { transitGateway: 't', isolatedSpokeVpcs: Array.from({ length: 21 }, (_, i) => `v${i}`) }), /at most 20/],
      ['egress missing inspection', () => new EgressBypassScope(newStack(), 'E', { workloadSources: ['s'] } as never), /'inspectionPoints' is missing/],
      ['db missing app tier', () => new DatabaseAccessScope(newStack(), 'D', { databaseSubnets: ['s'], databasePort: 1 }), /'appTierSubnets' or 'appTierSecurityGroups'/],
      ['db missing port', () => new DatabaseAccessScope(newStack(), 'D', { databaseSubnets: ['s'], appTierSubnets: ['a'] } as never), /'databasePort' is missing/],
      ['db port zero', () => new DatabaseAccessScope(newStack(), 'D', { databaseSubnets: ['s'], appTierSubnets: ['a'], databasePort: 0 }), /'databasePort'.*\(got 0\)/],
      ['db port too big', () => new DatabaseAccessScope(newStack(), 'D', { databaseSubnets: ['s'], appTierSubnets: ['a'], databasePort: 65536 }), /'databasePort'.*\(got 65536\)/],
      ['db port fractional', () => new DatabaseAccessScope(newStack(), 'D', { databaseSubnets: ['s'], appTierSubnets: ['a'], databasePort: 54.32 }), /'databasePort'.*\(got 54.32\)/],
      ['management ports empty', () => new InternetManagementPortsScope(newStack(), 'M', { ports: [] }), /InternetManagementPortsScope 'M'.*'ports' must list at least one port/],
      ['management port out of range', () => new InternetManagementPortsScope(newStack(), 'M', { ports: [22, 70000] }), /'ports' must contain integers from 1 to 65535 \(got 70000\)/],
      ['management empty vpcs', () => new InternetManagementPortsScope(newStack(), 'M', { destinationVpcs: [] }), /'destinationVpcs' is empty/],
      ['inspection missing points', () => new IngressInspectionScope(newStack(), 'N', { protectedSources: ['s'] } as never), /IngressInspectionScope 'N'.*'inspectionPoints' is missing/],
      ['inspection empty sources', () => new IngressInspectionScope(newStack(), 'N', { protectedSources: [], inspectionPoints: ['a'] }), /'protectedSources' is empty/],
      ['restricted neither tag nor group', () => new RestrictedTierScope(newStack(), 'R', { allowedSources: ['sg'] }), /RestrictedTierScope 'R'.*exactly one of parameter 'restrictedTag' or 'restrictedResourceGroupArn'/],
      ['restricted both tag and group', () => new RestrictedTierScope(newStack(), 'R', { restrictedTag: { key: 'k', value: 'v' }, restrictedResourceGroupArn: 'arn', allowedSources: ['sg'] }), /exactly one of/],
      ['restricted empty tag value', () => new RestrictedTierScope(newStack(), 'R', { restrictedTag: { key: 'k', value: '' }, allowedSources: ['sg'] }), /'restrictedTag.value' is empty/],
      ['restricted missing sources', () => new RestrictedTierScope(newStack(), 'R', { restrictedResourceGroupArn: 'arn' } as never), /'allowedSources' is missing/],
    ];
    test.each(cases)('%s', (_name, fn, message) => {
      expect(fn).toThrow(message);
    });

    test('a failing construct prevents synthesis of the stack', () => {
      const app = new App();
      const stack = new Stack(app, 'Broken');
      expect(() => new ProdDevSegmentationScope(stack, 'S', { prodVpc: 'vpc-1', devVpc: 'vpc-1' })).toThrow();
      // The construct threw before creating its resource, so nothing is emitted for it.
      expect(Template.fromStack(stack).findResources('AWS::EC2::NetworkInsightsAccessScope')).toEqual({});
    });

    test('same-VPC detection works for CDK tokens', () => {
      const stack = newStack();
      const vpc = new CfnVPC(stack, 'Vpc', { cidrBlock: '10.0.0.0/16' });
      expect(() => new ProdDevSegmentationScope(stack, 'S', { prodVpc: vpc.ref, devVpc: vpc.ref })).toThrow(/different VPCs/);
    });
  });
});
