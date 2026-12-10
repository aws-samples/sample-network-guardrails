import { AnalysisStatus, CloudOps, ResourceTag, StackAlreadyExistsError, StackDeployError } from '../src/runner/cloud';
import { RunReport, runFullSuite, runSucceeded } from '../src/runner/full-suite';
import { SynthesizedPair, loadRepositoryManifests, planPair, synthesizePair } from '../src/runner/pairs';
import { formatSummary } from '../src/runner/results';

const RUN = '20261029T120000Z-abcdef';

function pairs(...scopeIds: string[]): SynthesizedPair[] {
  return loadRepositoryManifests()
    .manifests.filter((m) => scopeIds.includes(m.expectation.scopeId))
    .map((m) => {
      const plan = planPair(m);
      if (typeof plan === 'string') throw new Error(plan);
      return synthesizePair(plan, RUN);
    });
}

interface Behaviour {
  deployFails?: string[];
  alreadyExists?: string[];
  /** Raw findings per stack name. */
  findings?: Record<string, unknown[]>;
  analysisFails?: string[];
  neverFinishes?: string[];
  destroyFailures?: Record<string, number>;
  deleteAnalysisFails?: boolean;
  dropOutputs?: string[];
}

/** In-memory CloudOps that records every call. */
class FakeCloud implements CloudOps {
  readonly calls: string[] = [];
  readonly created = new Set<string>();
  readonly deleted: string[] = [];
  readonly analyses = new Map<string, string>(); // analysis -> stack
  private destroyAttempts = new Map<string, number>();
  private counter = 0;

  constructor(
    private readonly pairsUnderTest: SynthesizedPair[],
    private readonly b: Behaviour = {},
  ) {}

  private stackFor(scopeId: string): string {
    return scopeId.replace('scope-', '');
  }

  async createStack(stackName: string, _body: string, tags: ResourceTag[]): Promise<void> {
    this.calls.push(`create ${stackName} ${tags[0].value}`);
    if (this.b.alreadyExists?.includes(stackName)) throw new StackAlreadyExistsError(stackName);
    if (this.b.deployFails?.includes(stackName)) throw new StackDeployError(stackName, 'Vpc (AWS::EC2::VPC) CREATE_FAILED: quota');
    this.created.add(stackName);
  }

  async getStackOutputs(stackName: string): Promise<Record<string, string>> {
    const stack = this.pairsUnderTest.flatMap((p) => [p.compliant, p.broken]).find((s) => s.stackName === stackName)!;
    const outputs: Record<string, string> = { [stack.scopeOutputKey]: `scope-${stackName}` };
    for (const id of stack.plantedOutputIds) {
      if (!this.b.dropOutputs?.includes(id)) outputs[id] = `res-${id}`;
    }
    return outputs;
  }

  async deleteStack(stackName: string): Promise<void> {
    this.calls.push(`delete ${stackName}`);
    const n = (this.destroyAttempts.get(stackName) ?? 0) + 1;
    this.destroyAttempts.set(stackName, n);
    if (n <= (this.b.destroyFailures?.[stackName] ?? 0)) throw new Error(`DELETE_FAILED attempt ${n}`);
    this.deleted.push(stackName);
  }

  readonly analysisNames: string[] = [];

  async startAnalysis(scopeId: string, tags: ResourceTag[]): Promise<string> {
    const id = `nis-analysis-${++this.counter}`;
    this.analyses.set(id, this.stackFor(scopeId));
    this.calls.push(`analyze ${this.stackFor(scopeId)}`);
    this.analysisNames.push(tags.find((t) => t.key === 'Name')?.value ?? '');
    return id;
  }

  async getAnalysisStatus(analysisId: string): Promise<{ status: AnalysisStatus; message?: string }> {
    const stack = this.analyses.get(analysisId)!;
    if (this.b.analysisFails?.includes(stack)) return { status: 'failed', message: 'InternalError' };
    if (this.b.neverFinishes?.includes(stack)) return { status: 'running' };
    return { status: 'succeeded' };
  }

  async getAnalysisFindings(analysisId: string): Promise<unknown[]> {
    return this.b.findings?.[this.analyses.get(analysisId)!] ?? [];
  }

  async deleteAnalysis(analysisId: string): Promise<void> {
    this.calls.push(`delete-analysis ${analysisId}`);
    if (this.b.deleteAnalysisFails) throw new Error('AccessDenied');
  }

  async listResourceIdsWithTag(): Promise<Set<string>> {
    return new Set(['eni-ours', 'res-ProdAttachmentAssociation', 'res-DevTgwRouteTable', 'res-DbIngressFromBatch']);
  }
}

function finding(...ids: string[]) {
  return { FindingId: ids.join('/'), FindingComponents: ids.map((id, i) => ({ SequenceNumber: i + 1, Component: { Id: id } })) };
}

