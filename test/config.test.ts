import { UsageError, parseArgs } from '../src/runner/config';
import { generateRunId, runIdTimestamp } from '../src/runner/run-id';
import { classifyChanges } from '../src/runner/changed-scopes';
import { registeredScopeIds } from '../src/scopes/registry';

describe('runner configuration', () => {
  test('defaults', () => {
    expect(parseArgs(['full'])).toMatchObject({
      mode: 'full',
      pollIntervalSeconds: 10,
      analysisTimeoutSeconds: 1800,
      keepResources: false,
      resultsFile: 'results/guardrail-results.json',
    });
  });

  test('scope lists accept commas and spaces and de-duplicate', () => {
    expect(parseArgs(['scopes', 'a,b', 'c', 'a']).scopes).toEqual(['a', 'b', 'c']);
  });

  test('an empty scope list is a usage error', () => {
    expect(() => parseArgs(['scopes'])).toThrow(/scope list is empty/);
    expect(() => parseArgs(['scopes', ','])).toThrow(/scope list is empty/);
  });

  test.each([
    ['--poll-interval', '4', /poll interval.*5 to 60/],
    ['--poll-interval', '61', /poll interval.*5 to 60/],
    ['--poll-interval', '7.5', /whole number/],
    ['--analysis-timeout', '59', /analysis timeout.*60 to 7200/],
    ['--analysis-timeout', '7201', /analysis timeout.*60 to 7200/],
    ['--analysis-timeout', 'abc', /whole number/],
  ])('%s %s is rejected', (flag, value, message) => {
    expect(() => parseArgs(['full', flag, value])).toThrow(UsageError);
    expect(() => parseArgs(['full', flag, value])).toThrow(message);
  });

  test('accepts boundary values and inline syntax', () => {
    const config = parseArgs(['scopes', 'x', '--poll-interval=5', '--analysis-timeout', '7200', '--keep-resources']);
    expect(config).toMatchObject({ pollIntervalSeconds: 5, analysisTimeoutSeconds: 7200, keepResources: true });
  });

  test('rejects unknown commands, options, and malformed run IDs', () => {
    expect(() => parseArgs([])).toThrow(/missing command/);
    expect(() => parseArgs(['launch'])).toThrow(/unknown command/);
    expect(() => parseArgs(['full', '--force'])).toThrow(/unknown option/);
    expect(() => parseArgs(['full', '--run-id', 'abc'])).toThrow(/invalid run identifier/);
    expect(() => parseArgs(['fast', '--keep-resources'])).toThrow(/takes no arguments/);
  });
});

describe('run identifiers', () => {
  test('encode a UTC timestamp that can be recovered', () => {
    const id = generateRunId(new Date(Date.UTC(2026, 9, 29, 21, 8, 0)), 'a1b2c3');
    expect(id).toBe('20261029T210800Z-a1b2c3');
    expect(runIdTimestamp(id)?.toISOString()).toBe('2026-10-29T21:08:00.000Z');
    expect(runIdTimestamp('20261332T000000Z-a1b2c3')).toBeUndefined();
    expect(runIdTimestamp('nope')).toBeUndefined();
  });
});

describe('Changed_Scope_Set', () => {
  const known = registeredScopeIds();

  test('scope-specific files select only their scopes', () => {
    expect(classifyChanges(['src/scopes/egress-bypass.ts', 'manifests/database-access.json', 'README.md'], known)).toEqual({
      mode: 'scopes',
      scopes: ['database-access', 'egress-bypass'],
      sharedFiles: [],
    });
    expect(classifyChanges(['src/fixtures/tgw-spoke-isolation.ts'], known).scopes).toEqual(['tgw-spoke-isolation']);
  });

  test('runner, normalizer, parser, and shared fixture changes require the full suite', () => {
    for (const f of [
      'src/runner/full-suite.ts',
      'src/runner/normalizer.ts',
      'src/runner/manifest.ts',
      'src/fixtures/shared/network.ts',
      'package-lock.json',
    ]) {
      expect(classifyChanges(['src/scopes/egress-bypass.ts', f], known).mode).toBe('full');
    }
  });

  test('documentation-only changes deploy nothing', () => {
    expect(classifyChanges(['README.md', '.github/workflows/guardrail-tests.yml', ''], known)).toEqual({
      mode: 'none',
      scopes: [],
      sharedFiles: [],
    });
  });
});
