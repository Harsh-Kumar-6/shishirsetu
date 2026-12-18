// λ capacity: district snapshot, nurse capacity updates, departments / equipment / oxygen.
import { authorize } from '../lib/authz';
import { adjustCapacity, districtSnapshot, getHospital, updateResources } from '../lib/capacity';
import { parseBody, pathParam, router } from '../lib/http';
import { CapacityChangeSchema, ResourcesSchema } from '../shared/schemas';

export const handler = router({
  'GET /hospitals': async (_ev, auth) => {
    authorize(auth, 'ReadCapacity');
    return { hospitals: await districtSnapshot(), at: new Date().toISOString() };
  },

  'GET /hospitals/{id}': async (ev, auth) => {
    authorize(auth, 'ReadCapacity');
    return { hospital: await getHospital(pathParam(ev, 'id')) };
  },

  'POST /hospitals/{id}/capacity': async (ev, auth) => {
    const hospitalId = pathParam(ev, 'id');
    authorize(auth, 'UpdateCapacity', { hospitalId });
    const b = parseBody(ev, CapacityChangeSchema);
    return { capacity: await adjustCapacity(hospitalId, b.ward, b.occupiedDelta, b.totalDelta) };
  },

  'POST /hospitals/{id}/resources': async (ev, auth) => {
    const hospitalId = pathParam(ev, 'id');
    authorize(auth, 'UpdateCapacity', { hospitalId });
    return { hospital: await updateResources(hospitalId, parseBody(ev, ResourcesSchema)) };
  },
});
