// District alerts: one feed on the control board + SNS (email) to the district officer.
// Every alert has a dedupe key, so a condition that persists raises it once per window, not every minute.
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, DISTRICT, TABLE } from './ddb';

const sns = new SNSClient({});
const TOPIC = process.env.ALERTS_TOPIC ?? '';

export type Severity = 'red' | 'amber';

export interface Alert {
  id: string;
  at: string;
  severity: Severity;
  kind: string;
  title: string;
  detail: string;
  refId?: string;
  hospitalId?: string;
  ackBy?: string;
  ackAt?: string;
}

export interface RaiseInput {
  /** Same key within `dedupeMinutes` = same alert, not raised again. */
  key: string;
  dedupeMinutes: number;
  severity: Severity;
  kind: string;
  title: string;
  detail: string;
  refId?: string;
  hospitalId?: string;
}

const epoch = (ms: number) => Math.floor(ms / 1000);

/** Returns the alert, or null if an identical one was raised recently. */
export async function raiseAlert(a: RaiseInput): Promise<Alert | null> {
  const now = Date.now();
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { PK: `ALERTKEY#${a.key}`, SK: 'META', until: now + a.dedupeMinutes * 60_000, ttl: epoch(now) + a.dedupeMinutes * 60 + 3600 },
        ConditionExpression: 'attribute_not_exists(PK) OR #until < :now',
        ExpressionAttributeNames: { '#until': 'until' },
        ExpressionAttributeValues: { ':now': now },
      }),
    );
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return null; // already raised
    throw err;
  }
  const at = new Date(now).toISOString();
  const alert: Alert = {
    id: `${at.replace(/[-:.TZ]/g, '').slice(2, 14)}-${Math.random().toString(36).slice(2, 6)}`,
    at,
    severity: a.severity,
    kind: a.kind,
    title: a.title,
    detail: a.detail,
    refId: a.refId,
    hospitalId: a.hospitalId,
  };
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { PK: `ALERT#${alert.id}`, SK: 'META', type: 'ALERT', ...alert, GSI1PK: `DISTALERT#${DISTRICT}`, GSI1SK: at, ttl: epoch(now) + 7 * 86400 },
    }),
  );
  if (TOPIC) {
    try {
      await sns.send(
        new PublishCommand({
          TopicArn: TOPIC,
          // SNS subjects must be plain ASCII and <= 100 chars
          Subject: `[ShishirSetu ${a.severity.toUpperCase()}] ${a.title}`.replace(/[^\x20-\x7E]/g, '').slice(0, 100),
          Message: `${a.title}\n\n${a.detail}\n\n${a.refId ? `Referral: ${a.refId}\n` : ''}${a.hospitalId ? `Hospital: ${a.hospitalId}\n` : ''}Time: ${at}\nOpen the control room board to act.`,
        }),
      );
    } catch (err) {
      console.error('SNS publish failed (alert is still on the board)', err);
    }
  }
  return alert;
}

export async function listAlerts(limit = 40): Promise<Alert[]> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': `DISTALERT#${DISTRICT}` },
      ScanIndexForward: false,
      Limit: limit,
    }),
  );
  return (out.Items ?? []).map((i) => ({
    id: i.id, at: i.at, severity: i.severity, kind: i.kind, title: i.title, detail: i.detail,
    refId: i.refId, hospitalId: i.hospitalId, ackBy: i.ackBy, ackAt: i.ackAt,
  }));
}

export async function ackAlert(id: string, by: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `ALERT#${id}`, SK: 'META' },
      UpdateExpression: 'SET ackBy = :by, ackAt = :at',
      ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(ackBy)',
      ExpressionAttributeValues: { ':by': by, ':at': new Date().toISOString() },
    }),
  );
}
