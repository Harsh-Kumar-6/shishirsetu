import type { ReferralState } from './types';

export const ACTIVE_STATES: ReferralState[] = [
  'CREATED', 'TRIAGED', 'MATCHING', 'SOFT_HOLD', 'ESCALATED', 'CONFIRMED',
  'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'REROUTING',
];
export const isActive = (s: ReferralState) => ACTIVE_STATES.includes(s);
