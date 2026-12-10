import {
  cidrsOverlap,
  diffFixtureTemplates,
  findCidrOverlaps,
  internetGatewayRouteIds,
  openIngressRuleIds,
  parseCidr,
} from '../src/runner/template-checks';

const base = {
  Resources: {
    Vpc: { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } },
    Assoc: { Type: 'AWS::EC2::TransitGatewayRouteTableAssociation', Properties: { TransitGatewayRouteTableId: { Ref: 'A' } } },
  },
  Outputs: { ScopeId: { Value: 'x' } },
};

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

describe('template diff check', () => {
  test('attributes differences to planted logical IDs', () => {
    const broken = clone(base);
    broken.Resources.Assoc.Properties.TransitGatewayRouteTableId = { Ref: 'B' };
    (broken.Outputs as Record<string, unknown>).Assoc = { Value: 'y' };
    expect(diffFixtureTemplates(base, broken, ['Assoc'])).toEqual({ attributed: ["resource 'Assoc' modified"], unattributed: [] });
  });

  test('reports unattributed added, removed, and modified resources', () => {
    const broken = clone(base) as typeof base & { Resources: Record<string, unknown> };
    broken.Resources.Vpc.Properties.CidrBlock = '10.9.0.0/16';
    delete (broken.Resources as Record<string, unknown>).Assoc;
    (broken.Resources as Record<string, unknown>).Extra = { Type: 'AWS::EC2::Route' };
    const diff = diffFixtureTemplates(base, broken, ['Other']);
    expect(diff.attributed).toEqual([]);
    expect(diff.unattributed.sort()).toEqual(["resource 'Assoc' removed", "resource 'Extra' added", "resource 'Vpc' modified"]);
  });

  test('ignores CDK path metadata but not other sections', () => {
    const c = clone(base) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const b = clone(base) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    c.Resources.Vpc.Metadata = { 'aws:cdk:path': 'StackA/Vpc' };
    b.Resources.Vpc.Metadata = { 'aws:cdk:path': 'StackB/Vpc' };
    b.Mappings = { M: { k: { v: '1' } } };
    expect(diffFixtureTemplates(c, b, [])).toEqual({ attributed: [], unattributed: ["section 'Mappings' differs"] });
  });

  test('reports non-planted output differences', () => {
    const b = clone(base);
    b.Outputs.ScopeId.Value = 'changed';
    expect(diffFixtureTemplates(base, b, []).unattributed).toEqual(["output 'ScopeId' modified"]);
  });
});

describe('CIDR overlap check', () => {
  test('parses CIDRs into ranges', () => {
    expect(parseCidr('10.0.0.0/16')).toEqual([167772160, 167837695]);
    expect(() => parseCidr('10.0.0.0/33')).toThrow();
    expect(() => parseCidr('nope')).toThrow();
  });

  test('detects overlap and adjacency correctly', () => {
    expect(cidrsOverlap('10.0.0.0/16', '10.0.128.0/17')).toBe(true);
    expect(cidrsOverlap('10.0.0.0/16', '10.1.0.0/16')).toBe(false);
    expect(cidrsOverlap('10.0.0.0/8', '10.200.0.0/16')).toBe(true);
  });

  test('names both stacks and both ranges', () => {
    const problems = findCidrOverlaps([
      { stackName: 'StackA', cidrs: { Vpc: '10.0.0.0/16' } },
      { stackName: 'StackB', cidrs: { Prod: '10.1.0.0/16', Dev: '10.0.4.0/24' } },
    ]);
    expect(problems).toEqual([
      "Fixture_Stacks 'StackA' (Vpc 10.0.0.0/16) and 'StackB' (Dev 10.0.4.0/24) have overlapping VPC CIDR ranges",
    ]);
  });
});

describe('internet exposure checks', () => {
  test('finds open ingress rules, inline and standalone', () => {
    const t = {
      Resources: {
        Open: { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { CidrIp: '0.0.0.0/0' } },
        Open6: { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { CidrIpv6: '::/0' } },
        Closed: { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { CidrIp: '10.0.0.0/16' } },
        Inline: { Type: 'AWS::EC2::SecurityGroup', Properties: { SecurityGroupIngress: [{ CidrIp: '0.0.0.0/0' }] } },
      },
    };
    expect(openIngressRuleIds(t).sort()).toEqual(['Inline', 'Open', 'Open6']);
  });

  test('finds routes that target an internet gateway', () => {
    const t = {
      Resources: {
        Igw: { Type: 'AWS::EC2::InternetGateway' },
        ToIgw: { Type: 'AWS::EC2::Route', Properties: { GatewayId: { Ref: 'Igw' } } },
        Literal: { Type: 'AWS::EC2::Route', Properties: { GatewayId: 'igw-123' } },
        ToNat: { Type: 'AWS::EC2::Route', Properties: { NatGatewayId: { Ref: 'Nat' } } },
      },
    };
    expect(internetGatewayRouteIds(t).sort()).toEqual(['Literal', 'ToIgw']);
  });
});