const segFindings = {
  GuardrailProdDevSegmentationBroken: [
    finding('eni-ours', 'res-ProdAttachmentAssociation', 'eni-dev'),
    finding('eni-ours', 'res-ProdAttachmentAssociation', 'res-DevTgwRouteTable', 'eni-dev'),
  ],
};

async function run(selected: SynthesizedPair[], cloud: CloudOps, extra: Partial<Parameters<typeof runFullSuite>[0]> = {}): Promise<RunReport> {
  let clock = 0;
  return runFullSuite({
    pairs: selected,
    runId: RUN,
    pollIntervalSeconds: 10,
    analysisTimeoutSeconds: 60,
    keepResources: false,
    cloud,
    interrupt: new AbortController().signal,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    ...extra,
  });
}

describe('Test_Runner full suite', () => {
  test('passes when compliant has zero findings and broken traverses the planted resources', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: segFindings });
    const report = await run(selected, cloud);
    expect(report.pairs[0].compliant.outcome).toBe('pass');
    expect(report.pairs[0].broken.outcome).toBe('pass');
    expect(runSucceeded(report)).toBe(true);
    // Exactly one analysis per fixture, both analysis records deleted, both stacks destroyed.
    expect(cloud.calls.filter((c) => c.startsWith('analyze'))).toHaveLength(2);
    expect(cloud.calls.filter((c) => c.startsWith('delete-analysis'))).toHaveLength(2);
    expect(cloud.deleted.sort()).toEqual(['GuardrailProdDevSegmentationBroken', 'GuardrailProdDevSegmentationCompliant']);
    // Analysis records are deleted before stacks are destroyed.
    const lastAnalysisDelete = cloud.calls.map((c) => c.startsWith('delete-analysis')).lastIndexOf(true);
    const firstStackDelete = cloud.calls.findIndex((c) => c.startsWith('delete Guardrail'));
    expect(lastAnalysisDelete).toBeLessThan(firstStackDelete);
    expect(cloud.calls[0]).toContain(`sample-network-guardrails-test:${RUN}`);
  });

  test('fails the compliant fixture when it has findings, and the broken fixture when no finding traverses the plant', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, {
      findings: {
        GuardrailProdDevSegmentationCompliant: [finding('eni-ours', 'eni-dev')],
        GuardrailProdDevSegmentationBroken: [finding('eni-ours', 'eni-dev')],
      },
    });
    const report = await run(selected, cloud);
    expect(report.pairs[0].compliant.outcome).toBe('fail');
    expect(report.pairs[0].broken.outcome).toBe('fail');
    expect(report.pairs[0].broken.messages.join('\n')).toContain("planted 'ProdAttachmentAssociation' -> res-ProdAttachmentAssociation");
    expect(runSucceeded(report)).toBe(false);
    expect(formatSummary(report)).toMatch(/prod-dev-segmentation\s+fail\s+fail/);
  });

  test('deployment failure errors the pair, skips its analyses, continues other pairs, and still destroys started stacks', async () => {
    const selected = pairs('prod-dev-segmentation', 'database-access');
    const cloud = new FakeCloud(selected, {
      deployFails: ['GuardrailProdDevSegmentationBroken'],
      findings: {
        ...segFindings,
        GuardrailDatabaseAccessBroken: [finding('eni-ours', 'res-DbIngressFromBatch')],
      },
    });
    const report = await run(selected, cloud);
    const seg = report.pairs.find((p) => p.scopeId === 'prod-dev-segmentation')!;
    const db = report.pairs.find((p) => p.scopeId === 'database-access')!;
    expect(seg.broken.outcome).toBe('error');
    expect(seg.broken.messages[0]).toContain('quota');
    expect(seg.compliant.outcome).toBe('error');
    expect(seg.compliant.analysisId).toBe('');
    expect(db.compliant.outcome).toBe('pass');
    expect(db.broken.outcome).toBe('pass');
    expect(cloud.calls.filter((c) => c === 'analyze GuardrailProdDevSegmentationCompliant')).toHaveLength(0);
    // Both segmentation stacks had a deployment started, so both are destroyed.
    expect(cloud.deleted).toEqual(expect.arrayContaining(['GuardrailProdDevSegmentationBroken', 'GuardrailProdDevSegmentationCompliant']));
  });

  test('a pre-existing stack is reported and never destroyed by this run', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { alreadyExists: ['GuardrailProdDevSegmentationCompliant'] });
    const report = await run(selected, cloud);
    expect(report.pairs[0].compliant.outcome).toBe('error');
    expect(cloud.deleted).toEqual(['GuardrailProdDevSegmentationBroken']);
  });

  test('analysis failure and timeout are errors, distinct from fail', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, {
      analysisFails: ['GuardrailProdDevSegmentationCompliant'],
      neverFinishes: ['GuardrailProdDevSegmentationBroken'],
    });
    const report = await run(selected, cloud);
    expect(report.pairs[0].compliant.outcome).toBe('error');
    expect(report.pairs[0].compliant.messages.join()).toContain('failed for stack GuardrailProdDevSegmentationCompliant: InternalError');
    expect(report.pairs[0].broken.outcome).toBe('error');
    expect(report.pairs[0].broken.messages.join()).toMatch(/nis-analysis-\d .*timed out: not succeeded after 60s/);
  });

  test('missing Planted_Violation output fails the pair without starting analyses', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { dropOutputs: ['DevTgwRouteTable'] });
    const report = await run(selected, cloud);
    expect(report.pairs[0].broken.outcome).toBe('fail');
    expect(report.pairs[0].broken.messages[0]).toContain("'DevTgwRouteTable' is not an output of broken stack GuardrailProdDevSegmentationBroken");
    expect(cloud.calls.some((c) => c.startsWith('analyze'))).toBe(false);
  });

  test('malformed raw findings fail the fixture rather than being evaluated partially', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: { GuardrailProdDevSegmentationBroken: [{ FindingId: 'm', FindingComponents: [{}] }] } });
    const report = await run(selected, cloud);
    expect(report.pairs[0].broken.outcome).toBe('fail');
    expect(report.pairs[0].broken.messages.join()).toContain('malformed path component');
  });

  test('destroy is retried up to 3 attempts; persistent failures fail the run', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, {
      findings: segFindings,
      destroyFailures: { GuardrailProdDevSegmentationCompliant: 2, GuardrailProdDevSegmentationBroken: 5 },
    });
    const report = await run(selected, cloud);
    expect(cloud.calls.filter((c) => c === 'delete GuardrailProdDevSegmentationCompliant')).toHaveLength(3);
    expect(cloud.calls.filter((c) => c === 'delete GuardrailProdDevSegmentationBroken')).toHaveLength(3);
    expect(report.cleanup.failedStacks).toEqual([{ stackName: 'GuardrailProdDevSegmentationBroken', error: 'DELETE_FAILED attempt 3' }]);
    expect(runSucceeded(report)).toBe(false);
  });

  test('analysis record deletion failure is reported and fails the run, but stacks are still destroyed', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: segFindings, deleteAnalysisFails: true });
    const report = await run(selected, cloud);
    expect(report.cleanup.failedAnalyses).toHaveLength(2);
    expect(cloud.deleted).toHaveLength(2);
    expect(runSucceeded(report)).toBe(false);
  });

  test('analyses get a readable Name tag', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: segFindings });
    await run(selected, cloud);
    expect(cloud.analysisNames.sort()).toEqual([
      'guardrail prod-dev-segmentation: GuardrailProdDevSegmentationBroken',
      'guardrail prod-dev-segmentation: GuardrailProdDevSegmentationCompliant',
    ]);
  });

  test('an interrupted run cleans up even when resources would be kept (deploy)', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { neverFinishes: ['GuardrailProdDevSegmentationCompliant'] });
    const controller = new AbortController();
    const report = await run(selected, cloud, {
      keepResources: true,
      interrupt: controller.signal,
      sleep: async () => controller.abort(),
    });
    expect(report.cleanup.skipped).toBe(false);
    expect(cloud.deleted).toHaveLength(2);
  });

  test('--keep-resources skips all deletion and lists kept stacks', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: segFindings });
    const lines: string[] = [];
    const report = await run(selected, cloud, { keepResources: true, log: (l) => lines.push(l) });
    expect(cloud.calls.some((c) => c.startsWith('delete'))).toBe(false);
    expect(report.cleanup.keptStacks.sort()).toEqual(['GuardrailProdDevSegmentationBroken', 'GuardrailProdDevSegmentationCompliant']);
    expect(lines.join('\n')).toContain(`kept stack GuardrailProdDevSegmentationBroken (run identifier ${RUN})`);
  });

  test('an interrupt before deployment starts nothing new and reports the run as not successful', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { findings: segFindings });
    const controller = new AbortController();
    controller.abort();
    const report = await run(selected, cloud, { interrupt: controller.signal });
    expect(cloud.calls.some((c) => c.startsWith('create'))).toBe(false);
    expect(report.interrupted).toBe(true);
    expect(runSucceeded(report)).toBe(false);
  });

  test('an interrupt during analysis polling stops polling and still cleans up', async () => {
    const selected = pairs('prod-dev-segmentation');
    const cloud = new FakeCloud(selected, { neverFinishes: ['GuardrailProdDevSegmentationCompliant', 'GuardrailProdDevSegmentationBroken'] });
    const controller = new AbortController();
    let polls = 0;
    const report = await run(selected, cloud, {
      interrupt: controller.signal,
      sleep: async () => {
        if (++polls === 2) controller.abort();
      },
    });
    expect(report.pairs[0].compliant.outcome).toBe('error');
    expect(report.pairs[0].compliant.messages.join()).toContain('run interrupted');
    expect(cloud.deleted).toHaveLength(2);
    expect(cloud.calls.filter((c) => c.startsWith('delete-analysis'))).toHaveLength(2);
  });
});
