// λ matcher: rank hospitals for a set of needs.
import { authorize } from '../lib/authz';
import { districtSnapshot } from '../lib/capacity';
import { HttpError, parseBody, router } from '../lib/http';
import { rankHospitals } from '../lib/matcher';
import { MatchSchema } from '../shared/schemas';

export const handler = router({
  'POST /match': async (ev, auth) => {
    authorize(auth, 'Match');
    const b = parseBody(ev, MatchSchema);
    const fromId = b.fromHospitalId ?? auth.hospitalId;
    if (!fromId) throw new HttpError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    const hospitals = await districtSnapshot();
    const from = hospitals.find((h) => h.id === fromId);
    if (!from) throw new HttpError(404, 'NOT_FOUND', `No hospital ${fromId}`);
    return rankHospitals(hospitals, b.needs, from, { excludeHospitalIds: [fromId], priority: b.priority });
  },
});
