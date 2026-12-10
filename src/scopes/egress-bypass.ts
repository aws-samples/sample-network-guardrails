import { Construct } from 'constructs';
import { GuardrailScope, requireStringList, resources, resourceTypes } from './shared';

const NAME = 'EgressBypassScope';

export interface EgressBypassScopeProps {
  /** VPC IDs or subnet IDs whose internet egress must be inspected. */
  readonly workloadSources: string[];
  /**
   * IDs (or ARNs) of the designated inspection points: NAT gateways or AWS
   * Network Firewall firewalls. Egress through any one of them is allowed.
   */
  readonly inspectionPoints: string[];
}

/**
 * Guardrail: internet egress must pass through the designated firewall or NAT.
 *
 * Match:   source is in `workloadSources`; destination is any internet gateway.
 * Exclude: the same paths when they traverse one of `inspectionPoints`.
 *
 * For an AWS Network Firewall inspection point, the scope checks that egress
 * passes through the firewall, not that the firewall's rules allow or block it.
 * Network Access Analyzer does not evaluate firewall rules.
 */
export class EgressBypassScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'egress-bypass';

  constructor(scope: Construct, id: string, props: EgressBypassScopeProps) {
    const sources = requireStringList(NAME, id, 'workloadSources', props?.workloadSources);
    const inspection = requireStringList(NAME, id, 'inspectionPoints', props?.inspectionPoints);

    super(scope, id, {
      scopeKind: EgressBypassScope.SCOPE_ID,
      matchPaths: [{ source: resources(sources), destination: resourceTypes(['AWS::EC2::InternetGateway']) }],
      excludePaths: [
        {
          source: resources(sources),
          destination: resourceTypes(['AWS::EC2::InternetGateway']),
          throughResources: [{ resourceStatement: { resources: inspection } }],
        },
      ],
    });
  }
}
