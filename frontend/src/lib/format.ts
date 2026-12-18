import type { ReferralState, Ward } from '@shared/types';

export const WARD_NAMES: Record<Ward, string> = {
  ICU: 'Intensive care',
  PICU: 'Paediatric ICU',
  HDU: 'High dependency',
  GEN: 'General',
  ISO: 'Isolation',
};

export const EQUIPMENT: Record<string, string> = { VENT: 'Ventilator', BIPAP: 'BiPAP', HFNC: 'High-flow O₂' };
export const DEPARTMENTS: Record<string, string> = { PULMO: 'Pulmonology', PEDS: 'Paediatrics', ANES: 'Anaesthesia' };

export const STATE_LABEL: Record<ReferralState, string> = {
  CREATED: 'Created',
  TRIAGED: 'Triaged',
  MATCHING: 'Finding bed',
  SOFT_HOLD: 'Offered',
  ESCALATED: 'Escalated',
  CONFIRMED: 'Accepted',
  DISPATCHED: 'Dispatched',
  PICKED_UP: 'Picked up',
  IN_TRANSIT: 'In transit',
  ARRIVED: 'Arrived',
  HANDED_OVER: 'Handed over',
  REROUTING: 'Rerouting',
  CANCELLED: 'Cancelled',
};

export const ACTIVE_STATES: ReferralState[] = [
  'CREATED', 'TRIAGED', 'MATCHING', 'SOFT_HOLD', 'ESCALATED', 'CONFIRMED',
  'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'REROUTING',
];

export const isActive = (s: ReferralState) => ACTIVE_STATES.includes(s);

export function clock(ms: number) {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function hhmm(iso: string) {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function mmss(totalSec: number) {
  const s = Math.max(0, Math.floor(totalSec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function ago(iso: string, now: number) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ');

/** "14 min" until an ISO time (or "now"), for ETAs. */
export function minsUntil(iso: string | undefined, now: number) {
  if (!iso) return '—';
  const m = Math.round((new Date(iso).getTime() - now) / 60_000);
  return m <= 0 ? 'now' : `${m} min`;
}
