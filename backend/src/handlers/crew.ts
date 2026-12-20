// Ambulance crew app + the district's ambulance list.
// A crew login is linked to its unit by the ambulance row's `crew` field.
import { z } from 'zod';
import { listAmbulances, minutesFromNow, updateAmbulance, updateEta } from '../lib/ambulances';
import { getHospital } from '../lib/capacity';
import { authorize } from '../lib/authz';
import { HttpError, parseBody, router, type Auth } from '../lib/http';
import { transitionWithHold } from '../lib/holds';
import { appendEnRouteEntry, getIsbar } from '../lib/isbar';
import { getReferral } from '../lib/referrals';
import { roadEta } from '../lib/routes';
import { EnRouteEntrySchema } from '../shared/schemas';
import type { AmbulanceStatus, ReferralState } from '../shared/types';

const NEXT: Record<string, { from: ReferralState[]; unit: AmbulanceStatus; label: string }> = {
  PICKED_UP: { from: ['DISPATCHED'], unit: 'with_patient', label: 'patient on board' },
  IN_TRANSIT: { from: ['PICKED_UP'], unit: 'with_patient', label: 'on the way to hospital' },
  ARRIVED: { from: ['PICKED_UP', 'IN_TRANSIT'], unit: 'at_hospital', label: 'arrived at hospital' },
};

const StatusSchema = z.object({
  to: z.enum(['PICKED_UP', 'IN_TRANSIT', 'ARRIVED']),
  /** When the crew pressed the button (may be minutes ago if the phone was offline). */
  at: z.string().datetime().optional(),
});
const LocationSchema2 = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), at: z.string().datetime().optional() });

/** Transport progress: a replayed or late update for a step already passed is a no-op, not an error. */
const RANK: Partial<Record<ReferralState, number>> = { DISPATCHED: 0, PICKED_UP: 1, IN_TRANSIT: 2, ARRIVED: 3, HANDED_OVER: 4 };
const ETA_EVERY_MS = 45_000; // road ETA at most every 45 s per unit (Location Service is billed per call)

async function myUnit(auth: Auth) {
  if (!auth.roles.includes('Crew')) throw new HttpError(403, 'FORBIDDEN', 'Crew accounts only');
  const unit = (await listAmbulances()).find((a) => a.crew === auth.username);
  if (!unit) throw new HttpError(404, 'NO_UNIT', `No ambulance is linked to ${auth.username}`);
  return unit;
}

/** Fresh arrival estimate from where the unit is now. */
async function refreshEta(refId: string, pos: { lat: number; lng: number }) {
  const ref = await getReferral(refId);
  if (!ref.toHospitalId) return;
  const [from, to] = await Promise.all([getHospital(ref.fromHospitalId), getHospital(ref.toHospitalId)]);
  if (ref.state === 'DISPATCHED') {
    const [p, d] = await Promise.all([roadEta(pos, from), roadEta(from, to)]);
    await updateEta(refId, {
      etaPickupAt: minutesFromNow(p.minutes),
      etaArrivalAt: minutesFromNow(p.minutes + 5 + d.minutes),
      etaSource: p.source === 'road' && d.source === 'road' ? 'road' : 'estimate',
    });
  } else if (ref.state === 'PICKED_UP' || ref.state === 'IN_TRANSIT') {
    const d = await roadEta(pos, to);
    await updateEta(refId, { etaArrivalAt: minutesFromNow(d.minutes), etaSource: d.source });
  }
}

export const handler = router({
  'GET /ambulances': async (_ev, auth) => {
    await authorize(auth, 'ReadCapacity');
    return { ambulances: await listAmbulances() };
  },

  'GET /crew/me': async (_ev, auth) => {
    const unit = await myUnit(auth);
    if (!unit.refId) return { ambulance: unit, referral: null, isbar: null };
    const [referral, isbar] = await Promise.all([getReferral(unit.refId), getIsbar(unit.refId)]);
    const [from, to] = await Promise.all([
      getHospital(referral.fromHospitalId),
      referral.toHospitalId ? getHospital(referral.toHospitalId) : Promise.resolve(null),
    ]);
    const place = (h: typeof from | null) => h && { id: h.id, name: h.name, lat: h.lat, lng: h.lng };
    return { ambulance: unit, referral, from: place(from), to: place(to), isbar };
  },

  'POST /crew/isbar': async (ev, auth) => {
    const unit = await myUnit(auth);
    if (!unit.refId) throw new HttpError(409, 'NO_JOB', 'No transfer assigned to this unit');
    const b = parseBody(ev, EnRouteEntrySchema);
    const isbar = await appendEnRouteEntry(unit.refId, {
      id: b.id,
      kind: b.kind,
      text: b.text,
      spo2: b.spo2,
      rr: b.rr,
      at: b.at ?? new Date().toISOString(),
      by: auth.username,
    });
    return { isbar };
  },

  'POST /crew/status': async (ev, auth) => {
    const unit = await myUnit(auth);
    if (!unit.refId) throw new HttpError(409, 'NO_JOB', 'No transfer assigned to this unit');
    const { to, at } = parseBody(ev, StatusSchema);
    const ref = await getReferral(unit.refId);
    const step = NEXT[to];
    // Offline queue replay or double tap: already there or past it -> success, nothing to do.
    if ((RANK[ref.state] ?? -1) >= RANK[to]!) return { referral: ref, already: true };
    if (!step.from.includes(ref.state)) {
      throw new HttpError(409, 'BAD_STATE', `Transfer is ${ref.state}; cannot mark ${to}`, { state: ref.state });
    }
    const lateMin = at ? Math.round((Date.now() - new Date(at).getTime()) / 60_000) : 0;
    const when = lateMin >= 1 ? ` · pressed offline ${lateMin} min ago` : '';
    await transitionWithHold(ref.id, ref.state, to, auth.username, `unit ${unit.id} · ${step.label}${when}`);
    await updateAmbulance(unit.id, { status: step.unit });
    if (to !== 'ARRIVED') await refreshEta(ref.id, unit);
    return { referral: await getReferral(ref.id) };
  },

  'POST /crew/location': async (ev, auth) => {
    const unit = await myUnit(auth);
    const { lat, lng, at } = parseBody(ev, LocationSchema2);
    // A position older than 2 minutes (queued offline) only updates the map, not the ETA.
    const stale = at ? Date.now() - new Date(at).getTime() > 120_000 : false;
    const pos = { lat, lng };
    const due = !stale && unit.refId && (!unit.etaAt || Date.now() - new Date(unit.etaAt).getTime() > ETA_EVERY_MS);
    await updateAmbulance(unit.id, { ...pos, etaAt: due ? new Date().toISOString() : undefined });
    if (due) await refreshEta(unit.refId!, pos);
    return { ok: true, etaUpdated: !!due };
  },
});
