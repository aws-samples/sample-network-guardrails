import { Construct } from 'constructs';
import { GuardrailScope, ScopeParameterError, requireStringList, resources, resourceTypes } from './shared';

const NAME = 'InternetManagementPortsScope';

/** SSH and RDP. */
export const DEFAULT_MANAGEMENT_PORTS = [22, 3389];

export interface InternetManagementPortsScopeProps {
  /**
   * TCP ports that must never be reachable from the internet (default 22 and 3389).
   * Each is an integer from 1 to 65535.
   */
  readonly ports?: number[];
  /** Optional VPC IDs that limit which destinations are evaluated (default: the whole account). */
  readonly destinationVpcs?: string[];
}

/**
 * Guardrail: management ports are never reachable from the internet.
 *
 * Match:   source is any internet gateway; destination is TCP on one of `ports`
 *          (in `destinationVpcs` when supplied).
 * Exclude: none.
 */
export class InternetManagementPortsScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'internet-management-ports';

  constructor(scope: Construct, id: string, props: InternetManagementPortsScopeProps = {}) {
    const ports = props?.ports === undefined ? DEFAULT_MANAGEMENT_PORTS : props.ports;
    if (!Array.isArray(ports) || ports.length === 0) {
      throw new ScopeParameterError(NAME, id, "parameter 'ports' must list at least one port");
    }
    for (const p of ports as unknown[]) {
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) {
        throw new ScopeParameterError(NAME, id, `parameter 'ports' must contain integers from 1 to 65535 (got ${JSON.stringify(p)})`);
      }
    }
    const vpcs =
      props?.destinationVpcs === undefined ? undefined : requireStringList(NAME, id, 'destinationVpcs', props.destinationVpcs);

    super(scope, id, {
      scopeKind: InternetManagementPortsScope.SCOPE_ID,
      matchPaths: [
        {
          source: resourceTypes(['AWS::EC2::InternetGateway']),
          destination: {
            ...(vpcs ? resources(vpcs) : {}),
            packetHeaderStatement: { protocols: ['tcp'], destinationPorts: [...new Set(ports)].map(String) },
          },
        },
      ],
    });
  }
}
