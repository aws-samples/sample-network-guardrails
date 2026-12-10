import { DatabaseAccessScope } from './database-access';
import { EgressBypassScope } from './egress-bypass';
import { IngressInspectionScope } from './ingress-inspection';
import { InternetManagementPortsScope } from './internet-management-ports';
import { RestrictedTierScope } from './restricted-tier';
import { InternetIngressScope } from './internet-ingress';
import { ProdDevSegmentationScope } from './prod-dev-segmentation';
import { TgwSpokeIsolationScope } from './tgw-spoke-isolation';

/** Metadata for one registered Network_Access_Scope. */
export interface RegisteredScope {
  readonly scopeId: string;
  readonly constructName: string;
  readonly rule: string;
}

/**
 * Registry of every Network_Access_Scope in the Scope_Library. Expectation
 * manifests may only reference scope identifiers listed here. To add a scope,
 * create its construct and add one entry.
 */
export const SCOPE_REGISTRY: readonly RegisteredScope[] = [
  {
    scopeId: InternetIngressScope.SCOPE_ID,
    constructName: 'InternetIngressScope',
    rule: 'Internet ingress may only reach the load balancer tier.',
  },
  {
    scopeId: ProdDevSegmentationScope.SCOPE_ID,
    constructName: 'ProdDevSegmentationScope',
    rule: 'Nothing in prod may reach dev.',
  },
  {
    scopeId: TgwSpokeIsolationScope.SCOPE_ID,
    constructName: 'TgwSpokeIsolationScope',
    rule: 'Isolated Transit Gateway spokes may not reach each other.',
  },
  {
    scopeId: EgressBypassScope.SCOPE_ID,
    constructName: 'EgressBypassScope',
    rule: 'Internet egress must pass through the designated firewall or NAT gateway.',
  },
  {
    scopeId: DatabaseAccessScope.SCOPE_ID,
    constructName: 'DatabaseAccessScope',
    rule: 'Only the app tier may reach the database tier on the database port.',
  },
  {
    scopeId: InternetManagementPortsScope.SCOPE_ID,
    constructName: 'InternetManagementPortsScope',
    rule: 'Management ports (SSH and RDP) are never reachable from the internet.',
  },
  {
    scopeId: IngressInspectionScope.SCOPE_ID,
    constructName: 'IngressInspectionScope',
    rule: 'Internet traffic to protected subnets must pass through a load balancer or firewall.',
  },
  {
    scopeId: RestrictedTierScope.SCOPE_ID,
    constructName: 'RestrictedTierScope',
    rule: 'Resources tagged as restricted are reachable only from approved sources.',
  },
];

export function registeredScopeIds(): Set<string> {
  return new Set(SCOPE_REGISTRY.map((s) => s.scopeId));
}
