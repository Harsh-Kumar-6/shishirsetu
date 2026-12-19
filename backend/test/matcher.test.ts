import { describe, expect, it } from 'vitest';
import { rankHospitals } from '../src/lib/matcher';
import type { Hospital, Ward } from '../src/shared/types';

const now = new Date('2026-12-19T10:00:00Z');
const later = '2026-12-19T20:00:00Z';

function hosp(id: string, lat: number, over: Partial<Hospital> = {}, picu = { total: 4, occupied: 2, held: 0 }): Hospital {
  const cap = (ward: Ward, c: typeof picu) => ({ ward, ...c, available: c.total - c.occupied - c.held, ver: 1, updatedAt: '' });
  return {
    id,
    name: `Hospital ${id}`,
    short: id,
    lat,
    lng: 77.15,
    tier: 'DH',
    o2Hours: 12,
    avgAcceptSec: 60,
    capacity: { PICU: cap('PICU', picu) },
    departments: { PULMO: { code: 'PULMO', name: 'Pulmonology', onDutyUntil: later } },
    equipment: { VENT: { code: 'VENT', name: 'Ventilator', working: 2, total: 3 } },
    ...over,
  };
}

const needs = { ward: 'PICU' as const, equipment: ['VENT'], department: 'PULMO' };
const origin = { lat: 28.7, lng: 77.15 };

describe('rankHospitals', () => {
  it('applies every hard filter with a readable reason', () => {
    const list = [
      hosp('FULL', 28.71, {}, { total: 4, occupied: 3, held: 1 }),
      hosp('NOVENT', 28.71, { equipment: { VENT: { code: 'VENT', name: 'Ventilator', working: 0, total: 2 } } }),
      hosp('NODOC', 28.71, { departments: { PULMO: { code: 'PULMO', name: 'Pulmonology', onDutyUntil: '2026-12-19T09:00:00Z' } } }),
      hosp('LOWO2', 28.71, { o2Hours: 2 }),
      hosp('OK', 28.75),
    ];
    const r = rankHospitals(list, needs, origin, { now });
    expect(r.candidates.map((c) => c.hospitalId)).toEqual(['OK']);
    expect(Object.fromEntries(r.rejected.map((x) => [x.hospitalId, x.reason]))).toEqual({
      FULL: 'PICU full',
      NOVENT: 'ventilator under maintenance',
      NODOC: 'Pulmonology not on duty',
      LOWO2: 'oxygen below 4 h',
    });
  });

  it('prefers the closer hospital when everything else is equal', () => {
    const r = rankHospitals([hosp('FAR', 28.85), hosp('NEAR', 28.72)], needs, origin, { now });
    expect(r.candidates[0].hospitalId).toBe('NEAR');
    expect(r.candidates[0].etaMin).toBeLessThan(r.candidates[1].etaMin);
  });

  it('marks a hospital about to fill up and ranks it lower', () => {
    const r = rankHospitals([hosp('C', 28.72), hosp('D', 28.72)], needs, origin, {
      now,
      forecast6h: { 'C#PICU': 0.3, 'D#PICU': 0.95 },
    });
    expect(r.candidates.map((c) => c.hospitalId)).toEqual(['C', 'D']);
    expect(r.candidates[1].why).toContain('fills up soon');
  });

  it('never offers the hospital the patient is leaving', () => {
    const r = rankHospitals([hosp('A', 28.7), hosp('C', 28.72)], needs, origin, { now, excludeHospitalIds: ['A'] });
    expect(r.candidates.map((c) => c.hospitalId)).toEqual(['C']);
  });

  it('returns at most 3 candidates with scores between 0 and 1', () => {
    const list = ['A', 'B', 'C', 'D', 'E'].map((id, i) => hosp(id, 28.71 + i * 0.01));
    const r = rankHospitals(list, needs, origin, { now });
    expect(r.candidates).toHaveLength(3);
    for (const c of r.candidates) expect(c.score).toBeGreaterThan(0), expect(c.score).toBeLessThanOrEqual(1);
  });

  it('for P1, a much closer hospital beats a far one with more spare beds', () => {
    const near = hosp('NEAR', 28.72, {}, { total: 4, occupied: 3, held: 0 }); // 1 free, ~3 km
    const far = hosp('FAR', 28.9, { o2Hours: 30 }, { total: 8, occupied: 2, held: 0 }); // 6 free, ~30 km
    const p2 = rankHospitals([near, far], needs, origin, { now, priority: 'P2' });
    const p1 = rankHospitals([near, far], needs, origin, { now, priority: 'P1' });
    expect(p1.candidates[0].hospitalId).toBe('NEAR');
    expect(p1.weights.eta).toBe(0.5);
    expect(p2.weights.eta).toBe(0.35);
  });

  it('re-ranks using road ETA overrides and propagates etaSource', () => {
    const jammedNear = hosp('JAM', 28.71);
    const clearFar = hosp('CLEAR', 28.76);
    const est = rankHospitals([jammedNear, clearFar], needs, origin, { now });
    expect(est.candidates[0].hospitalId).toBe('JAM');
    expect(est.candidates[0].etaSource).toBe('estimate');

    const road = rankHospitals([jammedNear, clearFar], needs, origin, {
      now,
      etaOverrides: {
        JAM: { etaMin: 42, distanceKm: 2.1, source: 'road' },
        CLEAR: { etaMin: 12, distanceKm: 9.0, source: 'road' },
      },
    });
    expect(road.candidates[0].hospitalId).toBe('CLEAR');
    expect(road.candidates[0].etaSource).toBe('road');
    expect(road.candidates[0].why).toContain('12 min by road');
  });
});

import { rankUnits } from '../src/lib/ambulances';
import type { Ambulance } from '../src/shared/types';

describe('rankUnits (ambulance choice)', () => {
  const unit = (id: string, lat: number, unitType: 'ALS' | 'BLS'): Ambulance =>
    ({ id, lat, lng: 77.15, unitType, status: 'free', crew: '', baseHospitalId: 'A', updatedAt: '' });
  const pickup = { lat: 28.7, lng: 77.15 };

  it('sends the nearest unit for non-critical patients', () => {
    const r = rankUnits([unit('FAR', 28.75, 'ALS'), unit('NEAR', 28.705, 'BLS')], pickup, 'P2');
    expect(r[0].id).toBe('NEAR');
  });

  it('prefers an ALS unit for P1 when it is only slightly further', () => {
    const r = rankUnits([unit('BLS1', 28.702, 'BLS'), unit('ALS1', 28.72, 'ALS')], pickup, 'P1');
    expect(r[0].id).toBe('ALS1'); // ~2.2 km vs ~0.2 km: within the 3 km allowance
  });

  it('does not send a far ALS unit for P1 when a BLS is much closer', () => {
    const r = rankUnits([unit('BLS1', 28.702, 'BLS'), unit('ALS1', 28.8, 'ALS')], pickup, 'P1');
    expect(r[0].id).toBe('BLS1'); // ~11 km away: too far
  });
});
