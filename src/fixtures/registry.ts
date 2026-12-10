import { databaseAccessFixture } from './database-access';
import { egressBypassFixture } from './egress-bypass';
import { ingressInspectionFixture } from './ingress-inspection';
import { internetIngressFixture } from './internet-ingress';
import { internetManagementPortsFixture } from './internet-management-ports';
import { prodDevSegmentationFixture } from './prod-dev-segmentation';
import { restrictedTierFixture } from './restricted-tier';
import { FixtureDefinition } from './shared/fixture';
import { tgwSpokeIsolationFixture } from './tgw-spoke-isolation';

/**
 * Fixture_Pair definitions keyed by scope identifier. The Test_Runner pairs
 * each Expectation_Manifest with the definition registered for its scope.
 */
export const FIXTURE_REGISTRY: ReadonlyMap<string, FixtureDefinition> = new Map(
  [
    internetIngressFixture,
    prodDevSegmentationFixture,
    tgwSpokeIsolationFixture,
    egressBypassFixture,
    databaseAccessFixture,
    internetManagementPortsFixture,
    ingressInspectionFixture,
    restrictedTierFixture,
  ].map((d) => [d.scopeId, d]),
);
