import { Construct } from 'constructs';
import { GuardrailScope, ScopeParameterError, requireStringList, resources } from './shared';

const NAME = 'DatabaseAccessScope';

export interface DatabaseAccessScopeProps {
  /** Subnet IDs that make up the database tier. */
  readonly databaseSubnets: string[];
  /** Subnet IDs of the app tier. At least one app-tier subnet or security group is required. */
  readonly appTierSubnets?: string[];
  /** Security group IDs attached to app-tier ENIs. */
  readonly appTierSecurityGroups?: string[];
  /** TCP port the database listens on (integer from 1 to 65535). */
  readonly databasePort: number;
}

/**
 * Guardrail: only the app tier may reach the database tier on the database port.
 *
 * Match:   destination is in `databaseSubnets` on TCP `databasePort`.
 * Exclude: the same paths when the source is in `appTierSubnets` or is attached
 *          to one of `appTierSecurityGroups`.
 */
export class DatabaseAccessScope extends GuardrailScope {
  public static readonly SCOPE_ID = 'database-access';

  constructor(scope: Construct, id: string, props: DatabaseAccessScopeProps) {
    const dbSubnets = requireStringList(NAME, id, 'databaseSubnets', props?.databaseSubnets);
    const appSubnets =
      props?.appTierSubnets === undefined ? [] : requireStringList(NAME, id, 'appTierSubnets', props.appTierSubnets);
    const appSgs =
      props?.appTierSecurityGroups === undefined
        ? []
        : requireStringList(NAME, id, 'appTierSecurityGroups', props.appTierSecurityGroups);
    if (appSubnets.length + appSgs.length === 0) {
      throw new ScopeParameterError(
        NAME,
        id,
        "required parameter 'appTierSubnets' or 'appTierSecurityGroups' is missing",
      );
    }
    const port = props?.databasePort as unknown;
    if (port === undefined || port === null) {
      throw new ScopeParameterError(NAME, id, "required parameter 'databasePort' is missing");
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ScopeParameterError(
        NAME,
        id,
        `parameter 'databasePort' must be an integer from 1 to 65535 (got ${JSON.stringify(port)})`,
      );
    }

    const destination = {
      ...resources(dbSubnets),
      packetHeaderStatement: { protocols: ['tcp'], destinationPorts: [String(port)] },
    };

    super(scope, id, {
      scopeKind: DatabaseAccessScope.SCOPE_ID,
      matchPaths: [{ destination }],
      excludePaths: [{ source: resources([...appSubnets, ...appSgs]), destination }],
    });
  }
}
