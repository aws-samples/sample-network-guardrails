import fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Expectation, findConflicts, loadManifests, parseManifest, printManifest } from '../src/runner/manifest';

const SCOPES = new Set(['prod-dev-segmentation', 'egress-bypass', 'a1-b2']);

const valid: Expectation = {
  scopeId: 'prod-dev-segmentation',
  compliantStackName: 'GuardrailSegCompliant',
  brokenStackName: 'GuardrailSegBroken',
  expectedCompliantFindingCount: 0,
  plantedViolationLogicalIds: ['ProdAttachmentAssociation', 'DevTgwRouteTable'],
};

function parse(obj: unknown) {
  return parseManifest(JSON.stringify(obj), 'm.json', SCOPES);
}

describe('Manifest_Parser', () => {
  test('returns an Expectation with every declared value', () => {
    const result = parse(valid);
    expect(result).toEqual({ ok: true, value: valid });
  });

  test('ignores unknown fields', () => {
    expect(parse({ ...valid, comment: 'hello' }).ok).toBe(true);
  });

  test('reports the file and every missing field', () => {
    const result = parse({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.file).toBe('m.json');
      expect(result.error.problems).toHaveLength(5);
      expect(result.error.message).toContain("m.json");
      for (const f of ['scopeId', 'compliantStackName', 'brokenStackName', 'expectedCompliantFindingCount', 'plantedViolationLogicalIds']) {
        expect(result.error.message).toContain(`'${f}' is missing`);
      }
    }
  });

  test('rejects content that is not JSON', () => {
    const result = parseManifest('{ nope', 'bad.json', SCOPES);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/bad\.json.*not valid JSON/);
  });

  const invalid: [string, Partial<Record<keyof Expectation, unknown>>, RegExp][] = [
    ['uppercase scope', { scopeId: 'Prod-dev' }, /'scopeId' must be a kebab-case/],
    ['double hyphen scope', { scopeId: 'prod--dev' }, /'scopeId' must be a kebab-case/],
    ['digit-first scope', { scopeId: '1prod' }, /'scopeId' must be a kebab-case/],
    ['unregistered scope', { scopeId: 'not-registered' }, /does not match a Network_Access_Scope/],
    ['stack name with underscore', { compliantStackName: 'Bad_Name' }, /'compliantStackName' must be 1 to 128/],
    ['stack name starting with digit', { brokenStackName: '9Broken' }, /'brokenStackName' must be 1 to 128/],
    ['stack name too long', { brokenStackName: `A${'b'.repeat(128)}` }, /'brokenStackName' must be 1 to 128/],
    ['same stack names', { brokenStackName: 'GuardrailSegCompliant' }, /must differ/],
    ['negative count', { expectedCompliantFindingCount: -1 }, /'expectedCompliantFindingCount' must be an integer from 0 to 1000/],
    ['count too large', { expectedCompliantFindingCount: 1001 }, /'expectedCompliantFindingCount'/],
    ['fractional count', { expectedCompliantFindingCount: 0.5 }, /'expectedCompliantFindingCount'/],
    ['string count', { expectedCompliantFindingCount: '0' }, /'expectedCompliantFindingCount'/],
    ['no planted ids', { plantedViolationLogicalIds: [] }, /must contain 1 to 10 entries/],
    ['too many planted ids', { plantedViolationLogicalIds: Array.from({ length: 11 }, (_, i) => `Id${i}`) }, /must contain 1 to 10 entries/],
    ['duplicate planted ids', { plantedViolationLogicalIds: ['A', 'A'] }, /duplicate entry "A"/],
    ['empty planted id', { plantedViolationLogicalIds: [''] }, /entry 0 must be a string of 1 to 255/],
    ['long planted id', { plantedViolationLogicalIds: ['x'.repeat(256)] }, /entry 0 must be a string of 1 to 255/],
    ['planted not a list', { plantedViolationLogicalIds: 'A' }, /must be a list/],
  ];
  test.each(invalid)('rejects %s', (_name, patch, message) => {
    const result = parse({ ...valid, ...patch });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(message);
  });

  test('reports every invalid field at once', () => {
    const result = parse({ ...valid, scopeId: 'BAD', expectedCompliantFindingCount: -3, plantedViolationLogicalIds: [] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.problems).toHaveLength(3);
  });
});

const scopeArb = fc.constantFrom(...SCOPES);
const stackNameArb = fc
  .tuple(
    fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'),
    fc.string({ unit: fc.constantFrom(...'abcXYZ019-'), maxLength: 127 }),
  )
  .map(([first, rest]) => first + rest);
const expectationArb: fc.Arbitrary<Expectation> = fc
  .record({
    scopeId: scopeArb,
    compliantStackName: stackNameArb,
    brokenStackName: stackNameArb,
    expectedCompliantFindingCount: fc.integer({ min: 0, max: 1000 }),
    plantedViolationLogicalIds: fc.uniqueArray(fc.string({ minLength: 1, maxLength: 255 }), { minLength: 1, maxLength: 10 }),
  })
  .filter((e) => e.compliantStackName !== e.brokenStackName);

describe('Manifest_Printer', () => {
  test('prints all five fields in a form the parser accepts', () => {
    const text = printManifest(valid);
    const obj = JSON.parse(text);
    expect(Object.keys(obj)).toEqual([
      'scopeId',
      'compliantStackName',
      'brokenStackName',
      'expectedCompliantFindingCount',
      'plantedViolationLogicalIds',
    ]);
    expect(parseManifest(text, 'p.json', SCOPES).ok).toBe(true);
  });

  test('round trip: parse(print(e)) is equivalent to e for all valid expectations', () => {
    fc.assert(
      fc.property(expectationArb, (e) => {
        const result = parseManifest(printManifest(e), 'rt.json', SCOPES);
        expect(result).toEqual({ ok: true, value: e });
      }),
      { numRuns: 300 },
    );
  });
});

describe('manifest loading', () => {
  test('detects duplicate scope identifiers and stack names across files', () => {
    const conflicts = findConflicts([
      { file: 'a.json', expectation: valid },
      { file: 'b.json', expectation: { ...valid, compliantStackName: 'Other', brokenStackName: 'GuardrailSegBroken' } },
    ]);
    expect(conflicts).toEqual([
      "duplicate scope identifier 'prod-dev-segmentation' declared by: a.json, b.json",
      "duplicate fixture stack name 'GuardrailSegBroken' declared by: a.json, b.json",
    ]);
  });

  test('loads every manifest in a directory and collects errors per file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifests-'));
    try {
      fs.writeFileSync(path.join(dir, 'good.json'), printManifest(valid));
      fs.writeFileSync(path.join(dir, 'bad.json'), '{}');
      fs.writeFileSync(path.join(dir, 'ignored.txt'), 'x');
      const loaded = loadManifests(dir, SCOPES);
      expect(loaded.manifests.map((m) => path.basename(m.file))).toEqual(['good.json']);
      expect(loaded.errors.map((e) => path.basename(e.file))).toEqual(['bad.json']);
      expect(loaded.conflicts).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
