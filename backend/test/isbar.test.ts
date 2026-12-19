import { describe, expect, it } from 'vitest';
import { appendEnRoute, mergeIsbar } from '../src/lib/isbar';

describe('ISBAR clinical handover helpers', () => {
  it('preserves en-route crew logs when the referring doctor saves ISBAR', () => {
    const existing = {
      situation: 'Old',
      background: '',
      assessment: '',
      recommendation: '',
      medsGiven: [],
      enRoute: [{ id: 'e1', at: '2026-12-19T10:05:00Z', kind: 'o2' as const, text: 'Started 8 L O₂ mask', spo2: 91, by: 'crew.01' }],
      updatedAt: '2026-12-19T10:05:00Z',
      updatedBy: 'crew.01',
    };
    const next = mergeIsbar(
      existing,
      {
        situation: 'Child 4 y, acute wheeze',
        background: 'History of asthma',
        assessment: 'SpO2 84% RA, RR 48',
        recommendation: 'PICU bed + vent standby',
        medsGiven: [{ id: 'm1', drug: 'Salbutamol neb', dose: '2.5 mg', at: '2026-12-19T10:00:00Z' }],
      },
      'doctor.a',
      '2026-12-19T10:06:00Z',
    );
    expect(next.enRoute).toHaveLength(1);
    expect(next.enRoute[0].id).toBe('e1');
    expect(next.medsGiven[0].by).toBe('doctor.a');
    expect(next.situation).toBe('Child 4 y, acute wheeze');
  });

  it('appends en-route entries idempotently by id', () => {
    const entry = { id: 'e1', at: '2026-12-19T10:10:00Z', kind: 'vital' as const, text: 'Repeat vitals', spo2: 92, rr: 38, by: 'crew.01' };
    const first = appendEnRoute(null, entry, '2026-12-19T10:10:00Z');
    expect(first.added).toBe(true);
    expect(first.isbar.enRoute).toHaveLength(1);
    const replay = appendEnRoute(first.isbar, entry, '2026-12-19T10:11:00Z');
    expect(replay.added).toBe(false);
    expect(replay.isbar.enRoute).toHaveLength(1);
  });
});
