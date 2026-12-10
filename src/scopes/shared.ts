import { Aws, CfnOutput, CfnTag, Stack } from 'aws-cdk-lib';
import { CfnNetworkInsightsAccessScope } from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

/** Error thrown when a Scope_Library construct receives an invalid parameter. */
export class ScopeParameterError extends Error {
  constructor(constructName: string, constructId: string, message: string) {
    super(`${constructName} '${constructId}': ${message}`);
    this.name = 'ScopeParameterError';
  }
}

type AccessScopePath = CfnNetworkInsightsAccessScope.AccessScopePathRequestProperty;

/** Validates that a required string parameter is present and non-empty. */
export function requireString(constructName: string, constructId: string, param: string, value: unknown): string {
  if (value === undefined || value === null) {
    throw new ScopeParameterError(constructName, constructId, `required parameter '${param}' is missing`);
  }
  if (typeof value !== 'string') {
    throw new ScopeParameterError(constructName, constructId, `parameter '${param}' must be a string`);
  }
  if (value.trim() === '') {
    throw new ScopeParameterError(constructName, constructId, `required parameter '${param}' is empty`);
  }
  return value;
}

/**
 * Validates that a required list parameter is present, non-empty, within the
 * optional size bounds, and contains only non-empty strings.
 */
export function requireStringList(
  constructName: string,
  constructId: string,
  param: string,
  value: unknown,
  bounds: { min?: number; max?: number } = {},
): string[] {
  if (value === undefined || value === null) {
    throw new ScopeParameterError(constructName, constructId, `required parameter '${param}' is missing`);
  }
  if (!Array.isArray(value)) {
    throw new ScopeParameterError(constructName, constructId, `parameter '${param}' must be a list`);
  }
  if (value.length === 0) {
    throw new ScopeParameterError(constructName, constructId, `required parameter '${param}' is empty`);
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new ScopeParameterError(
        constructName,
        constructId,
        `parameter '${param}' element ${index} is missing or empty`,
      );
    }
  });
  const min = bounds.min ?? 1;
  if (value.length < min) {
    throw new ScopeParameterError(
      constructName,
      constructId,
      `parameter '${param}' must contain at least ${min} entries (got ${value.length})`,
    );
  }
  if (bounds.max !== undefined && value.length > bounds.max) {
    throw new ScopeParameterError(
      constructName,
      constructId,
      `parameter '${param}' must contain at most ${bounds.max} entries (got ${value.length})`,
    );
  }
  return [...value] as string[];
}

/**
 * Returns a canonical string for a parameter value so that two parameters can
 * be compared even when they are CDK tokens (for example `vpc.ref`).
 */
function canonical(scope: Construct, value: string): string {
  return JSON.stringify(Stack.of(scope).resolve(value));
}

/** Throws when two or more values in the list refer to the same resource. */
export function requireDistinct(
  scope: Construct,
  constructName: string,
  constructId: string,
  message: string,
  values: string[],
): void {
  const seen = new Map<string, number>();
  values.forEach((value, index) => {
    const key = canonical(scope, value);
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new ScopeParameterError(
        constructName,
        constructId,
        `${message} (entries ${previous} and ${index} refer to the same VPC)`,
      );
    }
    seen.set(key, index);
  });
}

/** Properties passed by each concrete scope to the shared base construct. */
export interface GuardrailScopeBaseProps {
  /** Registered Scope_Library identifier, for example `prod-dev-segmentation`. */
  readonly scopeKind: string;
  readonly matchPaths: AccessScopePath[];
  readonly excludePaths?: AccessScopePath[];
  readonly extraTags?: CfnTag[];
}

/**
 * Base class for every Scope_Library construct. Each instance creates exactly
 * one `AWS::EC2::NetworkInsightsAccessScope` and one stack output carrying the
 * scope ID. The output logical ID is derived from the construct path, so it is
 * unique within the stack and stable across syntheses.
 */
export abstract class GuardrailScope extends Construct {
  /** The underlying CloudFormation resource. */
  public readonly accessScope: CfnNetworkInsightsAccessScope;
  /** Token that resolves to the Network Access Scope ID at deploy time. */
  public readonly networkAccessScopeId: string;
  /** Stack output that exports the Network Access Scope ID. */
  public readonly scopeIdOutput: CfnOutput;
  /** Registered Scope_Library identifier. */
  public readonly scopeKind: string;

  protected constructor(scope: Construct, id: string, props: GuardrailScopeBaseProps) {
    super(scope, id);
    this.scopeKind = props.scopeKind;
    this.accessScope = new CfnNetworkInsightsAccessScope(this, 'Resource', {
      matchPaths: props.matchPaths,
      excludePaths: props.excludePaths && props.excludePaths.length > 0 ? props.excludePaths : undefined,
      tags: [
        // Shown in the Network Access Analyzer console, for example
        // "guardrail prod-dev-segmentation: MyNetworkGuardrails/ProdDevSegmentation".
        { key: 'Name', value: `guardrail ${props.scopeKind}: ${Aws.STACK_NAME}/${id}` },
        { key: 'GuardrailScope', value: props.scopeKind },
        ...(props.extraTags ?? []),
      ],
    });
    this.networkAccessScopeId = this.accessScope.attrNetworkInsightsAccessScopeId;
    this.scopeIdOutput = new CfnOutput(this, 'NetworkAccessScopeId', {
      value: this.networkAccessScopeId,
      description: `Network Access Scope ID for guardrail '${props.scopeKind}'`,
    });
  }

  /** Logical ID (key) of the stack output that carries this scope's ID. */
  public get outputKey(): string {
    return Stack.of(this).resolve(this.scopeIdOutput.logicalId) as string;
  }
}

/** Builds a resource statement that matches specific resource IDs. */
export function resources(ids: string[]): CfnNetworkInsightsAccessScope.PathStatementRequestProperty {
  return { resourceStatement: { resources: ids } };
}

/** Builds a resource statement that matches resource types. */
export function resourceTypes(types: string[]): CfnNetworkInsightsAccessScope.PathStatementRequestProperty {
  return { resourceStatement: { resourceTypes: types } };
}
