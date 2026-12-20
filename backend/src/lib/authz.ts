// Who may do what: the role rules, mirrored by the Cedar policies in template.yaml.
//
// Source of truth: Cedar policies in Amazon Verified Permissions (template.yaml -> PolicyStore).
// Every API permission check calls IsAuthorized. The same rules are mirrored here in code (isAllowed):
//   - every AVP decision is compared with the mirror; a disagreement is logged loudly (policy drift)
//   - if AVP can't be reached, the mirror decides, so a permissions-service blip never stops a referral
//   - unit tests run against the mirror; scripts/avp-check.ts proves AVP and the mirror agree.
import { IsAuthorizedCommand, VerifiedPermissionsClient, type EntityItem } from '@aws-sdk/client-verifiedpermissions';
import type { Referral, Role } from '../shared/types';
import { DISTRICT } from './ddb';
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

/** Local mirror of the Cedar policies. Keep in step with template.yaml (avp-check verifies it). */
export function isAllowed(a: Auth, action: Action, r: Resource = {}): boolean {
  if (has(a, 'ControlRoom')) return true; // district control room can see and override everything
  const ref = r.referral;
  switch (action) {
    case 'ReadCapacity':
      return has(a, 'Doctor', 'HospitalDesk', 'Crew');
    case 'UpdateCapacity':
      return has(a, 'HospitalDesk') && sameHospital(a, r.hospitalId);
    case 'CreateReferral':
    case 'Match':
      return has(a, 'Doctor', 'HospitalDesk');
    case 'ListAllReferrals':
    case 'PlaceHold':
      return false; // control room only (manual hold = override)
    case 'ReadReferral':
    case 'ReleaseHold':
      return (
        !!ref &&
        has(a, 'Doctor', 'HospitalDesk') &&
        (sameHospital(a, ref.fromHospitalId) || sameHospital(a, ref.toHospitalId))
      );
    case 'RespondToOffer':
    case 'Handover':
      // Only the receiving hospital's desk can accept, decline or receive the patient.
      return !!ref && has(a, 'HospitalDesk') && sameHospital(a, ref.toHospitalId);
  }
}

// ------------------------------------------------------------------ Verified Permissions
const POLICY_STORE_ID = process.env.POLICY_STORE_ID ?? '';
const avp = new VerifiedPermissionsClient({});
const NS = 'ShishirSetu';

/** Cedar request for (principal, action, resource), with the entities the policies read. */
export function cedarRequest(a: Auth, action: Action, r: Resource) {
  const principal = { entityType: `${NS}::User`, entityId: a.username };
  const entities: EntityItem[] = [
    {
      identifier: principal,
      attributes: a.hospitalId ? { hospital: { string: a.hospitalId } } : {},
      parents: a.roles.map((role) => ({ entityType: `${NS}::Role`, entityId: role })),
    },
  ];
  let resource: { entityType: string; entityId: string };
  if (r.referral) {
    resource = { entityType: `${NS}::Referral`, entityId: r.referral.id };
    entities.push({
      identifier: resource,
      attributes: {
        fromHospital: { string: r.referral.fromHospitalId },
        ...(r.referral.toHospitalId ? { toHospital: { string: r.referral.toHospitalId } } : {}),
      },
    });
  } else if (r.hospitalId) {
    resource = { entityType: `${NS}::Hospital`, entityId: r.hospitalId };
    entities.push({ identifier: resource, attributes: { code: { string: r.hospitalId } } });
  } else {
    resource = { entityType: `${NS}::District`, entityId: DISTRICT };
  }
  return {
    policyStoreId: POLICY_STORE_ID,
    principal,
    action: { actionType: `${NS}::Action`, actionId: action },
    resource,
    entities: { entityList: entities },
  };
}

/** AVP decision, or null if AVP is not configured / not reachable. */
export async function avpDecision(a: Auth, action: Action, r: Resource): Promise<boolean | null> {
  if (!POLICY_STORE_ID) return null;
  try {
    const out = await avp.send(new IsAuthorizedCommand(cedarRequest(a, action, r)));
    return out.decision === 'ALLOW';
  } catch (err) {
    console.error(JSON.stringify({ avp: 'unreachable, using local mirror', action, error: (err as Error).name }));
    return null;
  }
}

/** Decide with Verified Permissions (mirror as cross-check and fallback). */
export async function allowed(a: Auth, action: Action, r: Resource = {}): Promise<boolean> {
  const local = isAllowed(a, action, r);
  const remote = await avpDecision(a, action, r);
  if (remote !== null && remote !== local) {
    // Policy drift: trust AVP (the managed source of truth) but make it visible.
    console.error(JSON.stringify({ avp: 'DRIFT', action, user: a.username, avpAllows: remote, mirrorAllows: local }));
  }
  return remote ?? local;
}

export async function authorize(a: Auth, action: Action, r: Resource = {}): Promise<void> {
  if (!(await allowed(a, action, r))) {
    throw new HttpError(403, 'FORBIDDEN', `${a.username} may not ${action}`);
  }
}
