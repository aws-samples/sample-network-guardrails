import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { CREATE_SPECS, CiRoleStack, createTier } from '../src/ci/ci-role-stack';
import { addNagChecks } from '../src/nag';

function synth(props: Partial<ConstructorParameters<typeof CiRoleStack>[2]> = {}) {
  const app = new App();
  const stack = new CiRoleStack(app, 'Ci', { githubOwner: 'example-org', githubRepo: 'sample-network-guardrails-test', ...props });
  return Template.fromStack(stack).toJSON();
}

function role(t: ReturnType<typeof synth>) {
  return Object.values<{ Type: string; Properties: Record<string, any> }>(t.Resources).find((r) => r.Type === 'AWS::IAM::Role')!; // eslint-disable-line @typescript-eslint/no-explicit-any
}

type Statement = {
  Sid: string;
  Effect: string;
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, string | string[]>>;
};
/** Every statement the role gets, from its inline policy and its managed policy. */
function statements(t: ReturnType<typeof synth>): Statement[] {
  return Object.values<{ Type: string; Properties: Record<string, any> }>(t.Resources) // eslint-disable-line @typescript-eslint/no-explicit-any
    .filter((r) => r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
    .flatMap((r) => r.Properties.PolicyDocument.Statement as Statement[]);
}
describe('CI_Role', () => {
  test('trust policy accepts only GitHub OIDC tokens for this repo\'s pull requests and default branch', () => {
    const trust = role(synth()).Properties.AssumeRolePolicyDocument.Statement[0];
    expect(trust.Action).toBe('sts:AssumeRoleWithWebIdentity');
    expect(trust.Condition).toEqual({
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': [
          'repo:example-org/sample-network-guardrails-test:pull_request',
          'repo:example-org/sample-network-guardrails-test:ref:refs/heads/main',
        ],
      },
    });
    expect(JSON.stringify(trust)).not.toContain('*');
  });

  test('max session duration defaults to 3 hours and is bounded by 4 hours', () => {
    expect(role(synth()).Properties.MaxSessionDuration).toBe(10800);
    expect(role(synth({ maxSessionDurationSeconds: 14400 })).Properties.MaxSessionDuration).toBe(14400);
    expect(() => synth({ maxSessionDurationSeconds: 14401 })).toThrow(/3600 to 14400/);
    expect(() => synth({ maxSessionDurationSeconds: 1800 })).toThrow(/3600 to 14400/);
  });

  test('rejects wildcard repository names', () => {
    expect(() => synth({ githubRepo: '*' })).toThrow(/without wildcards/);
    expect(() => synth({ defaultBranch: 'feature/*' })).toThrow(/without wildcards/);
  });

  test('permissions policy contains no wildcard actions', () => {
    for (const s of statements(synth())) {
      for (const action of ([] as string[]).concat(s.Action)) {
        expect(action).not.toBe('*');
        expect(action).not.toMatch(/:\*$/);
        expect(action).not.toContain('*');
      }
    }
  });

  test('mutating statements are restricted by the Fixture_Tag', () => {
    const byId = Object.fromEntries(statements(synth()).map((s) => [s.Sid, s]));
    for (const sid of ['CreateFixtureStacks', 'CreateTaggedFixtureResourcesTier1', 'CreateTaggedFixtureResourcesTier2', 'CreateTaggedFixtureResourcesTier3']) {
      expect(byId[sid].Condition).toEqual({ StringLike: { 'aws:RequestTag/GuardrailFixture': 'sample-network-guardrails-test:*' } });
    }
    for (const sid of ['ManageTaggedFixtureStacks', 'ModifyTaggedFixtureResources', 'LaunchIntoTaggedNetwork', 'UseTaggedFixtureResources']) {
      expect(byId[sid].Condition).toEqual({ StringLike: { 'aws:ResourceTag/GuardrailFixture': 'sample-network-guardrails-test:*' } });
    }
    // Instances must be tagged AND nano: code in a pull request cannot launch larger instances.
    expect(byId.LaunchTaggedEndpointInstances.Condition).toEqual({
      StringLike: { 'aws:RequestTag/GuardrailFixture': 'sample-network-guardrails-test:*' },
      StringEquals: { 'ec2:InstanceType': ['t3.nano'] },
    });
    expect(byId.LaunchTaggedEndpointInstances.Resource).toEqual({
      'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ec2:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':instance/*']],
    });
    expect(byId.CreateTaggedEndpointVolumes.Condition).toEqual({
      StringLike: { 'aws:RequestTag/GuardrailFixture': 'sample-network-guardrails-test:*' },
    });
    expect(byId.LaunchFromAmazonImages.Condition).toEqual({ StringEquals: { 'ec2:Owner': 'amazon' } });
    // Every RunInstances statement is conditioned; none is unconditional.
    const runInstances = statements(synth()).filter((s) => ([] as string[]).concat(s.Action).includes('ec2:RunInstances'));
    expect(runInstances).toHaveLength(4);
    expect(runInstances.every((s) => s.Condition !== undefined)).toBe(true);
    expect(JSON.stringify(byId.ResolveAmazonLinuxAmi)).toContain('parameter/aws/service/ami-amazon-linux-latest/*');
    expect(byId.TagOnCreate.Condition).toHaveProperty('StringEquals.ec2:CreateAction');
    const readActions = ([] as string[]).concat(byId.ReadNetwork.Action);
    expect(readActions.every((a) => /:(Describe|Get|List|Search|CreateQuery)/.test(a))).toBe(true);
  });

  test('load balancer and resource group permissions are tag-scoped', () => {
    const byId = Object.fromEntries(statements(synth()).map((s) => [s.Sid, s]));
    const request = { StringLike: { 'aws:RequestTag/GuardrailFixture': 'sample-network-guardrails-test:*' } };
    const resource = { StringLike: { 'aws:ResourceTag/GuardrailFixture': 'sample-network-guardrails-test:*' } };
    expect(byId.CreateTaggedLoadBalancing.Condition).toEqual(request);
    expect(byId.ModifyTaggedLoadBalancing.Condition).toEqual(resource);
    expect(byId.CreateTaggedResourceGroups.Condition).toEqual(request);
    expect(byId.ModifyTaggedResourceGroups.Condition).toEqual(resource);
    expect(byId.TagLoadBalancingOnCreate.Condition).toHaveProperty('StringEquals.elasticloadbalancing:CreateAction');
    expect(byId.CreateLoadBalancingServiceLinkedRole.Condition).toEqual({
      StringEquals: { 'iam:AWSServiceName': 'elasticloadbalancing.amazonaws.com' },
    });
    expect(JSON.stringify(byId.CreateLoadBalancingServiceLinkedRole.Resource)).toContain(
      'role/aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing',
    );
  });

  test('can reuse an existing OIDC provider', () => {
    const t = synth({ existingOidcProviderArn: 'arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com' });
    expect(Object.values<{ Type: string }>(t.Resources).some((r) => r.Type === 'AWS::IAM::OIDCProvider')).toBe(false);
  });
});

describe('CI_Role cdk-nag', () => {
  function nagSynth(extra?: (stack: CiRoleStack) => void): void {
    const app = new App();
    addNagChecks(app);
    const stack = new CiRoleStack(app, 'Ci', { githubOwner: 'example-org', githubRepo: 'sample-network-guardrails-test' });
    extra?.(stack);
    app.synth();
  }
  test('passes the AWS Solutions checks, with or without an existing OIDC provider', () => {
    expect(() => nagSynth()).not.toThrow();
    const app = new App();
    addNagChecks(app);
    new CiRoleStack(app, 'Ci', {
      githubOwner: 'example-org',
      githubRepo: 'sample-network-guardrails-test',
      existingOidcProviderArn: 'arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com',
    });
    expect(() => app.synth()).not.toThrow();
  });
  test('a new wildcard resource that is not acknowledged fails synthesis (AwsSolutions-IAM5)', () => {
    const quiet = [jest.spyOn(console, 'error'), jest.spyOn(console, 'log')].map((s) => s.mockImplementation(() => undefined));
    try {
      expect(() =>
        nagSynth((stack) =>
          stack.role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['arn:aws:s3:::example/*'] })),
        ),
      ).toThrow(/AwsSolutions-IAM5\[Resource::arn:aws:s3:::example\/\*\]/);
    } finally {
      quiet.forEach((s) => s.mockRestore());
    }
  });
});

const TAG_KEY = 'GuardrailFixture';
const TAG_VALUE = 'sample-network-guardrails-test:run-1';
const ARN_PREFIX = 'arn:aws:ec2:us-east-1:111122223333:';

/** Flattens a CloudFormation `Fn::Join` of literals and pseudo-parameters into a string. */
function resolveArn(value: unknown, pseudo: Record<string, string>): string {
  if (typeof value === 'string') return value;
  const v = value as { 'Fn::Join'?: [string, unknown[]]; Ref?: string };
  if (v.Ref !== undefined) return pseudo[v.Ref];
  return v['Fn::Join']![1].map((part) => resolveArn(part, pseudo)).join(v['Fn::Join']![0]);
}
const PSEUDO = { 'AWS::Partition': 'aws', 'AWS::Region': 'us-east-1', 'AWS::AccountId': '111122223333' };
const asArray = <T,>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

interface CallResource {
  readonly arn: string;
  /** Tags the resource already has. Leave it out for a resource the call creates. */
  readonly tags?: Record<string, string>;
}

/**
 * A small model of how IAM evaluates one API call against the role's Allow statements. EC2
 * authorizes every resource the call names, so each needs an Allow statement that matches its
 * ARN and whose conditions hold. `aws:RequestTag` comes from the request and is the same for
 * every resource; `aws:ResourceTag` comes from the one resource. It supports only the
 * `StringLike` conditions the create statements use, and throws on anything else.
 */
function callAllowed(
  stmts: Statement[],
  action: string,
  resources: CallResource[],
  requestTags: Record<string, string>,
): boolean {
  return resources.every((resource) =>
    stmts.some((s) => {
      if (s.Effect !== 'Allow' || !asArray(s.Action).includes(action)) return false;
      if (!asArray(s.Resource).some((r) => glob(resolveArn(r, PSEUDO)).test(resource.arn))) return false;
      return Object.entries(s.Condition ?? {}).every(([operator, keys]) => {
        if (operator !== 'StringLike') throw new Error(`Unsupported condition operator ${operator} on ${s.Sid}`);
        return Object.entries(keys).every(([key, patterns]) => {
          const [, kind, tag] = /^aws:(RequestTag|ResourceTag)\/(.+)$/.exec(key) ?? [];
          if (!kind) throw new Error(`Unsupported condition key ${key} on ${s.Sid}`);
          const actual = kind === 'RequestTag' ? requestTags[tag] : resource.tags?.[tag];
          return actual !== undefined && asArray(patterns).some((p) => glob(p).test(actual));
        });
      });
    }),
  );
}

describe('CI_Role create actions', () => {
  const stmts = statements(synth());
  const tagged = { [TAG_KEY]: TAG_VALUE };
  const newResource = (type: string): CallResource => ({ arn: `${ARN_PREFIX}${type}/new-1` });
  const existing = (type: string, tags: Record<string, string> = tagged): CallResource => ({ arn: `${ARN_PREFIX}${type}/existing-1`, tags });
  const callFor = (spec: (typeof CREATE_SPECS)[number], untagged?: string): CallResource[] => [
    newResource(spec.creates),
    ...spec.within.map((type) => existing(type, type === untagged ? {} : tagged)),
  ];

  test.each(CREATE_SPECS.map((s) => [s.action, s] as const))('%s works only inside resources that carry the Fixture_Tag', (_action, spec) => {
    // The new resource is tagged and every existing resource it acts in or on is tagged.
    expect(callAllowed(stmts, spec.action, callFor(spec), tagged)).toBe(true);
    // The request is not tagged.
    expect(callAllowed(stmts, spec.action, callFor(spec), {})).toBe(false);
    // The request is tagged, but one existing resource is not part of the sample.
    for (const type of spec.within) {
      expect(callAllowed(stmts, spec.action, callFor(spec, type), tagged)).toBe(false);
    }
  });

  test('CreateSubnet succeeds in a tagged VPC and is denied in an untagged one', () => {
    const subnet = newResource('subnet');
    expect(callAllowed(stmts, 'ec2:CreateSubnet', [subnet, existing('vpc')], tagged)).toBe(true);
    expect(callAllowed(stmts, 'ec2:CreateSubnet', [subnet, existing('vpc', {})], tagged)).toBe(false);
    expect(callAllowed(stmts, 'ec2:CreateSubnet', [subnet, existing('vpc', { Name: 'someone-elses-vpc' })], tagged)).toBe(false);
  });

  test('a tagged Transit Gateway attachment cannot reach a VPC, subnet, or Transit Gateway outside the sample', () => {
    const attachment = newResource('transit-gateway-attachment');
    const call = (untagged?: string) => [
      attachment,
      ...['transit-gateway', 'vpc', 'subnet'].map((type) => existing(type, type === untagged ? {} : tagged)),
    ];
    expect(callAllowed(stmts, 'ec2:CreateTransitGatewayVpcAttachment', call(), tagged)).toBe(true);
    for (const type of ['transit-gateway', 'vpc', 'subnet']) {
      expect(callAllowed(stmts, 'ec2:CreateTransitGatewayVpcAttachment', call(type), tagged)).toBe(false);
    }
  });

  test('no create action is allowed on Resource "*"', () => {
    for (const s of stmts.filter((x) => asArray(x.Action).some((a) => CREATE_SPECS.some((spec) => spec.action === a)))) {
      for (const r of asArray(s.Resource)) {
        expect(resolveArn(r, PSEUDO)).toMatch(/^arn:aws:ec2:us-east-1:111122223333:[a-z-]+\/\*$/);
      }
    }
  });

  test('no statement lists a resource type that one of its own create actions acts in or on, unless it needs the resource tag', () => {
    const typeOf = (r: unknown) => resolveArn(r, PSEUDO).split(':').pop()!.split('/')[0];
    for (const s of stmts) {
      const requestTagged = JSON.stringify(s.Condition ?? {}).includes('aws:RequestTag');
      if (!requestTagged) continue;
      const listed = asArray(s.Resource).map(typeOf);
      for (const spec of CREATE_SPECS.filter((c) => asArray(s.Action).includes(c.action))) {
        for (const type of spec.within) {
          expect({ statement: s.Sid, action: spec.action, listedExistingType: listed.includes(type) ? type : undefined }).toEqual({
            statement: s.Sid,
            action: spec.action,
            listedExistingType: undefined,
          });
        }
      }
    }
  });

  test('tiers put every action above the resources it acts in or on', () => {
    expect(Object.fromEntries(CREATE_SPECS.map((s) => [s.creates, createTier(s)]))).toMatchObject({
      vpc: 0,
      subnet: 1,
      natgateway: 2,
      'transit-gateway-attachment': 2,
    });
  });

  test('the resolved policies stay under the IAM size limits, even with the longest partition and Region names', () => {
    const t = synth();
    const size = (resource: { Properties: Record<string, any> }) => // eslint-disable-line @typescript-eslint/no-explicit-any
      JSON.stringify(
        JSON.parse(JSON.stringify(resource.Properties.PolicyDocument), (_k, v) =>
          v && typeof v === 'object' && 'Fn::Join' in v
            ? resolveArn(v, { 'AWS::Partition': 'aws-us-gov', 'AWS::Region': 'ap-southeast-4', 'AWS::AccountId': '111122223333' })
            : v,
        ),
      ).length;
    const resources = Object.values<{ Type: string; Properties: Record<string, any> }>(t.Resources); // eslint-disable-line @typescript-eslint/no-explicit-any
    const inline = resources.filter((r) => r.Type === 'AWS::IAM::Policy').reduce((n, r) => n + size(r), 0);
    expect(inline).toBeLessThanOrEqual(10240);
    for (const r of resources.filter((x) => x.Type === 'AWS::IAM::ManagedPolicy')) {
      expect(size(r)).toBeLessThanOrEqual(6144);
    }
  });
});
