// Clinical handover (ISBAR) stored as SK=ISBAR under PK=REF#<id>.
// Updating ISBAR also bumps isbarUpdatedAt on REF#<id> META in the same transaction so the
// existing DynamoDB Stream -> Pipe -> AppSync Events broadcast pushes live updates automatically.
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { EnRouteEntry, Isbar, MedGiven } from '../shared/types';
import { ddb, key, TABLE, withTxnRetry } from './ddb';

const isbarKey = (refId: string) => ({ PK: `REF#${refId}`, SK: 'ISBAR' });

export function mergeIsbar(
  existing: Isbar | null,
  input: { situation: string; background: string; assessment: string; recommendation: string; medsGiven: (Omit<MedGiven, 'by'> & { by?: string })[] },
  by: string,
  at: string,
): Isbar {
  return {
    situation: input.situation.trim(),
    background: input.background.trim(),
    assessment: input.assessment.trim(),
    recommendation: input.recommendation.trim(),
    medsGiven: input.medsGiven.map((m) => ({
      id: m.id,
      drug: m.drug.trim(),
      dose: m.dose.trim(),
      ...(m.route?.trim() ? { route: m.route.trim() } : {}),
      at: m.at,
      by: m.by ?? by,
    })),
    enRoute: existing?.enRoute ?? [],
    updatedAt: at,
    updatedBy: by,
  };
}

export function appendEnRoute(existing: Isbar | null, entry: EnRouteEntry, at: string): { isbar: Isbar; added: boolean } {
  const base: Isbar = existing ?? {
    situation: '',
    background: '',
    assessment: '',
    recommendation: '',
    medsGiven: [],
    enRoute: [],
    updatedAt: at,
    updatedBy: entry.by,
  };
  if (base.enRoute.some((e) => e.id === entry.id)) {
    return { isbar: base, added: false };
  }
  return {
    isbar: { ...base, enRoute: [...base.enRoute, entry], updatedAt: at, updatedBy: entry.by },
    added: true,
  };
}

export async function getIsbar(refId: string): Promise<Isbar | null> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: isbarKey(refId), ConsistentRead: true }));
  if (!out.Item) return null;
  const it = out.Item;
  return {
    situation: it.situation ?? '',
    background: it.background ?? '',
    assessment: it.assessment ?? '',
    recommendation: it.recommendation ?? '',
    medsGiven: it.medsGiven ?? [],
    enRoute: it.enRoute ?? [],
    updatedAt: it.updatedAt,
    updatedBy: it.updatedBy,
  };
}

export async function saveIsbar(
  refId: string,
  input: { situation: string; background: string; assessment: string; recommendation: string; medsGiven: (Omit<MedGiven, 'by'> & { by?: string })[] },
  by: string,
): Promise<Isbar> {
  const at = new Date().toISOString();
  const existing = await getIsbar(refId);
  const next = mergeIsbar(existing, input, by, at);
  await withTxnRetry(() =>
    ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { ...isbarKey(refId), type: 'ISBAR', ...next },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.ref(refId),
              UpdateExpression: 'SET isbarUpdatedAt = :at, updatedAt = :at',
              ConditionExpression: 'attribute_exists(PK)',
              ExpressionAttributeValues: { ':at': at },
            },
          },
        ],
      }),
    ),
  );
  return next;
}

export async function appendEnRouteEntry(refId: string, entry: EnRouteEntry): Promise<Isbar> {
  const at = new Date().toISOString();
  const existing = await getIsbar(refId);
  const { isbar: next, added } = appendEnRoute(existing, entry, at);
  if (!added) return next;
  await withTxnRetry(() =>
    ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: { ...isbarKey(refId), type: 'ISBAR', ...next },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.ref(refId),
              UpdateExpression: 'SET isbarUpdatedAt = :at, updatedAt = :at',
              ConditionExpression: 'attribute_exists(PK)',
              ExpressionAttributeValues: { ':at': at },
            },
          },
        ],
      }),
    ),
  );
  return next;
}
