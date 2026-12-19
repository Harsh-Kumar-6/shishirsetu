import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { CancelReasonCode, Hold, Isbar, Referral, ReferralEvent, ReferralState } from '../shared/types';
import { ddb, gsi, key, TABLE, withTxnRetry } from './ddb';
import { HttpError } from './http';

type Item = Record<string, any>;

const ID_ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O (easy to read out on a phone call)

/** e.g. R-7KQ2-M9XD: 8 random chars from a secure source (34^8 ≈ 1.8e12), so bursts never collide. */
export function newReferralId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const c = [...bytes].map((b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
  return `R-${c.slice(0, 4)}-${c.slice(4)}`;
}

/** GSI1 sort key for the district board; rewritten on every state change. */
export const boardSortKey = (state: ReferralState, at: string) => `${state}#${at}`;

export function toReferral(it: Item): Referral {
  return {
    id: it.id,
    state: it.state,
    priority: it.priority,
    needs: it.needs,
    patient: it.patient,
    fromHospitalId: it.fromHospitalId,
    toHospitalId: it.toHospitalId,
    holdAttempt: it.holdAttempt ?? 0,
    excluded: it.excluded ?? [],
    preferredHospitalId: it.preferredHospitalId,
    ambulanceId: it.ambulanceId,
    etaPickupAt: it.etaPickupAt,
    etaArrivalAt: it.etaArrivalAt,
    etaSource: it.etaSource,
    watch: it.watch,
    resumeState: it.resumeState,
    sagaRun: it.sagaRun,
    cancelReason: it.cancelReason,
    cancelReasonCode: it.cancelReasonCode,
    cancelledBy: it.cancelledBy,
    cancelledAt: it.cancelledAt,
    isbarUpdatedAt: it.isbarUpdatedAt,
    createdBy: it.createdBy,
    createdAt: it.createdAt,
    updatedAt: it.updatedAt,
  };
}

export function eventItem(refId: string, e: ReferralEvent): Item {
  return { ...key.refEvt(refId, e.at), type: 'EVT', ...e };
}

export async function getReferral(id: string): Promise<Referral> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: key.ref(id), ConsistentRead: true }));
  if (!out.Item) throw new HttpError(404, 'NOT_FOUND', `No referral ${id}`);
  return toReferral(out.Item);
}

export async function getReferralDetail(id: string) {
  const [rows, hold] = await Promise.all([
    ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `REF#${id}` },
        ConsistentRead: true,
      }),
    ),
    ddb.send(new GetCommand({ TableName: TABLE, Key: key.hold(id), ConsistentRead: true })),
  ]);
  const meta = rows.Items?.find((i) => i.SK === 'META');
  if (!meta) throw new HttpError(404, 'NOT_FOUND', `No referral ${id}`);
  const events: ReferralEvent[] = (rows.Items ?? [])
    .filter((i) => String(i.SK).startsWith('EVT#'))
    .map((i) => ({ at: i.at, from: i.from, to: i.to, by: i.by, detail: i.detail }));
  const isbarRow = rows.Items?.find((i) => i.SK === 'ISBAR');
  const isbar: Isbar | null = isbarRow
    ? {
        situation: isbarRow.situation ?? '',
        background: isbarRow.background ?? '',
        assessment: isbarRow.assessment ?? '',
        recommendation: isbarRow.recommendation ?? '',
        medsGiven: isbarRow.medsGiven ?? [],
        enRoute: isbarRow.enRoute ?? [],
        updatedAt: isbarRow.updatedAt,
        updatedBy: isbarRow.updatedBy,
      }
    : null;
  return {
    referral: toReferral(meta),
    events,
    hold: (hold.Item as Hold | undefined) ?? null,
    isbar,
  };
}

export async function createReferral(r: Referral): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...key.ref(r.id),
        type: 'REF',
        ...r,
        GSI1PK: gsi.districtReferrals(),
        GSI1SK: boardSortKey(r.state, r.updatedAt),
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: eventItem(r.id, {
        at: r.createdAt,
        from: null,
        to: r.state,
        by: r.createdBy,
        detail: `${r.priority} · needs ${r.needs.ward}${r.needs.equipment.length ? ' + ' + r.needs.equipment.join(', ') : ''}`,
      }),
    }),
  );
}

/** Newest first. Control room sees all; others only referrals from or to their hospital. */
export async function listReferrals(hospitalId: string | null, limit = 200): Promise<Referral[]> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': gsi.districtReferrals() },
    }),
  );
  return (out.Items ?? [])
    .map(toReferral)
    .filter((r) => !hospitalId || r.fromHospitalId === hospitalId || r.toHospitalId === hospitalId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

/** Offer task token is server-only: never returned to clients. */
export async function getOfferToken(id: string): Promise<string | undefined> {
  const out = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: key.ref(id), ConsistentRead: true, ProjectionExpression: 'offerToken' }),
  );
  return out.Item?.offerToken;
}

/** Saga stores the token for the offer it is waiting on, only if the offer is still open. */
export async function storeOfferToken(id: string, hospitalId: string, token: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.ref(id),
        UpdateExpression: 'SET offerToken = :t',
        ConditionExpression: '#state = :soft AND toHospitalId = :h',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':t': token, ':soft': 'SOFT_HOLD', ':h': hospitalId },
      }),
    );
    return true;
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

export interface CancelMeta {
  cancelReason: string;
  cancelReasonCode?: CancelReasonCode;
  cancelledBy: string;
}

/**
 * State change for a referral that holds no bed (MATCHING <-> ESCALATED, -> CANCELLED).
 * Returns false if the referral was no longer in `from` (someone else moved it first).
 */
export async function transitionState(
  id: string,
  from: ReferralState,
  to: ReferralState,
  by: string,
  detail: string,
  cancelMeta?: CancelMeta,
): Promise<boolean> {
  const at = new Date().toISOString();
  const extraSet = cancelMeta
    ? `, cancelReason = :cr, cancelledBy = :cb, cancelledAt = :at${cancelMeta.cancelReasonCode ? ', cancelReasonCode = :crc' : ''}`
    : '';
  const extraVals = cancelMeta
    ? {
        ':cr': cancelMeta.cancelReason,
        ':cb': cancelMeta.cancelledBy,
        ...(cancelMeta.cancelReasonCode ? { ':crc': cancelMeta.cancelReasonCode } : {}),
      }
    : {};
  try {
    await withTxnRetry(() =>
      ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: TABLE,
                Key: key.ref(id),
                UpdateExpression: `SET #state = :to, updatedAt = :at, GSI1SK = :g${extraSet}`,
                ConditionExpression: '#state = :from',
                ExpressionAttributeNames: { '#state': 'state' },
                ExpressionAttributeValues: { ':to': to, ':from': from, ':at': at, ':g': boardSortKey(to, at), ...extraVals },
              },
            },
            { Put: { TableName: TABLE, Item: eventItem(id, { at, from, to, by, detail }) } },
          ],
        }),
      ),
    );
    return true;
  } catch (err) {
    const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
    if (reasons?.[0]?.Code === 'ConditionalCheckFailed') return false;
    throw err;
  }
}
