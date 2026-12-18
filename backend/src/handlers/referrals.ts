// Referrals: create (after the doctor confirms triage), list for the board, read one with its history.
import { authorize, isAllowed } from '../lib/authz';
import { HttpError, parseBody, pathParam, router } from '../lib/http';
import { createReferral, getReferralDetail, listReferrals, newReferralId } from '../lib/referrals';
import { CreateReferralSchema } from '../shared/schemas';
import type { Referral } from '../shared/types';

export const handler = router({
  'POST /referrals': async (ev, auth) => {
    authorize(auth, 'CreateReferral');
    const b = parseBody(ev, CreateReferralSchema);
    const isControl = auth.roles.includes('ControlRoom');
    const fromHospitalId = isControl ? b.fromHospitalId : auth.hospitalId;
    if (!fromHospitalId) throw new HttpError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    const now = new Date().toISOString();
    const referral: Referral = {
      id: newReferralId(),
      // Triage is confirmed by the doctor before submit, so matching can start at once.
      // From Saturday the Step Functions saga takes over from here.
      state: 'MATCHING',
      priority: b.priority,
      needs: b.needs,
      patient: b.patient,
      fromHospitalId,
      holdAttempt: 0,
      createdBy: auth.username,
      createdAt: now,
      updatedAt: now,
    };
    await createReferral(referral);
    return { referral };
  },

  'GET /referrals': async (_ev, auth) => {
    const all = isAllowed(auth, 'ListAllReferrals');
    if (!all && !auth.hospitalId) throw new HttpError(403, 'FORBIDDEN', 'No hospital on this account');
    return { referrals: await listReferrals(all ? null : auth.hospitalId) };
  },

  'GET /referrals/{id}': async (ev, auth) => {
    const detail = await getReferralDetail(pathParam(ev, 'id'));
    authorize(auth, 'ReadReferral', { referral: detail.referral });
    return detail;
  },
});
