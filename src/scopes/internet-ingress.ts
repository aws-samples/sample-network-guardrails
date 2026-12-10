import { Construct } from 'constructs';
import { GuardrailScope, requireStringList, resources, resourceTypes } from './shared';

const NAME = 'InternetIngressScope';

export interface InternetIngressScopeProps {
  /**
   * Subnet IDs that make up the load balancer tier. Internet ingress paths that
   * end at an ENI in one of these subnets are allowed (excluded from findings).
   */
  readonly loadBalancerSubnets: string[];
  /**
   * Optional VPC IDs that limit which destinations are evaluated. When omitted,
   * every internet-reachable ENI in the account is evaluated.
   */
  readonly destinationVpcs?: string[];
}

/**
 * Guardrail: internet ingress may only reach the load balancer tier.
 *
 * Match:   source is any internet gateway; destination is any resource (or a
 *          resource in `destinationVpcs` when supplied).
 * Exclude: paths whose destination is in a `loadBalancerSubnets` subnet.
 */
export class InternetIngressScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'internet-ingress';

  constructor(scope: Construct, id: string, props: InternetIngressScopeProps) {
    const lbSubnets = requireStringList(NAME, id, 'loadBalancerSubnets', props?.loadBalancerSubnets);
    const vpcs =
      props?.destinationVpcs === undefined
        ? undefined
        : requireStringList(NAME, id, 'destinationVpcs', props.destinationVpcs);

    super(scope, id, {
      scopeKind: InternetIngressScope.SCOPE_ID,
      matchPaths: [
        {
          source: resourceTypes(['AWS::EC2::InternetGateway']),
          ...(vpcs ? { destination: resources(vpcs) } : {}),
        },
      ],
      excludePaths: [
        {
          source: resourceTypes(['AWS::EC2::InternetGateway']),
          destination: resources(lbSubnets),
        },
      ],
    });
  }
}
