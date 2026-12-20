// Referrals: create (after the doctor confirms triage), list for the board, read one with its history.
import { allowed, authorize } from '../lib/authz';
import { HttpError, parseBody, pathParam, router } from '../lib/http';
import { saveIsbar } from '../lib/isbar';
import { createReferral, getReferral, getReferralDetail, listReferrals, newReferralId, transitionState } from '../lib/referrals';
import { startSaga } from '../lib/saga';
import { CreateReferralSchema, IsbarSchema } from '../shared/schemas';
import type { Referral } from '../shared/types';

export const handler = router({
  'POST /referrals': async (ev, auth) => {
    await authorize(auth, 'CreateReferral');
    const b = parseBody(ev, CreateReferralSchema);
    const isControl = auth.roles.includes('ControlRoom');
    const fromHospitalId = isControl ? b.fromHospitalId : auth.hospitalId;
    if (!fromHospitalId) throw new HttpError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    const now = new Date().toISOString();
    const referral: Referral = {
      id: newReferralId(),
      // Triage is confirmed by the doctor before submit, so matching can start at once.
      state: 'MATCHING',
      priority: b.priority,
      needs: b.needs,
      patient: b.patient,
      fromHospitalId,
      holdAttempt: 0,
      excluded: [],
      preferredHospitalId: b.preferredHospitalId,
      sagaRun: undefined,
      createdBy: auth.username,
      createdAt: now,
      updatedAt: now,
    };
    if (b.preferredHospitalId === fromHospitalId) {
      throw new HttpError(400, 'BAD_REQUEST', 'Cannot refer a patient to the hospital they are leaving');
    }
    await createReferral(referral);
    try {
      await startSaga(referral.id); // holds the best bed and runs the offer cascade
    } catch (err) {
      console.error('Could not start saga', { id: referral.id, err });
      await transitionState(referral.id, 'MATCHING', 'CANCELLED', 'system', 'could not start matching; please refer again');
      throw new HttpError(503, 'SAGA_DOWN', 'Matching is unavailable right now. Please try again.');
    }
    return { referral };
  },

  'GET /referrals': async (_ev, auth) => {
    const all = await allowed(auth, 'ListAllReferrals');
    if (!all && !auth.hospitalId) throw new HttpError(403, 'FORBIDDEN', 'No hospital on this account');
    return { referrals: await listReferrals(all ? null : auth.hospitalId) };
  },

  'GET /referrals/{id}': async (ev, auth) => {
    const detail = await getReferralDetail(pathParam(ev, 'id'));
    await authorize(auth, 'ReadReferral', { referral: detail.referral });
    return detail;
  },

  'POST /referrals/{id}/isbar': async (ev, auth) => {
    const id = pathParam(ev, 'id');
    const ref = await getReferral(id);
    await authorize(auth, 'ReleaseHold', { referral: ref });
    const b = parseBody(ev, IsbarSchema);
    const isbar = await saveIsbar(id, b, auth.username);
    return { isbar };
  },
});
