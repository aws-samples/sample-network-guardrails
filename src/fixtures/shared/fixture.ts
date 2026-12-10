import {
  App,
  Aws,
  BootstraplessSynthesizer,
  CfnMapping,
  CfnOutput,
  CfnResource,
  Stack,
  TagManager,
  Tags,
  Token,
} from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { FIXTURE_TAG_KEY, fixtureTagValue } from '../../constants';
import { acknowledgeNagRule, addNagChecks } from '../../nag';
import { GuardrailScope } from '../../scopes/shared';

export type FixtureVariant = 'compliant' | 'broken';

/** True for resources that carry tags through either CDK tagging interface. */
function isTaggableResource(r: CfnResource): boolean {
  return TagManager.isTaggable(r) || TagManager.isTaggableV2(r);
}

/** Name of the CloudFormation mapping that holds every fixture VPC CIDR. */
export const CIDR_MAPPING_ID = 'FixtureCidrs';

/** Context passed to a fixture builder. */
export interface FixtureBuildContext {
  readonly stack: Stack;
  readonly variant: FixtureVariant;
  /**
   * Returns a token for the CIDR assigned to `key` for this stack. CIDRs live in
   * a mapping keyed by stack name, so compliant and broken templates stay
   * byte-identical while each deployed stack gets its own non-overlapping range.
   */
  cidr(key: string): string;
}

/** Result returned by a fixture builder. */
export interface FixtureBuildResult {
  /** The Scope_Library construct bound to this fixture's resources. */
  readonly scope: GuardrailScope;
  /**
   * Planted_Violation logical ID to the value of its stack output (the AWS
   * resource ID a broken-fixture finding must traverse). Must be empty for the
   * compliant variant.
   */
  readonly plantedViolations: Record<string, string>;
}

/** Definition of one Fixture_Pair. */
export interface FixtureDefinition {
  /** Scope_Library identifier this pair exercises. */
  readonly scopeId: string;
  /** VPC CIDRs keyed by variant, then by mapping key (alphanumeric). */
  readonly cidrs: Record<FixtureVariant, Record<string, string>>;
  /**
   * Logical IDs of security group ingress resources that are allowed to accept
   * 0.0.0.0/0 or ::/0, because the scope under test needs an internet path.
   */
  readonly internetIngressRuleIds?: readonly string[];
  /** Logical IDs of routes that are allowed to target an internet gateway. */
  readonly internetGatewayRouteIds?: readonly string[];
  /** Builds the fixture resources into the stack. */
  build(ctx: FixtureBuildContext): FixtureBuildResult;
}

/** A synthesized Fixture_Stack. */
export interface SynthesizedFixtureStack {
  readonly stackName: string;
  readonly variant: FixtureVariant;
  readonly scopeId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly template: any;
  /** Stack output key that carries the Network Access Scope ID. */
  readonly scopeOutputKey: string;
  /** The scope's Name tag once deployed, as shown in the Network Access Analyzer console. */
  readonly scopeName: string;
  /** Planted_Violation logical IDs exported as stack outputs. */
  readonly plantedOutputIds: string[];
  /** Logical IDs of every resource whose CloudFormation type supports tags. */
  readonly taggableLogicalIds: string[];
  /** VPC CIDRs assigned to this stack. */
  readonly cidrs: Record<string, string>;
}

export interface FixtureStackNames {
  readonly compliant: string;
  readonly broken: string;
}

/**
 * Synthesizes one Fixture_Stack in its own CDK app, without network calls or
 * AWS credentials. Throws if the definition or its scope construct is invalid.
 */
