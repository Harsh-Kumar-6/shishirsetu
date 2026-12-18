import type {
  Capacity,
  Hold,
  Hospital,
  MatchResult,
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

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, retried = false): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: await idToken(retried), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && !retried) return call<T>(method, path, body, true);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, data.code ?? 'HTTP_' + res.status, data.message ?? res.statusText, data);
  }
  return data as T;
}

export interface ReferralDetail {
  referral: Referral;
  events: ReferralEvent[];
  hold: Hold | null;
}

export type HoldResult = { won: true; hold: Hold; replay: boolean } | { won: false; reason: 'NO_BED' };

export const api = {
  hospitals: () => call<{ hospitals: Hospital[]; at: string }>('GET', '/hospitals'),
  hospital: (id: string) => call<{ hospital: Hospital }>('GET', `/hospitals/${id}`),
  capacity: (id: string, b: { ward: Ward; occupiedDelta?: number; totalDelta?: number }) =>
    call<{ capacity: Capacity }>('POST', `/hospitals/${id}/capacity`, b),
  resources: (
    id: string,
    b: {
      o2Hours?: number;
      department?: { code: string; onDutyUntil: string | null };
      equipment?: { code: string; working: number };
    },
  ) => call<{ hospital: Hospital }>('POST', `/hospitals/${id}/resources`, b),
  match: (needs: Needs, priority: Priority, fromHospitalId?: string) =>
    call<MatchResult>('POST', '/match', { needs, priority, fromHospitalId }),
  createReferral: (b: { priority: Priority; needs: Needs; patient: Patient; fromHospitalId?: string }) =>
    call<{ referral: Referral }>('POST', '/referrals', b),
  referrals: () => call<{ referrals: Referral[] }>('GET', '/referrals'),
  referral: (id: string) => call<ReferralDetail>('GET', `/referrals/${id}`),
  hold: (id: string, hospitalId: string, attempt: number) =>
    call<HoldResult>('POST', `/referrals/${id}/hold`, { hospitalId, attempt }),
  accept: (id: string) => call<ReferralDetail>('POST', `/referrals/${id}/accept`),
  decline: (id: string) => call<ReferralDetail>('POST', `/referrals/${id}/decline`),
  release: (id: string, reason: string) => call<{ released: boolean }>('POST', `/referrals/${id}/release`, { reason }),
  handover: (id: string) => call<ReferralDetail>('POST', `/referrals/${id}/handover`),
};
