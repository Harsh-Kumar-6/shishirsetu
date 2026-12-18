// Over-commit protocol (section 08): a walk-in needs a bed, but every free bed is held for incoming
// referrals. Give the walk-in the hold that is furthest from arriving, and reroute that referral.
// One transaction: the bed moves held -> occupied, the hold is released, the referral goes back to
// MATCHING with this hospital excluded. Then matching restarts (keeping its ambulance if it has one).
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Capacity, Referral, Ward } from '../shared/types';
import { raiseAlert } from './alerts';
import { ddb, key, TABLE, withTxnRetry } from './ddb';
import { HttpError } from './http';
import { pickBumpVictim, resumeStateAfterReroute } from './policies';
import { boardSortKey, eventItem, getOfferToken, getReferral, listReferrals } from './referrals';
import { signalOffer, startSaga } from './saga';
import { getHospital } from './capacity';

const HOLDING = ['SOFT_HOLD', 'CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'];

export async function admitWalkInWithBump(hospitalId: string, ward: Ward, by: string): Promise<{ capacity: Capacity; bumped: Referral }> {
  const holders = (await listReferrals(hospitalId)).filter(
    (r) => r.toHospitalId === hospitalId && r.needs.ward === ward && HOLDING.includes(r.state),
  );
  const victim = pickBumpVictim(holders);
  if (!victim) throw new HttpError(409, 'NO_BUMP', 'Every held bed is for a patient already at the door. Open a surge bed instead.');
  const token = await getOfferToken(victim.id);
  const resume = resumeStateAfterReroute(victim);
  const run = `${victim.id}-r${victim.holdAttempt}`;
  const at = new Date().toISOString();

  await withTxnRetry(() =>
    ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: key.hold(victim.id),
              UpdateExpression: 'SET #status = :rel, releasedAt = :at, releaseReason = :why',
              ConditionExpression: '#status = :active AND hospitalId = :h',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':rel': 'RELEASED', ':active': 'ACTIVE', ':h': hospitalId, ':at': at, ':why': 'bed given to a walk-in' },
            },
          },
          {
            // held bed becomes the walk-in's occupied bed; available unchanged
            Update: {
              TableName: TABLE,
              Key: key.cap(hospitalId, ward),
              UpdateExpression: 'SET held = held - :one, occupied = occupied + :one, ver = ver + :one, updatedAt = :at',
              ConditionExpression: 'held > :zero',
              ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':at': at },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.ref(victim.id),
              UpdateExpression:
                `SET #state = :m, updatedAt = :at, GSI1SK = :g, sagaRun = :run, excluded = list_append(if_not_exists(excluded, :empty), :ex)${resume ? ', resumeState = :resume' : ''} REMOVE toHospitalId, offerToken, watch`,
              ConditionExpression: '#state = :from AND toHospitalId = :h',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: {
                ':m': 'MATCHING', ':from': victim.state, ':h': hospitalId, ':at': at, ':g': boardSortKey('MATCHING', at),
                ':run': victim.state === 'SOFT_HOLD' ? victim.sagaRun ?? victim.id : run,
                ':empty': [], ':ex': [hospitalId], ...(resume ? { ':resume': resume } : {}),
              },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: eventItem(victim.id, {
                at, from: victim.state, to: 'MATCHING', by,
                detail: `bed at ${hospitalId} ${ward} given to a walk-in · rerouting${resume ? ` (unit ${victim.ambulanceId} keeps going)` : ''}`,
              }),
            },
          },
        ],
      }),
    ),
  );

  // Offer still open: the waiting saga just moves on. Otherwise its saga has finished: start a new run.
  if (victim.state === 'SOFT_HOLD') await signalOffer(token, 'SKIP');
  else await startSaga(victim.id, run);

  const h = await getHospital(hospitalId);
  await raiseAlert({
    key: `bump-${victim.id}-${victim.holdAttempt}`,
    dedupeMinutes: 60,
    severity: victim.state === 'PICKED_UP' || victim.state === 'IN_TRANSIT' ? 'red' : 'amber',
    kind: 'OVER_COMMIT',
    title: `Walk-in took a held ${ward} bed at ${h.short}: ${victim.id} rerouting`,
    detail: `${victim.priority} ${victim.patient.label} (${victim.state.toLowerCase().replace('_', ' ')}) lost its bed at ${h.name} to a walk-in and is being matched to another hospital${victim.ambulanceId ? `; ambulance ${victim.ambulanceId} keeps going` : ''}.`,
    refId: victim.id,
    hospitalId,
  });
  return { capacity: h.capacity[ward]!, bumped: await getReferral(victim.id) };
}
