// Reads the deployed stack's outputs so no script or frontend config hard-codes IDs or URLs.
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { resolve } from 'node:path';

// Local secrets (demo password) live in backend/.env, which is gitignored.
try {
  process.loadEnvFile(resolve(import.meta.dirname, '../.env'));
} catch {
  /* no .env yet: seed creates one */
}

export interface StackOutputs {
  ApiUrl: string;
  UserPoolId: string;
  UserPoolClientId: string;
  TableName: string;
  Region: string;
  SagaArn: string;
  PolicyStoreId: string;
  EventsHttp: string;
  EventsRealtime: string;
}

export async function stackOutputs(): Promise<StackOutputs> {
  const StackName = process.env.STACK_NAME ?? 'shishirsetu';
  const region = process.env.AWS_REGION ?? 'us-east-1';
  const cf = new CloudFormationClient({ region });
  const out = await cf.send(new DescribeStacksCommand({ StackName }));
  const outputs = Object.fromEntries(
    (out.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]),
  ) as unknown as StackOutputs;
  // lib/ddb.ts reads these at import time, so set them before importing it.
  process.env.TABLE_NAME = outputs.TableName;
  process.env.AWS_REGION = outputs.Region;
  if (outputs.PolicyStoreId) process.env.POLICY_STORE_ID = outputs.PolicyStoreId;
  return outputs;
}
