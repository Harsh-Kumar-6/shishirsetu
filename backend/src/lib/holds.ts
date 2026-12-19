// The race-free bed hold (sections 07 and 08 of the approach doc).
// Every change to a hold is ONE DynamoDB transaction over: the ward's counters, the hold row,
// the referral's state and an event row. Either all four change or none do.
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { Hold, ReferralState, Ward } from '../shared/types';
import { ddb, key, TABLE, withTxnRetry } from './ddb';
import { HttpError } from './http';
import { boardSortKey, eventItem, getReferral, type CancelMeta } from './referrals';

export const HOLD_SECONDS = 180; // 3-minute offer window

type CancelReason = { Code?: string; Item?: Record<string, any> };

function cancelReasons(err: unknown): CancelReason[] | null {
  const e = err as { name?: string; CancellationReasons?: CancelReason[] };
  return e?.name === 'TransactionCanceledException' ? (e.CancellationReasons ?? []) : null;
}

const failed = (r?: CancelReason) => r?.Code === 'ConditionalCheckFailed';
const oldItem = (r?: CancelReason) => (r?.Item ? unmarshall(r.Item as any) : undefined);

export type HoldResult =
  | { won: true; hold: Hold; replay: boolean }
  | { won: false; reason: 'NO_BED' };

/**
 * Reserve one bed for a referral. Exactly one of two racing referrals wins the last bed:
 *   cap:  available -= 1, held += 1   IF available > 0
 *   hold: put                          IF no active hold exists for this referral
 *   ref:  MATCHING -> SOFT_HOLD        IF state = MATCHING
 * Idempotent: retrying the same (referralId, attempt) after success returns the same hold.
 */
export async function placeHold(
  refId: string,
  attempt: number,
  hospitalId: string,
  ward: Ward,
  by: string,
  holdSeconds = HOLD_SECONDS,
): Promise<HoldResult> {
  const now = new Date();
  const at = now.toISOString();
  const hold: Hold = {
    refId,
    hospitalId,
    ward,
    attempt,
    status: 'ACTIVE',
    expiresAt: new Date(now.getTime() + holdSeconds * 1000).toISOString(),
    createdAt: at,
  };
  try {
    await withTxnRetry(() =>
      ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: TABLE,
                Key: key.cap(hospitalId, ward),
                UpdateExpression:
                  'SET available = available - :one, held = held + :one, ver = ver + :one, updatedAt = :at',
                ConditionExpression: 'available > :zero',
                ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':at': at },
              },
            },
            {
              Put: {
                TableName: TABLE,
                Item: { ...key.hold(refId), type: 'HOLD', ...hold },
                ConditionExpression: 'attribute_not_exists(PK) OR #status = :released',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: { ':released': 'RELEASED' },
                ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
              },
            },
            {
              Update: {
                TableName: TABLE,
                Key: key.ref(refId),
                UpdateExpression:
                  'SET #state = :soft, toHospitalId = :h, holdAttempt = :attempt, updatedAt = :at, GSI1SK = :g',
                ConditionExpression: '#state = :matching',
                ExpressionAttributeNames: { '#state': 'state' },
                ExpressionAttributeValues: {
                  ':soft': 'SOFT_HOLD',
                  ':matching': 'MATCHING',
                  ':h': hospitalId,
                  ':attempt': attempt,
                  ':at': at,
                  ':g': boardSortKey('SOFT_HOLD', at),
                },
                ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
              },
            },
            {
              Put: {
                TableName: TABLE,
                Item: eventItem(refId, {
                  at,
                  from: 'MATCHING',
                  to: 'SOFT_HOLD',
                  by,
                  detail: `bed held · ${hospitalId} ${ward} · attempt ${attempt} · ${holdSeconds / 60}-min offer`,
                }),
              },
            },
          ],
        }),
      ),
    );
    return { won: true, hold, replay: false };
  } catch (err) {
    const reasons = cancelReasons(err);
    if (!reasons) throw err;
    const [cap, holdRow, ref] = reasons;
    const prev = oldItem(holdRow) as Hold | undefined;
    if (failed(holdRow) && prev?.status === 'ACTIVE') {
      if (prev.attempt === attempt && prev.hospitalId === hospitalId && prev.ward === ward) {
        return { won: true, hold: prev, replay: true }; // retry of a request that already won
      }
      throw new HttpError(409, 'ALREADY_HELD', `Referral ${refId} already holds a bed at ${prev.hospitalId}`);
    }
    if (failed(ref)) {
      const state = oldItem(ref)?.state;
      if (!state) throw new HttpError(404, 'NOT_FOUND', `No referral ${refId}`);
      throw new HttpError(409, 'BAD_STATE', `Referral is ${state}, not MATCHING`, { state });
    }
    if (failed(cap)) return { won: false, reason: 'NO_BED' };
    throw err;
  }
}