export function synthesizeFixtureStack(
  definition: FixtureDefinition,
  names: FixtureStackNames,
  variant: FixtureVariant,
  runId: string,
): SynthesizedFixtureStack {
  const stackName = names[variant];
  const app = new App({
    analyticsReporting: false,
    context: { 'aws:cdk:enable-path-metadata': false },
  });
  const stack = new Stack(app, stackName, {
    stackName,
    synthesizer: new BootstraplessSynthesizer(),
    description: `Network guardrail fixture for scope '${definition.scopeId}'`,
  });

  const mapping = new CfnMapping(stack, CIDR_MAPPING_ID, {
    mapping: {
      [names.compliant]: { ...definition.cidrs.compliant },
      [names.broken]: { ...definition.cidrs.broken },
    },
  });

  Tags.of(stack).add(FIXTURE_TAG_KEY, fixtureTagValue(runId));

  const result = definition.build({
    stack,
    variant,
    cidr: (key: string) => {
      if (definition.cidrs[variant][key] === undefined) {
        throw new Error(`Fixture '${definition.scopeId}' has no CIDR assigned for key '${key}'`);
      }
      return mapping.findInMap(Aws.STACK_NAME, key);
    },
  });

  const plantedIds = Object.keys(result.plantedViolations);
  if (variant === 'compliant' && plantedIds.length > 0) {
    throw new Error(`Compliant fixture '${stackName}' must not export Planted_Violation outputs`);
  }
  for (const id of plantedIds) {
    const output = new CfnOutput(stack, `PlantedViolationOutput${id}`, {
      value: result.plantedViolations[id],
      description: `Planted_Violation '${id}'`,
    });
    output.overrideLogicalId(id);
  }

  // Readable console names for every other fixture resource, for example
  // "GuardrailInternetIngressBroken/AppSecurityGroup". The stack name is a
  // CloudFormation reference, so compliant and broken templates stay identical.
  for (const r of stack.node.findAll()) {
    if (r instanceof CfnResource && isTaggableResource(r) && r !== result.scope.accessScope) {
      Tags.of(r).add('Name', `${Aws.STACK_NAME}/${r.node.id}`);
    }
  }

  const taggableLogicalIds = stack.node
    .findAll()
    .filter((c): c is CfnResource => c instanceof CfnResource && isTaggableResource(c))
    .map((r) => stack.resolve(r.logicalId) as string);

  addNagChecks(app);
  acknowledgeFixtureNagRules(stack, definition);
  const assembly = app.synth();
  const template = assembly.getStackByName(stackName).template;

  return {
    stackName,
    variant,
    scopeId: definition.scopeId,
    template,
    scopeOutputKey: result.scope.outputKey,
    scopeName: `guardrail ${definition.scopeId}: ${stackName}/${result.scope.node.id}`,
    plantedOutputIds: plantedIds,
    taggableLogicalIds,
    cidrs: { ...definition.cidrs[variant] },
  };
}
/**
 * Acknowledges the cdk-nag rules that fixtures break on purpose. Fixtures are
 * short-lived test networks in a disposable sandbox account, not workloads.
 * Any other rule, or 0.0.0.0/0 ingress on a rule not listed in
 * `internetIngressRuleIds`, still fails synthesis.
 */
function acknowledgeFixtureNagRules(stack: Stack, definition: FixtureDefinition): void {
  const internetRules = new Set(definition.internetIngressRuleIds ?? []);
  for (const c of stack.node.findAll()) {
    if (c instanceof ec2.CfnVPC) {
      acknowledgeNagRule(
        c,
        'AwsSolutions-VPC7',
        'Fixture VPC exists for one test run in a disposable sandbox account and carries no workload traffic. Network Access Analyzer reads configuration, not flow logs.',
      );
    } else if (c instanceof ec2.CfnInstance) {
      acknowledgeNagRule(
        c,
        'AwsSolutions-EC28',
        'Endpoint instance runs no workload. It exists only to give Network Access Analyzer a network interface to reach and is deleted with the stack.',
      );
      acknowledgeNagRule(
        c,
        'AwsSolutions-EC29',
        'Endpoint instance must be deleted with the stack at the end of every run. Termination protection would block cleanup.',
      );
    } else if (c instanceof elbv2.CfnLoadBalancer) {
      acknowledgeNagRule(
        c,
        'AwsSolutions-ELB2',
        'Fixture load balancer receives no client traffic and is deleted after the run. Access logs would need an S3 bucket that outlives the test.',
      );
    } else if (c instanceof ec2.CfnSecurityGroupIngress) {
      const logicalId = stack.resolve(c.logicalId) as string;
      if (internetRules.has(logicalId)) {
        acknowledgeNagRule(
          c,
          'AwsSolutions-EC23',
          'Deliberate internet ingress: the fixture public entry point or the planted violation the scope must find. Only rules listed in internetIngressRuleIds may allow 0.0.0.0/0.',
        );
      } else if (Token.isUnresolved(c.cidrIp)) {
        acknowledgeNagRule(
          c,
          'AwsSolutions-EC23',
          'Source is another fixture VPC CIDR from the FixtureCidrs mapping. cdk-nag cannot resolve the mapping token, so it cannot see that the range is private.',
        );
      }
    }
  }
}
