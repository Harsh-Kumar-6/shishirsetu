// Winter surge model (section 12). Pure functions, unit-tested.
// Honest scope: a transparent rule-based model with illustrative coefficients, not a trained one.
// It combines live air quality and night temperature (from Open-Meteo) with each ward's own recent
// occupancy trend, and says which hospitals will fill up next so referrals avoid them early.
import type { Capacity, Ward } from '../shared/types';

/** CPCB National AQI from 24-h PM2.5 (µg/m³). India's scale, not the US one. */
const PM25_BANDS: [lo: number, hi: number, aqiLo: number, aqiHi: number, label: string][] = [
  [0, 30, 0, 50, 'Good'],
  [31, 60, 51, 100, 'Satisfactory'],
  [61, 90, 101, 200, 'Moderate'],
  [91, 120, 201, 300, 'Poor'],
  [121, 250, 301, 400, 'Very poor'],
  [251, 500, 401, 500, 'Severe'],
];

export function indianAqi(pm25: number): { aqi: number; category: string } {
  const pm = Math.max(0, Math.round(pm25));
  for (const [lo, hi, aLo, aHi, label] of PM25_BANDS) {
    if (pm <= hi) {
      const from = Math.max(lo, 0);
      return { aqi: Math.round(aLo + ((pm - from) * (aHi - aLo)) / Math.max(1, hi - from)), category: label };
    }
  }
  return { aqi: 500, category: 'Severe' };
}

/**
 * How much busier respiratory admissions get versus a normal day (1.0).
 * Each AQI point above 100 adds 0.15%; each °C below 12 °C at night adds 4%. Capped at 2.5×.
 */
export function riskMultiplier(aqi: number, nightMinC: number): number {
  const air = 0.0015 * Math.max(0, aqi - 100);
  const cold = 0.04 * Math.max(0, 12 - nightMinC);
  return Math.min(2.5, Math.round((1 + air + cold) * 100) / 100);
}

/** Share of a ward's beds that turn over per hour (ICU stays ≈ 3 days, wards ≈ 4 days). */
const TURNOVER_PER_HOUR: Record<Ward, number> = { ICU: 1 / 72, PICU: 1 / 72, HDU: 1 / 72, GEN: 1 / 96, ISO: 1 / 120 };

export interface WardForecast {
  now: number; // occupancy share incl. held beds (0..1+)
  h6: number;
  h12: number;
  h24: number;
  /** Beds per hour from the recent trend (positive = filling). */
  trendPerHour: number;
}

/** Least-squares slope of (hours ago, beds used) points, in beds per hour. */
export function slope(points: { hoursAgo: number; used: number }[]): number {
  if (points.length < 3) return 0;
  const xs = points.map((p) => -p.hoursAgo);
  const ys = points.map((p) => p.used);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const num = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0);
  const den = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return den ? num / den : 0;
}

/**
 * Projected occupancy: today's beds in use, plus the extra respiratory arrivals the weather drives
 * (turnover × beds × (multiplier − 1)), plus half of the ward's own recent trend (damped, because
 * hourly trends are noisy). Can go above 100%: that is the point of the warning.
 */
export function forecastWard(cap: Capacity, ward: Ward, multiplier: number, history: { hoursAgo: number; used: number }[] = []): WardForecast {
  const used = cap.occupied + cap.held;
  const extraPerHour = cap.total * TURNOVER_PER_HOUR[ward] * Math.max(0, multiplier - 1);
  const trendPerHour = Math.round(slope(history) * 100) / 100;
  const at = (h: number) => Math.round(((used + extraPerHour * h + 0.5 * trendPerHour * h) / Math.max(1, cap.total)) * 100) / 100;
  return { now: Math.round((used / Math.max(1, cap.total)) * 100) / 100, h6: at(6), h12: at(12), h24: at(24), trendPerHour };
}

export const FILL_WARNING = 0.95;

/** Plain-language risk band for the board. */
export function riskLevel(multiplier: number): 'normal' | 'raised' | 'high' | 'severe' {
  return multiplier >= 1.8 ? 'severe' : multiplier >= 1.4 ? 'high' : multiplier >= 1.15 ? 'raised' : 'normal';
}
