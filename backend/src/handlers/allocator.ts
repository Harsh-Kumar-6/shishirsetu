// λ allocator: the only code that moves beds between available / held / occupied.
// The saga places holds automatically; these routes are the humans' answers to it.
import { freeAmbulance } from '../lib/ambulances';
import { authorize } from '../lib/authz';
import { HttpError, parseBody, pathParam, router } from '../lib/http';
import { consumeHold, placeHold, releaseHold, transitionWithHold } from '../lib/holds';
import { getOfferToken, getReferral, getReferralDetail, transitionState } from '../lib/referrals';
import { signalOffer, stopSaga } from '../lib/saga';
import { CancelReferralSchema, HoldSchema } from '../shared/schemas';
import { CANCEL_REASON_LABELS } from '../shared/types';

export const handler = router({
  /** Control-room override (and the race test): hold a bed at a named hospital directly. */
  'POST /referrals/{id}/hold': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'PlaceHold', { referral: ref });
    const b = parseBody(ev, HoldSchema);
    if (b.hospitalId === ref.fromHospitalId) {
      throw new HttpError(400, 'BAD_REQUEST', 'Cannot refer a patient to the hospital they are leaving');
    }
    return placeHold(id, b.attempt, b.hospitalId, ref.needs.ward, auth.username);
  },

  /** Receiving desk accepts: SOFT_HOLD -> CONFIRMED, bed kept for the transfer; saga moves on. */
  'POST /referrals/{id}/accept': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'RespondToOffer', { referral: ref });
    if (ref.state !== 'SOFT_HOLD') {
      throw new HttpError(409, 'OFFER_CLOSED', 'This offer is no longer open (it expired or was withdrawn)', { state: ref.state });
    }
    const token = await getOfferToken(id);
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await transitionWithHold(id, 'SOFT_HOLD', 'CONFIRMED', auth.username, `accepted by ${ref.toHospitalId}`, until);
    await signalOffer(token, 'ACCEPT');
    return getReferralDetail(id);
  },

  /** Receiving desk declines: bed goes back, this hospital is excluded, saga offers the next one. */
  'POST /referrals/{id}/decline': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'RespondToOffer', { referral: ref });
    const token = await getOfferToken(id); // read before release clears it
    const r = await releaseHold(id, auth.username, `declined by ${ref.toHospitalId}`, 'MATCHING', {
      onlyFrom: ['SOFT_HOLD'],
      excludeHospital: true,
    });
    if (!r.released) throw new HttpError(409, 'OFFER_CLOSED', 'This offer is no longer open', { state: r.state });
    await signalOffer(token, 'DECLINE');
    return getReferralDetail(id);
  },

  /** Referring side gives up on the current offer (no answer yet) and wants the next hospital now. */
  'POST /referrals/{id}/skip': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'ReleaseHold', { referral: ref });
    const token = await getOfferToken(id);
    const r = await releaseHold(id, auth.username, `skipped by referrer (no answer from ${ref.toHospitalId})`, 'MATCHING', {
      onlyFrom: ['SOFT_HOLD'],
      excludeHospital: true,
    });
    if (!r.released) throw new HttpError(409, 'OFFER_CLOSED', 'There is no open offer to skip', { state: r.state });
    await signalOffer(token, 'SKIP');
    return getReferralDetail(id);
  },

  /** Cancel the whole referral (patient improved, died, went elsewhere): free any bed, stop the saga. */
  'POST /referrals/{id}/cancel': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'ReleaseHold', { referral: ref });
    const b = ev.body ? parseBody(ev, CancelReferralSchema) : {};
    const label = b.reasonCode ? CANCEL_REASON_LABELS[b.reasonCode] : '';
    const extra = b.reason?.trim() ?? '';
    const reasonText = [label, extra].filter(Boolean).join(' — ') || 'Referral cancelled';
    const cancelMeta = { cancelReason: reasonText, cancelReasonCode: b.reasonCode, cancelledBy: auth.username };
    const detail = `cancelled · ${reasonText}`;
    const r = await releaseHold(id, auth.username, detail, 'CANCELLED', { cancelMeta });
    if (!r.released) {
      const ok =
        (await transitionState(id, 'MATCHING', 'CANCELLED', auth.username, detail, cancelMeta)) ||
        (await transitionState(id, 'ESCALATED', 'CANCELLED', auth.username, detail, cancelMeta));
      if (!ok && r.state !== 'CANCELLED') {
        throw new HttpError(409, 'BAD_STATE', `Referral is ${r.state}; cannot cancel`, { state: r.state });
      }
    }
    await stopSaga(ref.sagaRun ?? id, `cancelled by ${auth.username}: ${reasonText}`);
    if (ref.ambulanceId) {
      await freeAmbulance(ref.ambulanceId, id, {
        kind: 'CANCELLED',
        refId: id,
        patientLabel: ref.patient.label,
        reason: reasonText,
        reasonCode: b.reasonCode,
        by: auth.username,
        at: new Date().toISOString(),
      });
    }
    return getReferralDetail(id);
  },

  /** Patient arrived and handed over: held -> occupied. */
  'POST /referrals/{id}/handover': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'Handover', { referral: ref });
    await consumeHold(id, auth.username);
    if (ref.ambulanceId) await freeAmbulance(ref.ambulanceId, id); // unit back on the free list
    return getReferralDetail(id);
  },
});
