import { DescribeAddressesCommand, DescribeVpcsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { CHECKED_QUOTAS, QuotaStatus } from './quotas';

async function countVpcs(ec2: EC2Client): Promise<number> {
  let count = 0;
  let token: string | undefined;
  do {
    const page = await ec2.send(new DescribeVpcsCommand({ NextToken: token, MaxResults: 1000 }));
    count += page.Vpcs?.length ?? 0;
    token = page.NextToken;
  } while (token);
  return count;
}

async function countAddresses(ec2: EC2Client): Promise<number> {
  const result = await ec2.send(new DescribeAddressesCommand({}));
  return result.Addresses?.length ?? 0;
}

/**
 * Reads the applied quota and current usage for every checked quota. Falls back
 * to the AWS default when the applied value cannot be read (for example when the
 * caller lacks servicequotas:GetServiceQuota). Usage errors propagate.
 */
export async function readQuotaStatus(region: string, needs: Map<string, number>): Promise<QuotaStatus[]> {
  const ec2 = new EC2Client({ region });
  const sq = new ServiceQuotasClient({ region });
  const usage: Record<string, () => Promise<number>> = {
    'AWS::EC2::VPC': () => countVpcs(ec2),
    'AWS::EC2::EIP': () => countAddresses(ec2),
  };
  const statuses: QuotaStatus[] = [];
  for (const quota of CHECKED_QUOTAS) {
    let limit = quota.awsDefault;
    let assumedDefault = true;
    try {
      const result = await sq.send(new GetServiceQuotaCommand({ ServiceCode: quota.serviceCode, QuotaCode: quota.quotaCode }));
      if (typeof result.Quota?.Value === 'number') {
        limit = result.Quota.Value;
        assumedDefault = false;
      }
    } catch {
      // Keep the AWS default.
    }
    statuses.push({
      quota,
      needed: needs.get(quota.quotaCode) ?? 0,
      inUse: await usage[quota.resourceType](),
      limit,
      assumedDefault,
    });
  }
  return statuses;
}
