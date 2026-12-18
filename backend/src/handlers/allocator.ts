// λ allocator: the only code that moves beds between available / held / occupied.
import { authorize } from '../lib/authz';
import { HttpError, parseBody, pathParam, router } from '../lib/http';
import { consumeHold, placeHold, releaseHold, transitionWithHold } from '../lib/holds';
import { getReferral, getReferralDetail } from '../lib/referrals';
import { HoldSchema, ReleaseSchema } from '../shared/schemas';

export const handler = router({
  /** Soft-hold one bed in the referral's ward at a hospital. Two racing calls: exactly one wins. */
  'POST /referrals/{id}/hold': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    authorize(auth, 'PlaceHold', { referral: ref });
    const b = parseBody(ev, HoldSchema);
    if (b.hospitalId === ref.fromHospitalId) {
      throw new HttpError(400, 'BAD_REQUEST', 'Cannot refer a patient to the hospital they are leaving');
    }
    return placeHold(id, b.attempt, b.hospitalId, ref.needs.ward, auth.username);
  },

  /** Receiving hospital accepts: SOFT_HOLD -> CONFIRMED, hold kept for the transfer (re-timed to ETA + 15 min once dispatched). */
  'POST /referrals/{id}/accept': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    authorize(auth, 'RespondToOffer', { referral: ref });
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await transitionWithHold(id, 'SOFT_HOLD', 'CONFIRMED', auth.username, `accepted by ${ref.toHospitalId}`, until);
    return getReferralDetail(id);
  },

  /** Receiving hospital declines: bed goes back, referral goes back to MATCHING. */
  'POST /referrals/{id}/decline': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    authorize(auth, 'RespondToOffer', { referral: ref });
    if (ref.state !== 'SOFT_HOLD') throw new HttpError(409, 'BAD_STATE', `Referral is ${ref.state}`);
    await releaseHold(id, auth.username, `declined by ${ref.toHospitalId}`, 'MATCHING');
    return getReferralDetail(id);
  },

  /** Release for any other reason (patient worse, cancelled, bed lost). */
  'POST /referrals/{id}/release': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    authorize(auth, 'ReleaseHold', { referral: ref });
    const b = parseBody(ev, ReleaseSchema);
    return releaseHold(id, auth.username, b.reason, 'MATCHING');
  },

  /** Patient arrived and handed over: held -> occupied. */
  'POST /referrals/{id}/handover': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    authorize(auth, 'Handover', { referral: ref });
    await consumeHold(id, auth.username);
    return getReferralDetail(id);
  },
});
