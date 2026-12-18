// λ capacity: district snapshot, nurse capacity updates, departments / equipment / oxygen.
import { authorize } from '../lib/authz';
import { adjustCapacity, districtSnapshot, getHospital, updateResources } from '../lib/capacity';
import { HttpError, parseBody, pathParam, router } from '../lib/http';
import { admitWalkInWithBump } from '../lib/overcommit';
import { CapacityChangeSchema, ResourcesSchema } from '../shared/schemas';

export const handler = router({
  'GET /hospitals': async (_ev, auth) => {
    await authorize(auth, 'ReadCapacity');
    return { hospitals: await districtSnapshot(), at: new Date().toISOString() };
  },

  'GET /hospitals/{id}': async (ev, auth) => {
    await authorize(auth, 'ReadCapacity');
    return { hospital: await getHospital(pathParam(ev, 'id')) };
  },

  'POST /hospitals/{id}/capacity': async (ev, auth) => {
    const hospitalId = pathParam(ev, 'id');
    await authorize(auth, 'UpdateCapacity', { hospitalId });
    const b = parseBody(ev, CapacityChangeSchema);
    try {
      return { capacity: await adjustCapacity(hospitalId, b.ward, b.occupiedDelta, b.totalDelta) };
    } catch (err) {
      const walkIn = b.force && b.occupiedDelta === 1 && b.totalDelta === 0;
      if (walkIn && err instanceof HttpError && err.code === 'OVER_COMMIT') {
        return admitWalkInWithBump(hospitalId, b.ward, auth.username);
      }
      throw err;
    }
  },

  'POST /hospitals/{id}/resources': async (ev, auth) => {
    const hospitalId = pathParam(ev, 'id');
    await authorize(auth, 'UpdateCapacity', { hospitalId });
    return { hospital: await updateResources(hospitalId, parseBody(ev, ResourcesSchema)) };
  },
});
