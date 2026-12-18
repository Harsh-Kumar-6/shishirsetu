import { describe, expect, it } from 'vitest';
import { forecastWard, indianAqi, riskLevel, riskMultiplier, slope } from '../src/lib/surge';
import type { Capacity } from '../src/shared/types';

const cap = (total: number, occupied: number, held = 0): Capacity =>
  ({ ward: 'ICU', total, occupied, held, available: total - occupied - held, ver: 1, updatedAt: '' });

describe('indianAqi (CPCB scale from PM2.5)', () => {
  it.each([
    [20, 33, 'Good'],
    [55, 92, 'Satisfactory'],
    [84, 180, 'Moderate'], // today's North Delhi reading
    [110, 266, 'Poor'], // 99/29 × (110 − 91) + 201 = 265.9,
    [200, 362, 'Very poor'], // 99/129 × 79 + 301 = 361.6,
    [300, 420, 'Severe'], // 99/249 × 49 + 401 = 420.5,
  ])('PM2.5 %d µg/m³ → AQI %d (%s)', (pm, aqi, cat) => expect(indianAqi(pm)).toEqual({ aqi, category: cat }));
});

describe('riskMultiplier', () => {
  it('is 1.0 on a clean, mild day', () => expect(riskMultiplier(80, 18)).toBe(1));
  it('rises with smog and cold: AQI 450 and 6 °C → 1.77 (high)', () => {
    const m = riskMultiplier(450, 6);
    expect(m).toBe(1.77);
    expect(riskLevel(m)).toBe('high');
  });
  it('is capped at 2.5', () => expect(riskMultiplier(500, -20)).toBe(2.5));
});

describe('forecastWard', () => {
  it('with a normal day and no trend, stays where it is', () => {
    const f = forecastWard(cap(10, 7), 'ICU', 1);
    expect([f.now, f.h6, f.h24]).toEqual([0.7, 0.7, 0.7]);
  });
  it('fills faster on a high-risk day, and keeps rising through 24 h', () => {
    const f = forecastWard(cap(30, 24), 'ICU', 1.8);
    expect(f.h6).toBeGreaterThan(f.now);
    expect(f.h24).toBeGreaterThan(f.h12);
  });
  it('uses the ward’s own recent trend (half weight)', () => {
    const history = [3, 2, 1, 0].map((h) => ({ hoursAgo: h, used: 6 + (3 - h) })); // +1 bed per hour
    expect(slope(history)).toBeCloseTo(1);
    const f = forecastWard(cap(10, 9), 'ICU', 1, history);
    expect(f.h6).toBe(1.2); // 9 + 0.5 × 6 = 12 of 10 beds
  });
  it('counts held beds as used', () => expect(forecastWard(cap(4, 2, 1), 'PICU', 1).now).toBe(0.75));
});
