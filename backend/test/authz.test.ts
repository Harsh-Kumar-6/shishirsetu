import { describe, expect, it } from 'vitest';
import { isAllowed } from '../src/lib/authz';
import { parseGroups, type Auth } from '../src/lib/http';
import type { Referral } from '../src/shared/types';

const user = (roles: Auth['roles'], hospitalId: string | null = null): Auth => ({ sub: 's', username: 'u', roles, hospitalId });
const ref = { fromHospitalId: 'A', toHospitalId: 'C' } as Referral;

describe('parseGroups', () => {
  it('reads both the array and the HTTP API "[A B]" string forms, dropping unknown groups', () => {
    expect(parseGroups(['Doctor'])).toEqual(['Doctor']);
    expect(parseGroups('[HospitalDesk ControlRoom]')).toEqual(['HospitalDesk', 'ControlRoom']);
    expect(parseGroups('[Admin]')).toEqual([]);
    expect(parseGroups(undefined)).toEqual([]);
  });
});

describe('isAllowed (section 03 table)', () => {
  it('a hospital desk can only edit its own capacity', () => {
    expect(isAllowed(user(['HospitalDesk'], 'C'), 'UpdateCapacity', { hospitalId: 'C' })).toBe(true);
    expect(isAllowed(user(['HospitalDesk'], 'C'), 'UpdateCapacity', { hospitalId: 'D' })).toBe(false);
    expect(isAllowed(user(['Doctor'], 'C'), 'UpdateCapacity', { hospitalId: 'C' })).toBe(false);
  });

  it('only the receiving desk can accept or decline', () => {
    expect(isAllowed(user(['HospitalDesk'], 'C'), 'RespondToOffer', { referral: ref })).toBe(true);
    expect(isAllowed(user(['HospitalDesk'], 'A'), 'RespondToOffer', { referral: ref })).toBe(false);
    expect(isAllowed(user(['Doctor'], 'C'), 'RespondToOffer', { referral: ref })).toBe(false);
  });

  it('crew cannot create referrals; doctors and desks can', () => {
    expect(isAllowed(user(['Crew']), 'CreateReferral')).toBe(false);
    expect(isAllowed(user(['Doctor'], 'A'), 'CreateReferral')).toBe(true);
  });

  it('patient details: own and incoming only, control room sees all', () => {
    expect(isAllowed(user(['Doctor'], 'A'), 'ReadReferral', { referral: ref })).toBe(true);
    expect(isAllowed(user(['HospitalDesk'], 'C'), 'ReadReferral', { referral: ref })).toBe(true);
    expect(isAllowed(user(['Doctor'], 'B'), 'ReadReferral', { referral: ref })).toBe(false);
    expect(isAllowed(user(['ControlRoom']), 'ReadReferral', { referral: ref })).toBe(true);
    expect(isAllowed(user(['ControlRoom']), 'ListAllReferrals')).toBe(true);
    expect(isAllowed(user(['Doctor'], 'A'), 'ListAllReferrals')).toBe(false);
  });

  it('nobody without a group can do anything', () => {
    expect(isAllowed(user([]), 'ReadCapacity')).toBe(false);
  });
});
