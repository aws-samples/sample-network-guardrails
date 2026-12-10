import { SweeperOps, TaggedResource, TaggedStack, parseMaxAgeHours, runSweeper } from '../src/sweeper/sweeper';

const NOW = new Date(Date.UTC(2026, 9, 29, 12, 0, 0));
const OLD_RUN = '20261029T000000Z-aaaaaa'; // 12h old
const NEW_RUN = '20261029T100000Z-bbbbbb'; // 2h old
const REPO = 'sample-network-guardrails-test';

class FakeOps implements SweeperOps {
  readonly calls: string[] = [];
  constructor(
    private readonly stacks: TaggedStack[],
    private readonly resources: TaggedResource[],
    private readonly failing: string[] = [],
  ) {}
  async listTaggedStacks() {
    return this.stacks;
  }
  async listTaggedResources() {
    return this.resources;
  }
  async deleteStack(name: string) {
    this.calls.push(`stack ${name}`);
    if (this.failing.includes(name)) throw new Error('DELETE_FAILED');
  }
  async prepareResourceDeletion(resources: TaggedResource[]) {
    this.calls.push(`prepare ${resources.length}`);
  }
  async deleteResource(r: TaggedResource) {
    this.calls.push(`${r.resourceType} ${r.resourceId}`);
    if (this.failing.includes(r.resourceId)) throw new Error('DependencyViolation');
  }
}

const stacks: TaggedStack[] = [
  { stackName: 'GuardrailOld', creationTime: new Date(NOW.getTime() - 12 * 3600_000), tagValue: `${REPO}:${OLD_RUN}` },
  { stackName: 'GuardrailNew', creationTime: new Date(NOW.getTime() - 2 * 3600_000), tagValue: `${REPO}:${NEW_RUN}` },
  { stackName: 'SomeoneElse', creationTime: new Date(0), tagValue: `other-repo:${OLD_RUN}` },
];
const resources: TaggedResource[] = [
  { resourceId: 'vpc-orphan', resourceType: 'vpc', tagValue: `${REPO}:${OLD_RUN}` },
  { resourceId: 'eni-orphan', resourceType: 'network-interface', tagValue: `${REPO}:${OLD_RUN}` },
  { resourceId: 'i-orphan', resourceType: 'instance', tagValue: `${REPO}:${OLD_RUN}` },
  { resourceId: 'vpc-in-stack', resourceType: 'vpc', tagValue: `${REPO}:${OLD_RUN}`, ownerStack: 'GuardrailOld' },
  { resourceId: 'vpc-new', resourceType: 'vpc', tagValue: `${REPO}:${NEW_RUN}` },
  { resourceId: 'vpc-foreign', resourceType: 'vpc', tagValue: `other-repo:${OLD_RUN}` },
  { resourceId: 'vpc-undated', resourceType: 'vpc', tagValue: `${REPO}:custom` },
];

describe('Orphan_Sweeper', () => {
  test('age threshold defaults to 6 and accepts only whole hours from 1 to 168', () => {
    expect(parseMaxAgeHours(undefined)).toBe(6);
    expect(parseMaxAgeHours('1')).toBe(1);
    expect(parseMaxAgeHours('168')).toBe(168);
    for (const bad of ['0', '169', '1.5', '-2', 'six', '']) {
      expect(() => parseMaxAgeHours(bad)).toThrow(/invalid age threshold/);
    }
  });

  test('dry run lists only this repository\'s old stacks and resources and deletes nothing', async () => {
    const ops = new FakeOps(stacks, resources);
    const report = await runSweeper({ ops, maxAgeHours: 6, dryRun: true, now: NOW });
    expect(report.listedStacks.map((s) => s.id)).toEqual(['GuardrailOld']);
    expect(report.listedResources.map((r) => r.id)).toEqual(['vpc-orphan', 'eni-orphan', 'i-orphan', 'vpc-in-stack']);
    expect(report.listedStacks[0]).toMatchObject({ runId: OLD_RUN, ageHours: 12, type: 'AWS::CloudFormation::Stack' });
    expect(report.skippedUnknownAge).toEqual(['vpc-undated']);
    expect(ops.calls).toEqual([]);
  });

  test('deletes stacks first, then resources not owned by a deleted stack, dependents first', async () => {
    const ops = new FakeOps(stacks, resources);
    const report = await runSweeper({ ops, maxAgeHours: 6, dryRun: false, now: NOW });
    // Instances are terminated before their ENIs are deleted.
    expect(ops.calls).toEqual([
      'stack GuardrailOld',
      'prepare 3',
      'instance i-orphan',
      'network-interface eni-orphan',
      'vpc vpc-orphan',
    ]);
    expect(report.deleted).toEqual(['GuardrailOld', 'i-orphan', 'eni-orphan', 'vpc-orphan']);
    expect(report.failed).toEqual([]);
  });

  test('continues after failures and reports each failed ID', async () => {
    const ops = new FakeOps(stacks, resources, ['GuardrailOld', 'eni-orphan']);
    const report = await runSweeper({ ops, maxAgeHours: 6, dryRun: false, now: NOW });
    // The stack failed to delete, so its resources are swept individually.
    expect(ops.calls).toContain('vpc vpc-in-stack');
    expect(report.failed.map((f) => f.id)).toEqual(['GuardrailOld', 'eni-orphan']);
    expect(report.deleted).toEqual(['i-orphan', 'vpc-orphan', 'vpc-in-stack']);
  });

  test('a larger threshold spares younger resources', async () => {
    const ops = new FakeOps(stacks, resources);
    const report = await runSweeper({ ops, maxAgeHours: 24, dryRun: true, now: NOW });
    expect(report.listedStacks).toEqual([]);
    expect(report.listedResources).toEqual([]);
  });
});
