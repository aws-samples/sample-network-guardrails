/** A tag applied to stacks and analysis records. */
export interface ResourceTag {
  readonly key: string;
  readonly value: string;
}

export type AnalysisStatus = 'running' | 'succeeded' | 'failed';

/** Raised when CreateStack fails because a stack with that name already exists. */
export class StackAlreadyExistsError extends Error {
  constructor(public readonly stackName: string) {
    super(
      `stack '${stackName}' already exists, probably from an earlier 'npm run deploy'; it is left untouched. Run 'npm run destroy' first`,
    );
    this.name = 'StackAlreadyExistsError';
  }
}

/** Raised when a stack fails to deploy; `reason` is the first resource failure reported by CloudFormation. */
export class StackDeployError extends Error {
  constructor(
    public readonly stackName: string,
    public readonly reason: string,
  ) {
    super(`deployment of stack '${stackName}' failed: ${reason}`);
    this.name = 'StackDeployError';
  }
}

/**
 * AWS operations used by the Test_Runner. The production implementation is
 * AwsCloudOps; unit tests supply an in-memory fake.
 */
export interface CloudOps {
  /** Creates a stack and waits for CREATE_COMPLETE. */
  createStack(stackName: string, templateBody: string, tags: ResourceTag[], signal: AbortSignal): Promise<void>;
  getStackOutputs(stackName: string): Promise<Record<string, string>>;
  /** Deletes a stack and waits for DELETE_COMPLETE, failing after `timeoutSeconds`. */
  deleteStack(stackName: string, timeoutSeconds: number): Promise<void>;
  startAnalysis(scopeId: string, tags: ResourceTag[]): Promise<string>;
  getAnalysisStatus(analysisId: string): Promise<{ status: AnalysisStatus; message?: string }>;
  getAnalysisFindings(analysisId: string): Promise<unknown[]>;
  deleteAnalysis(analysisId: string): Promise<void>;
  /** IDs of every EC2 resource that carries tag `key` with exactly `value`. */
  listResourceIdsWithTag(key: string, value: string): Promise<Set<string>>;
}
