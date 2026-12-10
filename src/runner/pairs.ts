import * as path from 'path';
import { FIXTURE_REGISTRY } from '../fixtures/registry';
import { FixtureDefinition, SynthesizedFixtureStack, synthesizeFixtureStack } from '../fixtures/shared/fixture';
import { registeredScopeIds } from '../scopes/registry';
import { LoadManifestsResult, LoadedManifest, loadManifests } from './manifest';

/** Repository root (this file compiles to dist/src/runner/pairs.js). */
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
export const MANIFEST_DIR = path.join(REPO_ROOT, 'manifests');

export function loadRepositoryManifests(dir: string = MANIFEST_DIR): LoadManifestsResult {
  return loadManifests(dir, registeredScopeIds());
}

/** A manifest paired with its fixture definition. */
export interface FixturePairPlan {
  readonly manifest: LoadedManifest;
  readonly definition: FixtureDefinition;
}

export interface SynthesizedPair {
  readonly plan: FixturePairPlan;
  readonly compliant: SynthesizedFixtureStack;
  readonly broken: SynthesizedFixtureStack;
}

/** Looks up the fixture definition for a manifest, or returns an error message. */
export function planPair(
  manifest: LoadedManifest,
  registry: ReadonlyMap<string, FixtureDefinition> = FIXTURE_REGISTRY,
): FixturePairPlan | string {
  const definition = registry.get(manifest.expectation.scopeId);
  if (!definition) {
    return `no fixture definition is registered for scope '${manifest.expectation.scopeId}' (manifest ${manifest.file})`;
  }
  return { manifest, definition };
}

/** Synthesizes both Fixture_Stacks of a pair. Throws on synthesis errors. */
export function synthesizePair(plan: FixturePairPlan, runId: string): SynthesizedPair {
  const names = {
    compliant: plan.manifest.expectation.compliantStackName,
    broken: plan.manifest.expectation.brokenStackName,
  };
  return {
    plan,
    compliant: synthesizeFixtureStack(plan.definition, names, 'compliant', runId),
    broken: synthesizeFixtureStack(plan.definition, names, 'broken', runId),
  };
}
