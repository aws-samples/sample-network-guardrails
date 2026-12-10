/**
 * Repository-wide constants shared by the scope library, fixtures, test runner,
 * orphan sweeper, and CI role definition.
 */

/** Repository identifier embedded in every Fixture_Tag value. */
export const REPOSITORY_ID = 'sample-network-guardrails-test';

/** Tag key applied to every fixture resource, fixture stack, and analysis record. */
export const FIXTURE_TAG_KEY = 'GuardrailFixture';

/**
 * Prefix every fixture stack name must start with. The CI role permissions
 * policy restricts CloudFormation actions to stacks with this prefix.
 */
export const FIXTURE_STACK_PREFIX = 'Guardrail';

/** Separator between the repository identifier and the run identifier in a Fixture_Tag value. */
export const FIXTURE_TAG_SEPARATOR = ':';

/** Builds the Fixture_Tag value for a run. */
export function fixtureTagValue(runId: string): string {
  return `${REPOSITORY_ID}${FIXTURE_TAG_SEPARATOR}${runId}`;
}

/** Splits a Fixture_Tag value into its repository identifier and run identifier. */
export function parseFixtureTagValue(value: string): { repositoryId: string; runId: string } | undefined {
  const index = value.indexOf(FIXTURE_TAG_SEPARATOR);
  if (index <= 0 || index === value.length - 1) {
    return undefined;
  }
  return { repositoryId: value.slice(0, index), runId: value.slice(index + 1) };
}
