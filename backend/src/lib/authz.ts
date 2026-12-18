// Role rules from section 03 of the approach doc. Written as one function shaped like Cedar
// policies (principal, action, resource) so it can move to Verified Permissions in Tier 3.
import type { Referral, Role } from '../shared/types';
import { HttpError, type Auth } from './http';

export type Action =
  | 'ReadCapacity'
  | 'UpdateCapacity'
  | 'CreateReferral'
  | 'Match'
  | 'ReadReferral'
  | 'ListAllReferrals'
  | 'PlaceHold'
  | 'RespondToOffer'
  | 'ReleaseHold'
  | 'Handover';

export interface Resource {
  hospitalId?: string;
  referral?: Referral;
}

const has = (a: Auth, ...roles: Role[]) => roles.some((r) => a.roles.includes(r));
const sameHospital = (a: Auth, id?: string) => !!a.hospitalId && a.hospitalId === id;

export function isAllowed(a: Auth, action: Action, r: Resource = {}): boolean {
  if (has(a, 'ControlRoom')) return true; // district control room can see and override everything
  const ref = r.referral;
  switch (action) {
    case 'ReadCapacity':
      return a.roles.length > 0;
    case 'UpdateCapacity':
      return has(a, 'HospitalDesk') && sameHospital(a, r.hospitalId);
    case 'CreateReferral':
    case 'Match':
      return has(a, 'Doctor', 'HospitalDesk');
    case 'ListAllReferrals':
      return false;
    case 'ReadReferral':
      return (
        !!ref &&
        has(a, 'Doctor', 'HospitalDesk') &&
        (sameHospital(a, ref.fromHospitalId) || sameHospital(a, ref.toHospitalId))
      );
    case 'PlaceHold':
      // The referring side asks for a bed (the saga does this automatically from Saturday).
      return !!ref && has(a, 'Doctor', 'HospitalDesk') && sameHospital(a, ref.fromHospitalId);
    case 'RespondToOffer':
    case 'Handover':
      // Only the receiving hospital's desk can accept, decline or receive the patient.
      return !!ref && has(a, 'HospitalDesk') && sameHospital(a, ref.toHospitalId);
    case 'ReleaseHold':
      return (
        !!ref &&
        has(a, 'Doctor', 'HospitalDesk') &&
        (sameHospital(a, ref.fromHospitalId) || sameHospital(a, ref.toHospitalId))
      );
  }
}

export function authorize(a: Auth, action: Action, r: Resource = {}): void {
  if (!isAllowed(a, action, r)) {
    throw new HttpError(403, 'FORBIDDEN', `${a.username} may not ${action}`);
  }
}
