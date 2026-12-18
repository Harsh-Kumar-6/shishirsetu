// Alerts: event-bus rules (escalations, oxygen, surge) + the control board's alert feed.
import type { EventBridgeEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { ackAlert, listAlerts, raiseAlert } from '../lib/alerts';
import { authorize } from '../lib/authz';
import { districtSnapshot } from '../lib/capacity';
import { HttpError, pathParam, router } from '../lib/http';

export const SURGE_THRESHOLD = 0.85;

// ---- HTTP: GET /alerts, POST /alerts/{id}/ack
export const handler = router({
  'GET /alerts': async (_ev, auth) => {
    await authorize(auth, 'ReadCapacity');
    return { alerts: await listAlerts() };
  },
  'POST /alerts/{id}/ack': async (ev, auth) => {
    if (!auth.roles.includes('ControlRoom')) throw new HttpError(403, 'FORBIDDEN', 'Control room only');
    try {
      await ackAlert(pathParam(ev, 'id'), auth.username);
    } catch (err) {
      if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
    }
    return { ok: true };
  },
});

// ---- Event bus: table changes -> alerts
interface StreamRecord {
  eventName?: 'INSERT' | 'MODIFY' | 'REMOVE';
  dynamodb: { Keys: Record<string, any>; NewImage?: Record<string, any>; OldImage?: Record<string, any> };
}

export async function onChange(ev: EventBridgeEvent<'TableChange', StreamRecord>) {
  const keys = unmarshall(ev.detail.dynamodb.Keys as any);
  const n = ev.detail.dynamodb.NewImage ? unmarshall(ev.detail.dynamodb.NewImage as any) : {};
  const o = ev.detail.dynamodb.OldImage ? unmarshall(ev.detail.dynamodb.OldImage as any) : {};
  const pk = String(keys.PK);

  // Referral escalated: nobody can take the patient.
  if (pk.startsWith('REF#') && keys.SK === 'META' && n.state === 'ESCALATED' && o.state !== 'ESCALATED') {
    await raiseAlert({
      key: `esc-${n.id}`, dedupeMinutes: 30, severity: 'red', kind: 'ESCALATED',
      title: `No hospital for ${n.priority} ${n.id}`,
      detail: `${n.patient?.label ?? 'Patient'} at hospital ${n.fromHospitalId} needs ${n.needs?.ward}${n.needs?.equipment?.length ? ' + ' + n.needs.equipment.join(', ') : ''}. No hospital in the district is eligible. Matching retries every minute; consider opening surge beds.`,
      refId: n.id, hospitalId: n.fromHospitalId,
    });
    return;
  }

  // Hospital rules react to real updates only. Inserts and deletes are a reset / re-seed, and the
  // district looks half-empty in the middle of one (it raised a false "ICU at 90%" before this check).
  if (pk.startsWith('HOSP#') && ev.detail.eventName !== 'MODIFY') return;

  // Oxygen dropped below 4 hours.
  if (pk.startsWith('HOSP#') && keys.SK === 'META' && typeof n.o2Hours === 'number' && n.o2Hours < 4 && !(o.o2Hours < 4)) {
    await raiseAlert({
      key: `o2-${n.id}`, dedupeMinutes: 120, severity: 'red', kind: 'OXYGEN',
      title: `Oxygen below 4 h at ${n.short ?? n.id}`,
      detail: `${n.name} reports ${n.o2Hours} h of oxygen left. It is excluded from new referrals until resupplied.`,
      hospitalId: n.id,
    });
    return;
  }

  // Intensive care filling up across the district (the winter surge signal).
  if (pk.startsWith('HOSP#') && /^CAP#(ICU|PICU)$/.test(keys.SK) && pk !== 'HOSP#RACE') {
    const ward = keys.SK.slice(4) as 'ICU' | 'PICU';
    const hs = await districtSnapshot();
    let total = 0, used = 0;
    for (const h of hs) {
      const c = h.capacity[ward];
      if (c) (total += c.total), (used += c.occupied + c.held);
    }
    const pct = total ? used / total : 0;
    if (pct >= SURGE_THRESHOLD) {
      await raiseAlert({
        key: `surge-${ward}`, dedupeMinutes: 60, severity: pct >= 0.95 ? 'red' : 'amber', kind: 'SURGE',
        title: `${ward} at ${Math.round(pct * 100)}% across the district`,
        detail: `${total - used} of ${total} ${ward} beds free district-wide. Consider opening surge beds and diverting non-critical transfers.`,
      });
    }
  }
}
