// λ saga steps, called by the referral state machine (section 06 of the approach doc).
// Every step re-reads the referral and is safe to retry: Step Functions may run a step twice,
// and a desk may click Accept in the same second the offer times out.
import { dispatch } from '../lib/ambulances';
import { districtSnapshot, getHospital } from '../lib/capacity';
import { HttpError } from '../lib/http';
import { placeHold, releaseHold } from '../lib/holds';
import { rankHospitals } from '../lib/matcher';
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
      const hospitals = await districtSnapshot();
      const from = hospitals.find((h) => h.id === ref.fromHospitalId);
      if (!from) return { stop: true, state: ref.state };
      const { candidates } = rankHospitals(hospitals, ref.needs, from, {
        excludeHospitalIds: [ref.fromHospitalId, ...(ref.excluded ?? [])],
        priority: ref.priority,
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
      const r = await dispatch(ref, from, to);
      return r ? { done: true, ambulanceId: r.ambulance.id, etaMin: r.toPickup.minutes } : { done: false, reason: 'no free ambulance' };
    }

    case 'resume': {
      if (ref.state === 'ESCALATED') {
        await transitionState(ref.id, 'ESCALATED', 'MATCHING', BY, 'retrying: capacity may have freed up');
      }
      return { state: (await getReferral(ref.id)).state };
    }
  }
}
