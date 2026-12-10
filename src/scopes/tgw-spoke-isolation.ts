import { Construct } from 'constructs';
import { GuardrailScope, requireDistinct, requireString, requireStringList, resources } from './shared';

const NAME = 'TgwSpokeIsolationScope';

/** Minimum and maximum number of isolated spokes one scope instance accepts. */
export const MIN_ISOLATED_SPOKES = 2;
export const MAX_ISOLATED_SPOKES = 20;

export interface TgwSpokeIsolationScopeProps {
  /** Transit Gateway ID that every isolated spoke VPC is attached to. */
  readonly transitGateway: string;
  /** 2 to 20 distinct VPC IDs designated as isolated spokes. */
  readonly isolatedSpokeVpcs: string[];
}

/**
 * Guardrail: isolated Transit Gateway spokes may not reach each other.
 *
 * Match:   one path statement per ordered pair of distinct isolated spokes
 *          (source in spoke A, destination in spoke B), so both directions are
 *          covered and same-VPC or non-spoke paths never match.
 * Exclude: none.
 *
 * The Transit Gateway ID is validated and recorded as a tag on the scope. It is
 * not used as a through-resource, so spoke-to-spoke paths that bypass the
 * Transit Gateway (for example a VPC peering connection) are also reported.
 */
export class TgwSpokeIsolationScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'tgw-spoke-isolation';

  constructor(scope: Construct, id: string, props: TgwSpokeIsolationScopeProps) {
    const tgw = requireString(NAME, id, 'transitGateway', props?.transitGateway);
    const spokes = requireStringList(NAME, id, 'isolatedSpokeVpcs', props?.isolatedSpokeVpcs, {
      min: MIN_ISOLATED_SPOKES,
      max: MAX_ISOLATED_SPOKES,
    });
    requireDistinct(scope, NAME, id, "parameter 'isolatedSpokeVpcs' must list different VPCs", spokes);

    const matchPaths = [];
    for (let i = 0; i < spokes.length; i++) {
      for (let j = 0; j < spokes.length; j++) {
        if (i !== j) {
          matchPaths.push({ source: resources([spokes[i]]), destination: resources([spokes[j]]) });
        }
      }
    }

    super(scope, id, {
      scopeKind: TgwSpokeIsolationScope.SCOPE_ID,
      matchPaths,
      extraTags: [{ key: 'GuardrailTransitGateway', value: tgw }],
    });
  }
}
