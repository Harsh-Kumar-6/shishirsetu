import { describe, expect, it } from 'vitest';
import { pickBumpVictim, resumeStateAfterReroute, watchIssue, watchLevel } from '../src/lib/policies';
import type { Referral } from '../src/shared/types';

const NOW = Date.parse('2026-12-19T10:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const inMin = (min: number) => new Date(NOW + min * 60_000).toISOString();
const ref = (id: string, over: Partial<Referral>): Referral =>
  ({ id, state: 'SOFT_HOLD', priority: 'P2', needs: { ward: 'ICU', equipment: [] }, patient: { label: id },
     fromHospitalId: 'A', holdAttempt: 1, createdBy: 'x', createdAt: ago(30), updatedAt: ago(1), ...over }) as Referral;

describe('pickBumpVictim (walk-in takes a held bed)', () => {
  it('bumps an unanswered offer before anything accepted or on the road', () => {
    const v = pickBumpVictim([ref('road', { state: 'IN_TRANSIT', etaArrivalAt: inMin(20) }), ref('offer', { state: 'SOFT_HOLD' }), ref('acc', { state: 'CONFIRMED' })]);
    expect(v?.id).toBe('offer');
  });
  it('between two ambulances on the road, bumps the one arriving later', () => {
    const v = pickBumpVictim([ref('soon', { state: 'IN_TRANSIT', etaArrivalAt: inMin(5) }), ref('later', { state: 'IN_TRANSIT', etaArrivalAt: inMin(25) })]);
    expect(v?.id).toBe('later');
  });
  it('never bumps a patient who has already arrived', () => {
    expect(pickBumpVictim([ref('door', { state: 'ARRIVED' })])).toBeNull();
  });
  it('keeps the ambulance going after a reroute', () => {
    expect(resumeStateAfterReroute(ref('x', { state: 'DISPATCHED', ambulanceId: '01' }))).toBe('DISPATCHED');
    expect(resumeStateAfterReroute(ref('x', { state: 'IN_TRANSIT', ambulanceId: '01' }))).toBe('IN_TRANSIT');
    expect(resumeStateAfterReroute(ref('x', { state: 'CONFIRMED' }))).toBeUndefined();
  });
});

describe('watchIssue (silent longer than its state allows)', () => {
  it('flags an accepted transfer with no ambulance after 5 min', () => {
    expect(watchIssue(ref('r', { state: 'CONFIRMED', updatedAt: ago(4) }), NOW)).toBeNull();
    expect(watchIssue(ref('r', { state: 'CONFIRMED', updatedAt: ago(7) }), NOW)?.code).toBe('NO_AMBULANCE');
  });
  it('flags a late pickup 10 min past the ETA', () => {
    expect(watchIssue(ref('r', { state: 'DISPATCHED', etaPickupAt: ago(8) }), NOW)).toBeNull();
    expect(watchIssue(ref('r', { state: 'DISPATCHED', etaPickupAt: ago(12) }), NOW)?.code).toBe('PICKUP_LATE');
  });
  it('flags an overdue arrival and a pending handover', () => {
    expect(watchIssue(ref('r', { state: 'IN_TRANSIT', etaArrivalAt: ago(11) }), NOW)?.code).toBe('ARRIVAL_OVERDUE');
    expect(watchIssue(ref('r', { state: 'ARRIVED', updatedAt: ago(16) }), NOW)?.code).toBe('HANDOVER_PENDING');
  });
  it('flags an offer the saga should have closed', () => {
    expect(watchIssue(ref('r', { state: 'SOFT_HOLD', updatedAt: ago(2) }), NOW)).toBeNull();
    expect(watchIssue(ref('r', { state: 'SOFT_HOLD', updatedAt: ago(6) }), NOW)?.code).toBe('OFFER_STUCK');
  });
  it('ignores finished referrals', () => {
    expect(watchIssue(ref('r', { state: 'HANDED_OVER', updatedAt: ago(500) }), NOW)).toBeNull();
  });
  it('goes red after 5 minutes of the same problem', () => {
    expect(watchLevel(undefined, NOW)).toBe(1);
    expect(watchLevel(ago(3), NOW)).toBe(1);
    expect(watchLevel(ago(6), NOW)).toBe(2);
  });
});
