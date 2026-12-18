// Types shared by the backend and the frontend (the frontend imports this file via the @shared alias).

export const WARDS = ['ICU', 'PICU', 'HDU', 'GEN', 'ISO'] as const;
export type Ward = (typeof WARDS)[number];

export const ROLES = ['Doctor', 'HospitalDesk', 'Crew', 'ControlRoom'] as const;
export type Role = (typeof ROLES)[number];

export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type Priority = (typeof PRIORITIES)[number];

export type ReferralState =
  | 'CREATED'
  | 'TRIAGED'
  | 'MATCHING'
  | 'SOFT_HOLD'
  | 'ESCALATED'
  | 'CONFIRMED'
  | 'DISPATCHED'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'ARRIVED'
  | 'HANDED_OVER'
  | 'REROUTING'
  | 'CANCELLED';

/** Invariant: total = occupied + held + available, and available >= 0. */
export interface Capacity {
  ward: Ward;
  total: number;
  occupied: number;
  held: number;
  available: number;
  ver: number;
  updatedAt: string;
}

export interface Department {
  code: string;
  name: string;
  /** ISO time until which a specialist is on duty; null = not on duty. */
  onDutyUntil: string | null;
}

export interface Equipment {
  code: string;
  name: string;
  working: number;
  total: number;
}

export type HospitalTier = 'DH' | 'CH' | 'MC' | 'CHC' | 'SPL';

export interface Hospital {
  id: string;
  name: string;
  short: string;
  lat: number;
  lng: number;
  tier: HospitalTier;
  /** Hours of oxygen left at current consumption. */
  o2Hours: number;
  /** Rolling average time this hospital takes to answer an offer. */
  avgAcceptSec: number;
  capacity: Partial<Record<Ward, Capacity>>;
  departments: Record<string, Department>;
  equipment: Record<string, Equipment>;
}

export interface Needs {
  ward: Ward;
  equipment: string[];
  department?: string;
}

export interface Patient {
  label: string;
  ageYears?: number;
  sex?: 'M' | 'F' | 'O';
  spo2?: number;
  rr?: number;
  notes?: string;
}

export interface Referral {
  id: string;
  state: ReferralState;
  priority: Priority;
  needs: Needs;
  patient: Patient;
  fromHospitalId: string;
  toHospitalId?: string;
  holdAttempt: number;
  /** Hospitals that declined or let the offer expire; the saga never offers them again. */
  excluded?: string[];
  /** Hospital the doctor picked; the saga tries it first if it is still eligible. */
  preferredHospitalId?: string;
  /** Set once an ambulance is dispatched. */
  ambulanceId?: string;
  etaPickupAt?: string;
  etaArrivalAt?: string;
  /** 'road' = Location Service route in current traffic; 'estimate' = straight-line fallback. */
  etaSource?: 'road' | 'estimate';
  /** Set by the watchdog while the transfer is silent for longer than its state allows. */
  watch?: { code: string; level: 1 | 2; message: string; since: string };
  /** After a reroute with an ambulance already on the road: the state to resume once a new bed is accepted. */
  resumeState?: ReferralState;
  /** Name of the saga execution currently driving this referral. */
  sagaRun?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferralEvent {
  at: string;
  from: ReferralState | null;
  to: ReferralState;
  by: string;
  detail?: string;
}

export type HoldStatus = 'ACTIVE' | 'RELEASED' | 'CONSUMED';

export interface Hold {
  refId: string;
  hospitalId: string;
  ward: Ward;
  attempt: number;
  status: HoldStatus;
  expiresAt: string;
  createdAt: string;
}

export interface ScoreParts {
  eta: number;
  spare: number;
  specialist: number;
  load6h: number;
  acceptFast: number;
  o2: number;
}

export interface Candidate {
  hospitalId: string;
  name: string;
  etaMin: number;
  distanceKm: number;
  available: number;
  score: number;
  parts: ScoreParts;
  why: string;
}

export interface Rejected {
  hospitalId: string;
  name: string;
  reason: string;
}

export interface MatchResult {
  candidates: Candidate[];
  rejected: Rejected[];
  /** Weights used for this ranking (they depend on priority). */
  weights: ScoreParts;
}

export type AmbulanceStatus = 'free' | 'to_pickup' | 'with_patient' | 'at_hospital';

export interface Ambulance {
  id: string;
  unitType: 'ALS' | 'BLS';
  status: AmbulanceStatus;
  lat: number;
  lng: number;
  crew: string;
  baseHospitalId: string;
  refId?: string;
  /** When the road ETA was last recomputed from this unit's GPS (throttle). */
  etaAt?: string;
  updatedAt: string;
}
