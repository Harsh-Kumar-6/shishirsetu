// Deterministic safety layer around AI triage. Pure functions, unit-tested.
// 1. extractVitals: read numbers straight from the note (the model sometimes misses "sats 84").
// 2. applyRules: fix ward-for-age and raise priority from vitals. Rules can only RAISE priority,
//    never lower what the model suggested, so a model mistake can't under-triage a patient.
import type { Priority, Ward } from '../shared/types';

export interface TriageSuggestion {
  patientLabel: string;
  ageYears: number | null;
  sex: 'M' | 'F' | 'O' | null;
  spo2: number | null;
  respRate: number | null;
  ward: Ward;
  equipment: string[];
  department: string | null;
  priority: Priority;
  reasons: string[];
  missing: string[];
}

export interface Vitals {
  ageYears: number | null;
  spo2: number | null;
  respRate: number | null;
}

const num = (s?: string) => (s === undefined ? null : Number(s));

export function extractVitals(note: string): Vitals {
  const t = note.toLowerCase().replace(/\s+/g, ' ');
  // SpO2: "spo2 84", "sats 84%", "saturation of 84", "o2 sat 84", "84% on room air"
  const spo2 =
    num(t.match(/(?:sp\s?o\s?2|sats?|saturations?|o2 sat(?:uration)?s?)\s*(?:of|is|was|=|:|-)?\s*(\d{2,3})\s*%?/)?.[1]) ??
    num(t.match(/desat\w*\s*(?:to|of)?\s*(\d{2,3})\s*%?/)?.[1]) ??
    num(t.match(/\b(\d{2,3})\s*%\s*(?:on|in)\s*(?:room air|ra\b|\d+\s*l)/)?.[1]);
  // Respiratory rate: "rr 48", "resp rate 48", "respiratory rate of 48", "48 breaths/min"
  const respRate =
    num(t.match(/(?:\brr|resp(?:iratory)?\.?\s*rate)\s*(?:of|is|was|=|:|-)?\s*(\d{1,3})/)?.[1]) ??
    num(t.match(/\b(\d{1,3})\s*(?:breaths|bpm\b|\/min breathing)/)?.[1]);
  // Age: "4 yr old", "4 years", "4y", "67-year-old", "8 month old" (-> fraction of a year)
  const months = t.match(/\b(\d{1,2})\s*(?:-|\s)?(?:months?|mo)\b(?:\s*old)?/);
  const years = t.match(/\b(\d{1,3})\s*(?:-|\s)?(?:years?|yrs?|y\/?o|y)\b(?:\s*-?\s*old)?/);
  const ageYears = years ? Number(years[1]) : months ? Math.round((Number(months[1]) / 12) * 10) / 10 : null;
  return {
    ageYears: ageYears !== null && ageYears <= 120 ? ageYears : null,
    spo2: spo2 !== null && spo2 >= 30 && spo2 <= 100 ? spo2 : null,
    respRate: respRate !== null && respRate > 0 && respRate <= 120 ? respRate : null,
  };
}

const RANK: Record<Priority, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };
const higher = (a: Priority, b: Priority): Priority => (RANK[a] <= RANK[b] ? a : b);

export function applyRules(ai: TriageSuggestion, note: string): { final: TriageSuggestion; adjustments: string[] } {
  const v = extractVitals(note);
  const s: TriageSuggestion = { ...ai, equipment: [...new Set(ai.equipment)], reasons: [...ai.reasons], missing: [...ai.missing] };
  const adj: string[] = [];

  // Numbers written in the note win over the model's reading of them.
  for (const [k, label] of [['ageYears', 'age'], ['spo2', 'SpO₂'], ['respRate', 'resp. rate']] as const) {
    const fromNote = v[k];
    if (fromNote !== null && s[k] !== fromNote) {
      adj.push(s[k] === null ? `${label} ${fromNote} read from the note` : `${label} corrected to ${fromNote} (as written in the note)`);
      s[k] = fromNote;
    }
  }

  const child = s.ageYears !== null && s.ageYears < 16;
  const critical = s.ward === 'ICU' || s.ward === 'PICU';

  // Ventilated patients need an intensive care bed.
  if (s.equipment.includes('VENT') && !critical) {
    adj.push(`ventilator needed → ${child ? 'PICU' : 'ICU'} bed`);
    s.ward = child ? 'PICU' : 'ICU';
  }
  // Ward must match age.
  if (child && s.ward === 'ICU') {
    adj.push(`age ${s.ageYears} → paediatric ICU, not adult ICU`);
    s.ward = 'PICU';
  } else if (s.ageYears !== null && !child && s.ward === 'PICU') {
    adj.push(`age ${s.ageYears} → adult ICU, not PICU`);
    s.ward = 'ICU';
  }

  // Priority floors from vitals (WHO / IMCI-style danger signs, simplified for the demo).
  const rrDanger = s.respRate !== null && (child ? s.respRate >= 50 : s.respRate >= 30);
  const rrHigh = s.respRate !== null && (child ? s.respRate >= 40 : s.respRate >= 24);
  let floor: Priority = 'P4';
  const why: string[] = [];
  if (s.spo2 !== null && s.spo2 < 90) (floor = higher(floor, 'P1')), why.push(`SpO₂ ${s.spo2}% < 90`);
  if (rrDanger) (floor = higher(floor, 'P1')), why.push(`RR ${s.respRate} (danger sign${child ? ' for a child' : ''})`);
  if (s.equipment.includes('VENT')) (floor = higher(floor, 'P1')), why.push('needs ventilation');
  if (s.spo2 !== null && s.spo2 < 94) (floor = higher(floor, 'P2')), why.length || why.push(`SpO₂ ${s.spo2}% < 94`);
  if (rrHigh) (floor = higher(floor, 'P2')), why.length || why.push(`RR ${s.respRate} raised`);
  // Breathless with no SpO2 measured: treat as urgent until someone puts a probe on.
  if (s.spo2 === null && /breathless|dyspn|short(ness)? of breath|sob\b|desat|grunting|indrawing/.test(note.toLowerCase())) {
    floor = higher(floor, 'P2');
    if (!why.length) why.push('breathless and SpO₂ not measured');
  }
  // Danger-sign vitals need an intensive care bed, whatever the model (or the note) says.
  const dangerVitals = (s.spo2 !== null && s.spo2 < 90) || rrDanger;
  if (dangerVitals && (s.ward === 'GEN' || s.ward === 'HDU')) {
    const icu: Ward = child ? 'PICU' : 'ICU';
    adj.push(`danger-sign vitals → ${icu}, not ${s.ward}`);
    s.ward = icu;
  }
  const raised = higher(s.priority, floor);
  if (raised !== s.priority) {
    adj.push(`priority raised ${s.priority} → ${raised}: ${why.join(', ')}`);
    s.priority = raised;
  }

  if (s.spo2 === null && !s.missing.some((m) => /spo|sat/i.test(m))) s.missing.push('SpO₂');
  if (s.ageYears === null && !s.missing.some((m) => /age/i.test(m))) s.missing.push('age');
  return { final: s, adjustments: adj };
}
