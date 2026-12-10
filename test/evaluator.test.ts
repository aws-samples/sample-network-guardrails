import { evaluateBroken, evaluateCompliant, filterToRun } from '../src/runner/evaluator';

const run = new Set(['eni-prod', 'tgw-rtb-dev', 'eni-dev', 'tgw-attach-prod']);
const ours = { findingId: 'f1', resourceIds: ['eni-prod', 'tgw-attach-prod', 'tgw-rtb-dev', 'eni-dev'] };
const foreign = { findingId: 'f2', resourceIds: ['eni-other', 'vpc-other'] };

describe('evaluator', () => {
  test('filters out findings that reference no resource from the current run', () => {
    expect(filterToRun([ours, foreign], run)).toEqual({ retained: [ours], excludedCount: 1 });
  });

  test('compliant passes only on the exact expected count', () => {
    expect(evaluateCompliant('s', 'C', [foreign], run, 0).outcome).toBe('pass');
    const failed = evaluateCompliant('s', 'C', [ours, foreign], run, 0);
    expect(failed.outcome).toBe('fail');
    expect(failed.excludedCount).toBe(1);
    expect(failed.messages.join('\n')).toContain('expected 0 finding(s), got 1');
    expect(failed.messages.join('\n')).toContain('eni-prod -> tgw-attach-prod -> tgw-rtb-dev -> eni-dev');
    expect(evaluateCompliant('s', 'C', [ours], run, 1).outcome).toBe('pass');
  });

  test('broken passes when a single finding contains every planted resource', () => {
    const result = evaluateBroken('s', 'B', [ours], run, [
      { logicalId: 'ProdAttachmentAssociation', resourceId: 'tgw-rtb-dev' },
      { logicalId: 'DevTgwRouteTable', resourceId: 'tgw-rtb-dev' },
    ]);
    expect(result.outcome).toBe('pass');
  });

  test('broken fails when planted resources are split across findings', () => {
    const a = { findingId: 'a', resourceIds: ['eni-prod', 'x-1'] };
    const b = { findingId: 'b', resourceIds: ['eni-prod', 'x-2'] };
    const result = evaluateBroken('s', 'B', [a, b], run, [
      { logicalId: 'One', resourceId: 'x-1' },
      { logicalId: 'Two', resourceId: 'x-2' },
    ]);
    expect(result.outcome).toBe('fail');
    const text = result.messages.join('\n');
    expect(text).toContain("planted 'One' -> x-1");
    expect(text).toContain("planted 'Two' -> x-2");
    expect(text).toContain('eni-prod -> x-1');
  });

  test('broken fails with zero findings and an unrelated finding does not pass it', () => {
    const planted = [{ logicalId: 'P', resourceId: 'tgw-rtb-dev' }];
    expect(evaluateBroken('s', 'B', [], run, planted).messages.join('\n')).toContain('no findings returned');
    // The foreign finding mentions nothing from this run, so it is filtered before evaluation.
    expect(evaluateBroken('s', 'B', [{ findingId: 'z', resourceIds: ['tgw-rtb-dev-other'] }], run, planted).outcome).toBe('fail');
  });
});
