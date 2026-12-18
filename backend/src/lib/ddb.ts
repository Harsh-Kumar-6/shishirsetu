import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export const TABLE = process.env.TABLE_NAME ?? '';
export const DISTRICT = process.env.DISTRICT ?? 'north';

/** Single-table keys. See section 11 of the approach doc. */
export const key = {
  hosp: (id: string) => ({ PK: `HOSP#${id}`, SK: 'META' }),
  cap: (id: string, ward: string) => ({ PK: `HOSP#${id}`, SK: `CAP#${ward}` }),
  dept: (id: string, code: string) => ({ PK: `HOSP#${id}`, SK: `DEPT#${code}` }),
  equip: (id: string, code: string) => ({ PK: `HOSP#${id}`, SK: `EQUIP#${code}` }),
  ref: (id: string) => ({ PK: `REF#${id}`, SK: 'META' }),
  refEvt: (id: string, at: string) => ({
    PK: `REF#${id}`,
    SK: `EVT#${at}#${Math.random().toString(36).slice(2, 6)}`,
  }),
  hold: (refId: string) => ({ PK: `HOLD#${refId}`, SK: 'META' }),
  amb: (id: string) => ({ PK: `AMB#${id}`, SK: 'META' }),
};

/** GSI1: district-wide reads (hospital snapshot, active referrals board). GSI2: free ambulances. */
export const gsi = {
  districtHospitals: (d = DISTRICT) => `DISTHOSP#${d}`,
  districtReferrals: (d = DISTRICT) => `DIST#${d}`,
  ambulanceStatus: (s: string) => `AMBSTATUS#${s}`,
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function isTxnRetryable(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
  if (e?.name === 'TransactionConflictException' || e?.name === 'ThrottlingException') return true;
  if (e?.name === 'ProvisionedThroughputExceededException') return true;
  if (e?.name === 'TransactionCanceledException') {
    const codes = (e.CancellationReasons ?? []).map((r) => r.Code);
    // Only retry when nothing failed for a real (business) reason.
    return codes.some((c) => c === 'TransactionConflict' || c === 'ThrottlingError') &&
      !codes.includes('ConditionalCheckFailed');
  }
  return false;
}

/** Retries transaction conflicts (many writers racing on one hot capacity row) with jittered backoff. */
export async function withTxnRetry<T>(fn: () => Promise<T>, tries = 12): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries - 1 || !isTxnRetryable(err)) throw err;
      await sleep(Math.random() * Math.min(1000, 25 * 2 ** i));
    }
  }
}
