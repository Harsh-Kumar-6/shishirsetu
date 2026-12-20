// λ saga steps, called by the referral state machine (section 06 of the approach doc).
// Every step re-reads the referral and is safe to retry: Step Functions may run a step twice,
// and a desk may click Accept in the same second the offer times out.
import { raiseAlert } from '../lib/alerts';
import { dispatch, getAmbulance, resumeTransport } from '../lib/ambulances';
import { districtSnapshot, getHospital } from '../lib/capacity';
import { forecast6hMap } from '../lib/forecast';
import { HttpError } from '../lib/http';
import { placeHold, releaseHold } from '../lib/holds';
import { rankWithRoadEtas } from '../lib/matchRoad';
import { getReferral, storeOfferToken, transitionState } from '../lib/referrals';
import { OFFER_SECONDS, signalOffer } from '../lib/saga';
import type { ReferralState } from '../shared/types';

type StepEvent =
  | { action: 'match'; refId: string }
  | { action: 'hold'; refId: string; hospitalId: string }
  | { action: 'offer'; refId: string; hospitalId: string; token: string }
  | { action: 'expire'; refId: string }
  | { action: 'escalate'; refId: string }
  | { action: 'resume'; refId: string }
  | { action: 'dispatch'; refId: string };

const BY = 'saga';
const AFTER_ACCEPT: ReferralState[] = ['CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'HANDED_OVER'];

export async function handler(ev: StepEvent): Promise<Record<string, unknown>> {
  const ref = await getReferral(ev.refId);
  console.log(JSON.stringify({ step: ev.action, refId: ev.refId, state: ref.state }));

  switch (ev.action) {
    case 'match': {
      if (ref.state !== 'MATCHING') return { stop: true, state: ref.state };
      const [hospitals, forecast6h] = await Promise.all([districtSnapshot(), forecast6hMap()]);
      const from = hospitals.find((h) => h.id === ref.fromHospitalId);
      if (!from) return { stop: true, state: ref.state };
      // Rerouting with the patient already on board: rank from where the ambulance is now.
      const unit = ref.resumeState === 'IN_TRANSIT' && ref.ambulanceId ? await getAmbulance(ref.ambulanceId) : null;
      const { candidates } = await rankWithRoadEtas(hospitals, ref.needs, unit ?? from, {
        excludeHospitalIds: [ref.fromHospitalId, ...(ref.excluded ?? [])],
        priority: ref.priority,
        forecast6h,
        limit: 10,
      });
      const pick = candidates.find((c) => c.hospitalId === ref.preferredHospitalId) ?? candidates[0];
      return { stop: false, hospitalId: pick?.hospitalId ?? null, eligible: candidates.length };
    }

    case 'hold': {
      // Retry of a step that already succeeded: the referral already holds this bed.
      if (ref.state === 'SOFT_HOLD' && ref.toHospitalId === ev.hospitalId) return { stop: false, won: true };
      if (ref.state !== 'MATCHING') return { stop: true, won: false, state: ref.state };
      try {
        const r = await placeHold(ref.id, ref.holdAttempt + 1, ev.hospitalId, ref.needs.ward, BY, OFFER_SECONDS);
        return { stop: false, won: r.won }; // lost race -> saga re-matches
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) return { stop: true, won: false, state: err.extra?.state };
        throw err;
      }
    }

    case 'offer': {
      // Park the task token on the referral; the desk's Accept/Decline wakes the saga with it.
      if (await storeOfferToken(ref.id, ev.hospitalId, ev.token)) return { waiting: true };
      // The desk answered before we got here (or the doctor cancelled): answer for them.
      const decision = AFTER_ACCEPT.includes(ref.state) ? 'ACCEPT' : ref.state === 'MATCHING' ? 'DECLINE' : 'CANCELLED';
      await signalOffer(ev.token, decision);
      return { waiting: false, decision };
    }

    case 'expire': {
      // Offer window ran out. Release only if still unanswered; an accept that landed first wins.
      const r = await releaseHold(ref.id, BY, `no answer in ${Math.round(OFFER_SECONDS / 60)} min`, 'MATCHING', {
        onlyFrom: ['SOFT_HOLD'],
        excludeHospital: true,
      });
      return { state: r.state, accepted: AFTER_ACCEPT.includes(r.state) };
    }

    case 'escalate': {
      if (ref.state === 'MATCHING') {
        await transitionState(ref.id, 'MATCHING', 'ESCALATED', BY, 'no hospital can take this patient · control room alerted');
      }
      return { state: (await getReferral(ref.id)).state };
    }

    case 'dispatch': {
      // Accepted: send the best free ambulance. Not CONFIRMED any more = already dispatched or cancelled.
      if (ref.state !== 'CONFIRMED' || !ref.toHospitalId) return { done: true, state: ref.state };
      const [from, to] = await Promise.all([getHospital(ref.fromHospitalId), getHospital(ref.toHospitalId)]);
      // Rerouted transfer: its ambulance is already out, just point it at the new hospital.
      if (ref.resumeState && (await resumeTransport(ref, from, to))) return { done: true, resumed: ref.resumeState };
      const r = await dispatch(ref, from, to);
      if (r) return { done: true, ambulanceId: r.ambulance.id, etaMin: r.toPickup.minutes };
      await raiseAlert({
        key: `noamb-${ref.id}`,
        dedupeMinutes: 15,
        severity: ref.priority === 'P1' ? 'red' : 'amber',
        kind: 'NO_AMBULANCE',
        title: `No free ambulance for ${ref.priority} ${ref.id}`,
        detail: `${ref.patient.label} at ${from.name} was accepted by ${to.name}, but every ambulance in the district is busy. Retrying every 30 s.`,
        refId: ref.id,
        hospitalId: ref.fromHospitalId,
      });
      return { done: false, reason: 'no free ambulance' };
    }

    case 'resume': {
      if (ref.state === 'ESCALATED') {
        await transitionState(ref.id, 'ESCALATED', 'MATCHING', BY, 'retrying: capacity may have freed up');
      }
      return { state: (await getReferral(ref.id)).state };
    }
  }
}