async function getActiveHold(refId: string): Promise<Hold | null> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: key.hold(refId), ConsistentRead: true }));
  const h = out.Item as Hold | undefined;
  return h && h.status === 'ACTIVE' ? h : null;
}

/** States in which a referral can still own a bed hold. */
const HOLDING_STATES: ReferralState[] = ['SOFT_HOLD', 'CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'REROUTING'];

/**
 * Give the bed back (decline, 3-min timeout, patient worse, bed lost, cancel).
 *   hold: ACTIVE -> RELEASED   cap: available += 1, held -= 1   ref: <from> -> nextState
 * Idempotent: releasing an already-released hold is a no-op.
 */
export interface ReleaseOptions {
  /** Release only if the referral is in one of these states (otherwise a no-op that reports the state). */
  onlyFrom?: ReferralState[];
  /** Never offer this hospital to this referral again (it declined or did not answer). */
  excludeHospital?: boolean;
  /** Recorded on the referral header when cancelling. */
  cancelMeta?: CancelMeta;
}

export async function releaseHold(
  refId: string,
  by: string,
  reason: string,
  nextState: ReferralState = 'MATCHING',
  opts: ReleaseOptions = {},
): Promise<{ released: boolean; state: ReferralState }> {
  return withTxnRetry(async () => {
    const hold = await getActiveHold(refId);
    const ref = await getReferral(refId);
    if (!hold) return { released: false, state: ref.state };
    if (opts.onlyFrom && !opts.onlyFrom.includes(ref.state)) return { released: false, state: ref.state };
    if (!HOLDING_STATES.includes(ref.state)) {
      throw new HttpError(409, 'BAD_STATE', `Referral is ${ref.state}; nothing to release`, { state: ref.state });
    }
    const exclude = opts.excludeHospital
      ? { expr: ', excluded = list_append(if_not_exists(excluded, :empty), :ex)', vals: { ':empty': [], ':ex': [hold.hospitalId] } }
      : { expr: '', vals: {} };
    const cancelExpr = opts.cancelMeta
      ? `, cancelReason = :cr, cancelledBy = :cb, cancelledAt = :at${opts.cancelMeta.cancelReasonCode ? ', cancelReasonCode = :crc' : ''}`
      : '';
    const cancelVals = opts.cancelMeta
      ? {
          ':cr': opts.cancelMeta.cancelReason,
          ':cb': opts.cancelMeta.cancelledBy,
          ...(opts.cancelMeta.cancelReasonCode ? { ':crc': opts.cancelMeta.cancelReasonCode } : {}),
        }
      : {};
    const at = new Date().toISOString();
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: TABLE,
                Key: key.hold(refId),
                UpdateExpression: 'SET #status = :rel, releasedAt = :at, releaseReason = :why',
                ConditionExpression: '#status = :active AND attempt = :attempt',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':rel': 'RELEASED',
                  ':active': 'ACTIVE',
                  ':attempt': hold.attempt,
                  ':at': at,
                  ':why': reason,
                },
              },
            },
            {
              Update: {
                TableName: TABLE,
                Key: key.cap(hold.hospitalId, hold.ward),
                UpdateExpression:
                  'SET available = available + :one, held = held - :one, ver = ver + :one, updatedAt = :at',
                ConditionExpression: 'held > :zero',
                ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':at': at },
              },
            },
            {
              Update: {
                TableName: TABLE,
                Key: key.ref(refId),
                UpdateExpression: `SET #state = :next, updatedAt = :at, GSI1SK = :g${exclude.expr}${cancelExpr} REMOVE toHospitalId, offerToken`,
                ConditionExpression: '#state = :from',
                ExpressionAttributeNames: { '#state': 'state' },
                ExpressionAttributeValues: {
                  ':next': nextState,
                  ':from': ref.state,
                  ':at': at,
                  ':g': boardSortKey(nextState, at),
                  ...exclude.vals,
                  ...cancelVals,
                },
              },
            },
            {
              Put: {
                TableName: TABLE,
                Item: eventItem(refId, {
                  at,
                  from: ref.state,
                  to: nextState,
                  by,
                  detail: `hold released at ${hold.hospitalId} ${hold.ward} · ${reason}`,
                }),
              },
            },
          ],
        }),
      );
      return { released: true, state: nextState };
    } catch (err) {
      // Someone else changed the hold or the referral between our read and write: re-read and retry.
      const reasons = cancelReasons(err);
      if (reasons?.some(failed)) {
        const e = new Error('stale read') as Error & { name: string; CancellationReasons: CancelReason[] };
        e.name = 'TransactionCanceledException';
        e.CancellationReasons = [{ Code: 'TransactionConflict' }];
        throw e;
      }
      throw err;
    }
  });
}

