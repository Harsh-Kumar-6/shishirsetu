// λ watchdog (EventBridge Scheduler, every 60 s): never lose a patient.
// Flags referrals that are silent longer than their state allows (amber, then red after 5 min),
// and stretches a bed hold when the ambulance is running late so the bed is still there.
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { raiseAlert } from '../lib/alerts';
import { ddb, key, TABLE } from '../lib/ddb';
import { watchIssue, watchLevel } from '../lib/policies';
import { listReferrals } from '../lib/referrals';
import { OFFER_SECONDS } from '../lib/saga';
import { isActive } from '../shared/active';

export async function handler() {
  const now = Date.now();
  const active = (await listReferrals(null, 500)).filter((r) => isActive(r.state));
  let flagged = 0, cleared = 0, extended = 0;

  for (const r of active) {
    const issue = watchIssue(r, now, OFFER_SECONDS);
    if (issue) {
      const since = r.watch?.code === issue.code ? r.watch.since : new Date(now).toISOString();
      const level = watchLevel(since, now);
      if (r.watch?.code !== issue.code || r.watch.level !== level) {
        // watch is metadata: it must not touch updatedAt (the timers are based on it)
        await ddb.send(new UpdateCommand({
          TableName: TABLE, Key: key.ref(r.id),
          UpdateExpression: 'SET #w = :w',
          ExpressionAttributeNames: { '#w': 'watch' },
          ExpressionAttributeValues: { ':w': { code: issue.code, level, message: issue.message, since } },
        }));
        await raiseAlert({
          key: `watch-${r.id}-${issue.code}-${level}`, dedupeMinutes: 60,
          severity: level === 2 ? 'red' : 'amber', kind: 'WATCHDOG',
          title: `${r.priority} ${r.id}: ${issue.message}${level === 2 ? ' (still)' : ''}`,
          detail: `${r.patient.label}, ${r.state.toLowerCase().replace('_', ' ')}, about ${issue.minutesLate} min past what this stage allows.${level === 2 ? ' No change for 5 more minutes: call the crew and the receiving desk.' : ' Check with the crew or the receiving desk.'}`,
          refId: r.id, hospitalId: r.toHospitalId ?? r.fromHospitalId,
        });
        flagged++;
      }
    } else if (r.watch) {
      await ddb.send(new UpdateCommand({ TableName: TABLE, Key: key.ref(r.id), UpdateExpression: 'REMOVE #w', ExpressionAttributeNames: { '#w': 'watch' } }));
      cleared++;
    }

    // Ambulance running late: keep the bed until (ETA + 15 min) so it is still there on arrival.
    if (['DISPATCHED', 'PICKED_UP', 'IN_TRANSIT'].includes(r.state) && r.etaArrivalAt) {
      const need = new Date(r.etaArrivalAt).getTime() + 15 * 60_000;
      const hold = (await ddb.send(new GetCommand({ TableName: TABLE, Key: key.hold(r.id) }))).Item;
      if (hold?.status === 'ACTIVE' && new Date(hold.expiresAt).getTime() < need) {
        await ddb.send(new UpdateCommand({
          TableName: TABLE, Key: key.hold(r.id),
          UpdateExpression: 'SET expiresAt = :e',
          ConditionExpression: '#s = :a',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':e': new Date(need).toISOString(), ':a': 'ACTIVE' },
        })).catch(() => undefined);
        extended++;
      }
    }
  }
  const summary = { checked: active.length, flagged, cleared, extended };
  console.log(JSON.stringify({ watchdog: summary }));
  return summary;
}
