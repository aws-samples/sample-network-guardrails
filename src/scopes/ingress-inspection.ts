import { Construct } from 'constructs';
import { GuardrailScope, requireStringList, resources, resourceTypes } from './shared';

const NAME = 'IngressInspectionScope';

export interface IngressInspectionScopeProps {
  /** Subnet or VPC IDs whose inbound internet traffic must be inspected. */
  readonly protectedSources: string[];
  /**
   * ARNs of the inspection points that inbound traffic must pass through:
   * load balancers (Application, Network, or Classic) or AWS Network Firewall firewalls.
   */
  readonly inspectionPoints: string[];
}

/**
 * Guardrail: internet traffic to protected subnets must pass through a load
 * balancer or firewall.
 *
 * Match:   source is any internet gateway; destination is in `protectedSources`.
 * Exclude: the same paths when they traverse one of `inspectionPoints`.
 *
 * As with any Network Access Analyzer scope, a firewall inspection point is
 * checked for being on the path, not for what its rules allow.
 */
export class IngressInspectionScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'ingress-inspection';

  constructor(scope: Construct, id: string, props: IngressInspectionScopeProps) {
    const protectedSources = requireStringList(NAME, id, 'protectedSources', props?.protectedSources);
    const inspection = requireStringList(NAME, id, 'inspectionPoints', props?.inspectionPoints);
    const path = { source: resourceTypes(['AWS::EC2::InternetGateway']), destination: resources(protectedSources) };

    super(scope, id, {
      scopeKind: IngressInspectionScope.SCOPE_ID,
      matchPaths: [path],
      excludePaths: [{ ...path, throughResources: [{ resourceStatement: { resources: inspection } }] }],
    });
  }
}
