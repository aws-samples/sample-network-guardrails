import { Construct } from 'constructs';
import { GuardrailScope, requireDistinct, requireString, resources } from './shared';

const NAME = 'ProdDevSegmentationScope';

export interface ProdDevSegmentationScopeProps {
  /** VPC ID of the production environment (path source). */
  readonly prodVpc: string;
  /** VPC ID of the development environment (path destination). */
  readonly devVpc: string;
}

/**
 * Guardrail: nothing in prod may reach dev.
 *
 * Match:   source is any resource in `prodVpc`; destination is any resource in
 *          `devVpc`; any protocol, port, or intermediate component.
 * Exclude: none. Dev-to-prod and same-VPC paths never match because the source
 *          and destination statements are directional and VPC-specific.
 */
export class ProdDevSegmentationScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'prod-dev-segmentation';

  constructor(scope: Construct, id: string, props: ProdDevSegmentationScopeProps) {
    const prodVpc = requireString(NAME, id, 'prodVpc', props?.prodVpc);
    const devVpc = requireString(NAME, id, 'devVpc', props?.devVpc);
    requireDistinct(scope, NAME, id, "parameters 'prodVpc' and 'devVpc' must be different VPCs", [prodVpc, devVpc]);

    super(scope, id, {
      scopeKind: ProdDevSegmentationScope.SCOPE_ID,
      matchPaths: [{ source: resources([prodVpc]), destination: resources([devVpc]) }],
    });
  }
}
