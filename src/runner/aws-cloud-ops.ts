import {
  AlreadyExistsException,
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  DescribeStacksCommand,
  StackEvent,
  waitUntilStackCreateComplete,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import {
  DeleteNetworkInsightsAccessScopeAnalysisCommand,
  DescribeNetworkInsightsAccessScopeAnalysesCommand,
  DescribeTagsCommand,
  EC2Client,
  GetNetworkInsightsAccessScopeAnalysisFindingsCommand,
  StartNetworkInsightsAccessScopeAnalysisCommand,
} from '@aws-sdk/client-ec2';
import { randomUUID } from 'crypto';
import { AnalysisStatus, CloudOps, ResourceTag, StackAlreadyExistsError, StackDeployError } from './cloud';

/** CloudFormation's limit for an inline TemplateBody. */
const MAX_TEMPLATE_BODY_BYTES = 51200;
const CREATE_TIMEOUT_SECONDS = 3600;

/** CloudOps backed by the AWS SDK for JavaScript v3. */
export class AwsCloudOps implements CloudOps {
  private readonly cfn: CloudFormationClient;
  private readonly ec2: EC2Client;

  constructor(region?: string) {
    this.cfn = new CloudFormationClient({ region });
    this.ec2 = new EC2Client({ region });
  }

  async createStack(stackName: string, templateBody: string, tags: ResourceTag[], signal: AbortSignal): Promise<void> {
    if (Buffer.byteLength(templateBody, 'utf8') > MAX_TEMPLATE_BODY_BYTES) {
      throw new StackDeployError(stackName, `template exceeds ${MAX_TEMPLATE_BODY_BYTES} bytes`);
    }
    try {
      await this.cfn.send(
        new CreateStackCommand({
          StackName: stackName,
          TemplateBody: templateBody,
          Tags: tags.map((t) => ({ Key: t.key, Value: t.value })),
          OnFailure: 'DO_NOTHING',
        }),
      );
    } catch (e) {
      if (e instanceof AlreadyExistsException) {
        throw new StackAlreadyExistsError(stackName);
      }
      throw new StackDeployError(stackName, (e as Error).message);
    }
    try {
      await waitUntilStackCreateComplete(
        { client: this.cfn, maxWaitTime: CREATE_TIMEOUT_SECONDS, minDelay: 10, maxDelay: 30, abortSignal: signal },
        { StackName: stackName },
      );
    } catch (e) {
      if (signal.aborted) {
        throw new StackDeployError(stackName, 'deployment interrupted by a termination signal');
      }
      throw new StackDeployError(stackName, await this.failureReason(stackName, e as Error));
    }
  }

  private async failureReason(stackName: string, fallback: Error): Promise<string> {
    try {
      const events: StackEvent[] = [];
      let token: string | undefined;
      do {
        const page = await this.cfn.send(new DescribeStackEventsCommand({ StackName: stackName, NextToken: token }));
        events.push(...(page.StackEvents ?? []));
        token = page.NextToken;
      } while (token && events.length < 500);
      const failures = events
        .filter((e) => e.ResourceStatus?.endsWith('_FAILED') && e.LogicalResourceId !== stackName)
        .filter((e) => !/cancelled/i.test(e.ResourceStatusReason ?? ''))
        .reverse(); // oldest first
      if (failures.length > 0) {
        const f = failures[0];
        return `${f.LogicalResourceId} (${f.ResourceType}) ${f.ResourceStatus}: ${f.ResourceStatusReason}`;
      }
    } catch {
      // Fall through to the waiter error.
    }
    return fallback.message;
  }

  async getStackOutputs(stackName: string): Promise<Record<string, string>> {
    const result = await this.cfn.send(new DescribeStacksCommand({ StackName: stackName }));
    const outputs = result.Stacks?.[0]?.Outputs ?? [];
    return Object.fromEntries(outputs.filter((o) => o.OutputKey).map((o) => [o.OutputKey as string, o.OutputValue ?? '']));
  }

  async deleteStack(stackName: string, timeoutSeconds: number): Promise<void> {
    await this.cfn.send(new DeleteStackCommand({ StackName: stackName }));
    const result = await waitUntilStackDeleteComplete(
      { client: this.cfn, maxWaitTime: timeoutSeconds, minDelay: 10, maxDelay: 30 },
      { StackName: stackName },
    ).catch((e: Error) => {
      throw new Error(`stack '${stackName}' was not deleted: ${e.message}`);
    });
    if (result.state !== 'SUCCESS') {
      throw new Error(`stack '${stackName}' was not deleted: waiter state ${result.state}`);
    }
  }

  async startAnalysis(scopeId: string, tags: ResourceTag[]): Promise<string> {
    const result = await this.ec2.send(
      new StartNetworkInsightsAccessScopeAnalysisCommand({
        NetworkInsightsAccessScopeId: scopeId,
        ClientToken: randomUUID(),
        TagSpecifications: [
          {
            ResourceType: 'network-insights-access-scope-analysis',
            Tags: tags.map((t) => ({ Key: t.key, Value: t.value })),
          },
        ],
      }),
    );
    const id = result.NetworkInsightsAccessScopeAnalysis?.NetworkInsightsAccessScopeAnalysisId;
    if (!id) {
      throw new Error(`StartNetworkInsightsAccessScopeAnalysis returned no analysis ID for scope '${scopeId}'`);
    }
    return id;
  }

  async getAnalysisStatus(analysisId: string): Promise<{ status: AnalysisStatus; message?: string }> {
    const result = await this.ec2.send(
      new DescribeNetworkInsightsAccessScopeAnalysesCommand({ NetworkInsightsAccessScopeAnalysisIds: [analysisId] }),
    );
    const analysis = result.NetworkInsightsAccessScopeAnalyses?.[0];
    const status = analysis?.Status;
    if (status !== 'running' && status !== 'succeeded' && status !== 'failed') {
      throw new Error(`analysis '${analysisId}' has unexpected status '${status}'`);
    }
    return { status, message: analysis?.StatusMessage };
  }

  async getAnalysisFindings(analysisId: string): Promise<unknown[]> {
    const findings: unknown[] = [];
    let token: string | undefined;
    do {
      const page = await this.ec2.send(
        new GetNetworkInsightsAccessScopeAnalysisFindingsCommand({
          NetworkInsightsAccessScopeAnalysisId: analysisId,
          MaxResults: 100,
          NextToken: token,
        }),
      );
      findings.push(...(page.AnalysisFindings ?? []));
      token = page.NextToken;
    } while (token);
    return findings;
  }

  async deleteAnalysis(analysisId: string): Promise<void> {
    await this.ec2.send(
      new DeleteNetworkInsightsAccessScopeAnalysisCommand({ NetworkInsightsAccessScopeAnalysisId: analysisId }),
    );
  }

  async listResourceIdsWithTag(key: string, value: string): Promise<Set<string>> {
    const ids = new Set<string>();
    let token: string | undefined;
    do {
      const page = await this.ec2.send(
        new DescribeTagsCommand({
          Filters: [
            { Name: 'key', Values: [key] },
            { Name: 'value', Values: [value] },
          ],
          MaxResults: 1000,
          NextToken: token,
        }),
      );
      for (const tag of page.Tags ?? []) {
        if (tag.ResourceId && tag.Value === value) {
          ids.add(tag.ResourceId);
        }
      }
      token = page.NextToken;
    } while (token);
    return ids;
  }
}
