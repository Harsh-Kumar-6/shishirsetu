
import type {
  Ambulance,
  CancelReasonCode,
  Capacity,
  EnRouteEntry,
  Hold,
  Hospital,
  Isbar,
  MatchResult,
  MedGiven,
  Needs,
  Patient,
  Priority,
  Referral,
  ReferralEvent,
  Ward,
} from '@shared/types';
import { idToken } from './auth';

const API = import.meta.env.VITE_API_URL as string;

export class ApiError extends Error {
  status: number;
  code: string;
  data: Record<string, unknown>;

  constructor(status: number, code: string, message: string, data: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  retried = false,
): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: await idToken(retried),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 401 && !retried) {
    return call<T>(method, path, body, true);
  }

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.code ?? 'HTTP_' + res.status,
      data.message ?? res.statusText,
      data,
    );
  }

  return data as T;
}

export interface ReferralDetail {
  referral: Referral;
  events: ReferralEvent[];
  hold: Hold | null;
  isbar?: Isbar | null;
}

export interface Place {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface CrewJob {
  ambulance: Ambulance;
  referral: Referral | null;
  from?: Place;
  to?: Place | null;
  isbar?: Isbar | null;
}

export interface TriageSuggestion {
  patientLabel: string;
  ageYears: number | null;
  sex: 'M' | 'F' | 'O' | null;
  spo2: number | null;
  respRate: number | null;
  ward: Needs['ward'];
  equipment: string[];
  department: string | null;
  priority: Priority;
  reasons: string[];
  missing: string[];
}

export interface TriageResult {
  suggestion: TriageSuggestion;
  model: TriageSuggestion;
  adjustments: string[];
  modelId: string;
  latencyMs: number;
}

export interface Alert {
  id: string;
  at: string;
  severity: 'red' | 'amber';
  kind: string;
  title: string;
  detail: string;
  refId?: string;
  hospitalId?: string;
  ackBy?: string;
  ackAt?: string;
}

export interface WardForecast {
  hospitalId: string;
  ward: Needs['ward'];
  total: number;
  now: number;
  h6: number;
  h12: number;
  h24: number;
  trendPerHour: number;
}

export interface Forecast {
  at: string;
  whatIf?: boolean;
  env: {
    source: 'open-meteo' | 'unavailable' | 'what-if';
    pm25Now: number | null;
    pm25Next24Max: number | null;
    aqi: number | null;
    category: string | null;
    tempNowC: number | null;
    nightMinC: number | null;
  };
  multiplier: number;
  risk: 'normal' | 'raised' | 'high' | 'severe';
  wards: Record<string, WardForecast>;
  fillingNext: { hospitalId: string; ward: Needs['ward']; h6: number }[];
}

export interface CopilotAnswer {
  answer: string;
  highlights: { hospitalIds: string[]; ambulanceIds: string[] };
  tools: { name: string; summary: string }[];
  latencyMs: number;
  model: string;
}

export const api = {
  copilot: (question: string, history: { role: 'user' | 'assistant'; text: string }[]) =>
    call<CopilotAnswer>('POST', '/copilot', { question, history }),

  forecast: () =>
    call<{ forecast: Forecast | null }>('GET', '/forecast'),

  runForecast: (whatIf?: { aqi: number; nightMinC: number }) =>
    call<{ forecast: Forecast }>('POST', '/forecast/run', whatIf ? { whatIf } : undefined),

  alerts: () =>
    call<{ alerts: Alert[] }>('GET', '/alerts'),

  ackAlert: (id: string) =>
    call<{ ok: boolean }>('POST', `/alerts/${id}/ack`),

  triage: (note: string) =>
    call<TriageResult>('POST', '/triage', { note }),

  hospitals: () =>
    call<{ hospitals: Hospital[]; at: string }>('GET', '/hospitals'),

  hospital: (id: string) =>
    call<{ hospital: Hospital }>('GET', `/hospitals/${id}`),

  capacity: (
    id: string,
    b: { ward: Ward; occupiedDelta?: number; totalDelta?: number; force?: boolean },
  ) =>
    call<{ capacity: Capacity; bumped?: Referral }>('POST', `/hospitals/${id}/capacity`, b),

  resources: (
    id: string,
    b: {
      o2Hours?: number;
      department?: { code: string; onDutyUntil: string | null };
      equipment?: { code: string; working: number };
    },
  ) =>
    call<{ hospital: Hospital }>('POST', `/hospitals/${id}/resources`, b),

  // Road-based ETA matching
  match: (
    needs: Needs,
    priority: Priority,
    fromHospitalId?: string,
    etaSource?: 'road' | 'straight',
  ) =>
    call<MatchResult>('POST', '/match', {
      needs,
      priority,
      fromHospitalId,
      ...(etaSource ? { etaSource } : {}),
    }),

  createReferral: (b: {
    priority: Priority;
    needs: Needs;
    patient: Patient;
    fromHospitalId?: string;
    preferredHospitalId?: string;
  }) =>
    call<{ referral: Referral }>('POST', '/referrals', b),

  referrals: () =>
    call<{ referrals: Referral[] }>('GET', '/referrals'),

  referral: (id: string) =>
    call<ReferralDetail>('GET', `/referrals/${id}`),

  accept: (id: string) =>
    call<ReferralDetail>('POST', `/referrals/${id}/accept`),

  decline: (id: string) =>
    call<ReferralDetail>('POST', `/referrals/${id}/decline`),

  skip: (id: string) =>
    call<ReferralDetail>('POST', `/referrals/${id}/skip`),

  // Cancellation reason + optional explanation
  cancel: (
    id: string,
    b?: { reasonCode?: CancelReasonCode; reason?: string },
  ) =>
    call<ReferralDetail>('POST', `/referrals/${id}/cancel`, b),

  handover: (id: string) =>
    call<ReferralDetail>('POST', `/referrals/${id}/handover`),

  // ISBAR clinical handover
  saveIsbar: (
    id: string,
    b: {
      situation: string;
      background: string;
      assessment: string;
      recommendation: string;
      medsGiven: Omit<MedGiven, 'by'>[];
    },
  ) =>
    call<{ isbar: Isbar }>('POST', `/referrals/${id}/isbar`, b),

  ambulances: () =>
    call<{ ambulances: Ambulance[] }>('GET', '/ambulances'),

  crewMe: () =>
    call<CrewJob>('GET', '/crew/me'),

  crewStatus: (to: 'PICKED_UP' | 'IN_TRANSIT' | 'ARRIVED', at?: string) =>
    call<{ referral: Referral; already?: boolean }>('POST', '/crew/status', { to, at }),

  crewLocation: (lat: number, lng: number, at?: string) =>
    call<{ ok: boolean }>('POST', '/crew/location', { lat, lng, at }),

  // ISBAR update from ambulance crew
  crewLogIsbar: (
    entry: Omit<EnRouteEntry, 'by' | 'at'> & { at?: string },
  ) =>
    call<{ isbar: Isbar }>('POST', '/crew/isbar', entry),
};