/**
 * Transition a referral that owns a hold, without touching the counters
 * (accept: SOFT_HOLD -> CONFIRMED, and later the transport states).
 */
export async function transitionWithHold(
  refId: string,
  from: ReferralState,
  to: ReferralState,
  by: string,
  detail: string,
  extendHoldTo?: string,
): Promise<void> {
  const at = new Date().toISOString();
  const items: any[] = [
    {
      Update: {
        TableName: TABLE,
        Key: key.ref(refId),
        UpdateExpression: 'SET #state = :to, updatedAt = :at, GSI1SK = :g',
        ConditionExpression: '#state = :from',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':to': to, ':from': from, ':at': at, ':g': boardSortKey(to, at) },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      },
    },
    { Put: { TableName: TABLE, Item: eventItem(refId, { at, from, to, by, detail }) } },
  ];
  items.push({
    Update: {
      TableName: TABLE,
      Key: key.hold(refId),
      UpdateExpression: extendHoldTo ? 'SET expiresAt = :exp' : 'SET touchedAt = :at',
      ConditionExpression: '#status = :active',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: extendHoldTo ? { ':exp': extendHoldTo, ':active': 'ACTIVE' } : { ':at': at, ':active': 'ACTIVE' },
    },
  });
  try {
    await withTxnRetry(() => ddb.send(new TransactWriteCommand({ TransactItems: items })));
  } catch (err) {
    const reasons = cancelReasons(err);
    if (!reasons) throw err;
    if (failed(reasons[0])) {
      const state = oldItem(reasons[0])?.state;
      throw new HttpError(409, 'BAD_STATE', `Referral is ${state ?? 'missing'}, not ${from}`, { state });
    }
    if (failed(reasons[2])) throw new HttpError(409, 'HOLD_GONE', 'The bed hold is no longer active');
    throw err;
  }
}

/** Patient handed over: the held bed becomes an occupied bed. held -= 1, occupied += 1. */
export async function consumeHold(refId: string, by: string): Promise<void> {
  const hold = await getActiveHold(refId);
  if (!hold) throw new HttpError(409, 'HOLD_GONE', 'No active bed hold for this referral');
  const ref = await getReferral(refId);
  const allowed: ReferralState[] = ['CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'];
  if (!allowed.includes(ref.state)) {
    throw new HttpError(409, 'BAD_STATE', `Referral is ${ref.state}; cannot hand over`, { state: ref.state });
  }
  const at = new Date().toISOString();
  await withTxnRetry(() =>
    ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: key.hold(refId),
              UpdateExpression: 'SET #status = :consumed, consumedAt = :at',
              ConditionExpression: '#status = :active AND attempt = :attempt',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':consumed': 'CONSUMED', ':active': 'ACTIVE', ':attempt': hold.attempt, ':at': at },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.cap(hold.hospitalId, hold.ward),
              UpdateExpression: 'SET held = held - :one, occupied = occupied + :one, ver = ver + :one, updatedAt = :at',
              ConditionExpression: 'held > :zero',
              ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':at': at },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.ref(refId),
              UpdateExpression: 'SET #state = :done, updatedAt = :at, GSI1SK = :g',
              ConditionExpression: '#state = :from',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: { ':done': 'HANDED_OVER', ':from': ref.state, ':at': at, ':g': boardSortKey('HANDED_OVER', at) },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: eventItem(refId, { at, from: ref.state, to: 'HANDED_OVER', by, detail: `bed now occupied · ${hold.hospitalId} ${hold.ward}` }),
            },
          },
        ],
      }),
    ),
  );
}
