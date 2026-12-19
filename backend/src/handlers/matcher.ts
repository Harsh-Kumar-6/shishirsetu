// λ matcher: rank hospitals for a set of needs.
import { authorize } from '../lib/authz';
import { districtSnapshot } from '../lib/capacity';
import { forecast6hMap } from '../lib/forecast';
import { HttpError, parseBody, router } from '../lib/http';
import { rankWithRoadEtas } from '../lib/matchRoad';
import { MatchSchema } from '../shared/schemas';

export const handler = router({
  'POST /match': async (ev, auth) => {
    await authorize(auth, 'Match');
    const b = parseBody(ev, MatchSchema);
    const fromId = b.fromHospitalId ?? auth.hospitalId;
    if (!fromId) throw new HttpError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    const [hospitals, forecast6h] = await Promise.all([districtSnapshot(), forecast6hMap()]);
    const from = hospitals.find((h) => h.id === fromId);
    if (!from) throw new HttpError(404, 'NOT_FOUND', `No hospital ${fromId}`);
    return rankWithRoadEtas(hospitals, b.needs, from, { excludeHospitalIds: [fromId], priority: b.priority, forecast6h });
  },
});
