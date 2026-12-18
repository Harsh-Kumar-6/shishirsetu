// Ambulance crew app + the district's ambulance list.
// A crew login is linked to its unit by the ambulance row's `crew` field.
import { z } from 'zod';
import { listAmbulances, minutesFromNow, updateAmbulance, updateEta } from '../lib/ambulances';
import { getHospital } from '../lib/capacity';
import { authorize } from '../lib/authz';
import { HttpError, parseBody, router, type Auth } from '../lib/http';
import { transitionWithHold } from '../lib/holds';
import { getReferral } from '../lib/referrals';
import { roadEta } from '../lib/routes';
import type { AmbulanceStatus, ReferralState } from '../shared/types';

const NEXT: Record<string, { from: ReferralState[]; unit: AmbulanceStatus; label: string }> = {
  PICKED_UP: { from: ['DISPATCHED'], unit: 'with_patient', label: 'patient on board' },
  IN_TRANSIT: { from: ['PICKED_UP'], unit: 'with_patient', label: 'on the way to hospital' },
  ARRIVED: { from: ['PICKED_UP', 'IN_TRANSIT'], unit: 'at_hospital', label: 'arrived at hospital' },
};

const StatusSchema = z.object({ to: z.enum(['PICKED_UP', 'IN_TRANSIT', 'ARRIVED']) });
const LocationSchema = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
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
    authorize(auth, 'ReadCapacity');
    return { ambulances: await listAmbulances() };
  },

  'GET /crew/me': async (_ev, auth) => {
    const unit = await myUnit(auth);
    if (!unit.refId) return { ambulance: unit, referral: null };
    const referral = await getReferral(unit.refId);
    const [from, to] = await Promise.all([
      getHospital(referral.fromHospitalId),
      referral.toHospitalId ? getHospital(referral.toHospitalId) : Promise.resolve(null),
    ]);
    const place = (h: typeof from | null) => h && { id: h.id, name: h.name, lat: h.lat, lng: h.lng };
    return { ambulance: unit, referral, from: place(from), to: place(to) };
  },

  'POST /crew/status': async (ev, auth) => {
    const unit = await myUnit(auth);
    if (!unit.refId) throw new HttpError(409, 'NO_JOB', 'No transfer assigned to this unit');
    const { to } = parseBody(ev, StatusSchema);
    const ref = await getReferral(unit.refId);
    const step = NEXT[to];
    if (!step.from.includes(ref.state)) {
      throw new HttpError(409, 'BAD_STATE', `Transfer is ${ref.state}; cannot mark ${to}`, { state: ref.state });
    }
    await transitionWithHold(ref.id, ref.state, to, auth.username, `unit ${unit.id} · ${step.label}`);
    await updateAmbulance(unit.id, { status: step.unit });
    if (to !== 'ARRIVED') await refreshEta(ref.id, unit);
    return { referral: await getReferral(ref.id) };
  },

  'POST /crew/location': async (ev, auth) => {
    const unit = await myUnit(auth);
    const pos = parseBody(ev, LocationSchema);
    const due = unit.refId && (!unit.etaAt || Date.now() - new Date(unit.etaAt).getTime() > ETA_EVERY_MS);
    await updateAmbulance(unit.id, { ...pos, etaAt: due ? new Date().toISOString() : undefined });
    if (due) await refreshEta(unit.refId!, pos);
    return { ok: true, etaUpdated: !!due };
  },
});
