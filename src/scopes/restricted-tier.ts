import { Aws } from 'aws-cdk-lib';
import { CfnGroup } from 'aws-cdk-lib/aws-resourcegroups';
import { Construct } from 'constructs';
import { GuardrailScope, ScopeParameterError, requireString, requireStringList, resources } from './shared';

const NAME = 'RestrictedTierScope';

export interface RestrictedTierScopeProps {
  /**
   * Tag that marks restricted resources, for example `{ key: 'DataClass', value: 'restricted' }`.
   * The construct creates a tag-based AWS Resource Group for it, so resources tagged
   * later are covered without changing the guardrail. Give either this or
   * `restrictedResourceGroupArn`.
   */
  readonly restrictedTag?: { readonly key: string; readonly value: string };
  /** ARN of an existing (non-nested) AWS Resource Group that holds the restricted resources. */
  readonly restrictedResourceGroupArn?: string;
  /** Subnet, security group, or VPC IDs allowed to reach the restricted resources. */
  readonly allowedSources: string[];
}

/**
 * Guardrail: resources tagged as restricted are reachable only from approved sources.
 *
 * Match:   destination is any member of the restricted resource group.
 * Exclude: the same paths when the source is in `allowedSources`.
 */
export class RestrictedTierScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'restricted-tier';

  /** The tag-based Resource Group, when the construct created one. */
  public readonly resourceGroup?: CfnGroup;

  constructor(scope: Construct, id: string, props: RestrictedTierScopeProps) {
    const allowed = requireStringList(NAME, id, 'allowedSources', props?.allowedSources);
    const tag = props?.restrictedTag;
    if ((tag === undefined) === (props?.restrictedResourceGroupArn === undefined)) {
      throw new ScopeParameterError(
        NAME,
        id,
        "exactly one of parameter 'restrictedTag' or 'restrictedResourceGroupArn' is required",
      );
    }

    let groupArn: string;
    let group: CfnGroup | undefined;
    if (tag !== undefined) {
      const key = requireString(NAME, id, 'restrictedTag.key', tag.key);
      const value = requireString(NAME, id, 'restrictedTag.value', tag.value);
      // Created before the scope (a child of the parent) so the scope can reference it.
      group = new CfnGroup(scope, `${id}Group`, {
        name: `${Aws.STACK_NAME}-${id}`,
        description: `Resources tagged ${key} for guardrail ${RestrictedTierScope.SCOPE_ID}`,
        resourceQuery: {
          type: 'TAG_FILTERS_1_0',
          query: { resourceTypeFilters: ['AWS::AllSupported'], tagFilters: [{ key, values: [value] }] },
        },
      });
      groupArn = group.attrArn;
    } else {
      groupArn = requireString(NAME, id, 'restrictedResourceGroupArn', props.restrictedResourceGroupArn);
    }

    super(scope, id, {
      scopeKind: RestrictedTierScope.SCOPE_ID,
      matchPaths: [{ destination: resources([groupArn]) }],
      excludePaths: [{ source: resources(allowed), destination: resources([groupArn]) }],
    });
    this.resourceGroup = group;
  }
}
