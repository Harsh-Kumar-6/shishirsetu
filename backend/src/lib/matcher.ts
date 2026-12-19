// Matching engine (section 09): hard filters first, then an explainable weighted score.
// Pure function over a district snapshot so it is cheap to test and to run inside the saga.
import type { Candidate, Hospital, MatchResult, Needs, Priority, ScoreParts } from '../shared/types';

export const WEIGHTS: ScoreParts = {
  eta: 0.35,
  spare: 0.2,
  specialist: 0.15,
  load6h: 0.15,
  acceptFast: 0.1,
  o2: 0.05,
};

/** P1 (critical): minutes matter most, so road time outweighs spare capacity. */
export const WEIGHTS_P1: ScoreParts = {
  eta: 0.5,
  spare: 0.1,
  specialist: 0.15,
  load6h: 0.1,
  acceptFast: 0.1,
  o2: 0.05,
};

export const weightsFor = (p?: Priority): ScoreParts => (p === 'P1' ? WEIGHTS_P1 : WEIGHTS);

export const MIN_O2_HOURS = 4;
const ROAD_FACTOR = 1.35; // straight line -> road distance in a dense city
const CITY_KMH = 32; // ambulance average speed in winter traffic

export interface Origin {
  lat: number;
  lng: number;
}

export function haversineKm(a: Origin, b: Origin): number {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Straight-line ETA estimate. Location Service road ETAs replace this for the top candidates (Tier 2). */
export function estimateEta(from: Origin, to: Origin) {
  const distanceKm = haversineKm(from, to) * ROAD_FACTOR;
  return { distanceKm, etaMin: Math.max(3, Math.round((distanceKm / CITY_KMH) * 60)) };
}

export interface EtaOverride {
  etaMin: number;
  distanceKm: number;
  source: 'road' | 'estimate';
}

export interface MatchOptions {
  now?: Date;
  /** Hospital the patient is leaving; never offered as a destination. */
  excludeHospitalIds?: string[];
  /** Forecast occupancy (0..1) in 6 h per hospital+ward, from the surge forecaster (Tier 3). */
  forecast6h?: Record<string, number>;
  /** Real road travel times keyed by hospitalId (from Amazon Location Service). */
  etaOverrides?: Record<string, EtaOverride>;
  priority?: Priority;
  limit?: number;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const round2 = (x: number) => Math.round(x * 100) / 100;

export function rankHospitals(
  hospitals: Hospital[],
  needs: Needs,
  origin: Origin,
  opts: MatchOptions = {},
): MatchResult {
  const now = opts.now ?? new Date();
  const exclude = new Set(opts.excludeHospitalIds ?? []);
  const weights = weightsFor(opts.priority);
  const candidates: Candidate[] = [];
  const rejected: MatchResult['rejected'] = [];

  for (const h of hospitals) {
    if (exclude.has(h.id)) continue;
    const reject = (reason: string) => rejected.push({ hospitalId: h.id, name: h.name, reason });

    // ---- hard filters
    const cap = h.capacity[needs.ward];
    if (!cap || cap.total === 0) {
      reject(`no ${needs.ward} ward`);
      continue;
    }
    if (cap.available <= 0) {
      reject(`${needs.ward} full`);
      continue;
    }
    const dept = needs.department ? h.departments[needs.department] : undefined;
    const deptOnDuty = !!dept?.onDutyUntil && new Date(dept.onDutyUntil) > now;
    if (needs.department && !deptOnDuty) {
      reject(`${dept?.name ?? needs.department} not on duty`);
      continue;
    }
    const missing = needs.equipment.find((code) => (h.equipment[code]?.working ?? 0) <= 0);
    if (missing) {
      const eq = h.equipment[missing];
      reject(eq && eq.total > 0 ? `${eq.name.toLowerCase()} under maintenance` : `no ${missing.toLowerCase()}`);
      continue;
    }
    if (h.o2Hours < MIN_O2_HOURS) {
      reject(`oxygen below ${MIN_O2_HOURS} h`);
      continue;
    }

    // ---- score
    const over = opts.etaOverrides?.[h.id];
    const { distanceKm, etaMin } = over ?? estimateEta(origin, h);
    const etaSource = over?.source ?? 'estimate';
    const occupancyNow = (cap.occupied + cap.held) / cap.total;
    const load6h = opts.forecast6h?.[`${h.id}#${needs.ward}`] ?? occupancyNow;
    const parts: ScoreParts = {
      eta: clamp01(1 - etaMin / 60),
      spare: clamp01(cap.available / Math.max(4, cap.total * 0.5)),
      // Passing the hard filter means the specialist is on duty; with no specialist needed it is neutral.
      specialist: needs.department ? 1 : 0.5,
      load6h: clamp01(1 - load6h),
      acceptFast: clamp01(1 - h.avgAcceptSec / 180),
      o2: clamp01(h.o2Hours / 24),
    };
    const score = (Object.keys(weights) as (keyof ScoreParts)[]).reduce((s, k) => s + weights[k] * parts[k], 0);

    const why = [
      `${etaMin} min${etaSource === 'road' ? ' by road' : ''}`,
      `${cap.available} ${needs.ward} free`,
      dept && deptOnDuty ? `${dept.name.toLowerCase()} on duty` : null,
      load6h >= 0.85 ? `fills up soon (${Math.round(load6h * 100)}% in 6 h)` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    candidates.push({
      hospitalId: h.id,
      name: h.name,
      etaMin,
      distanceKm: round2(distanceKm),
      etaSource,
      available: cap.available,
      score: round2(score),
      parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round2(v)])) as unknown as ScoreParts,
      why,
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.etaMin - b.etaMin);
  return { candidates: candidates.slice(0, opts.limit ?? 3), rejected, weights };
}
