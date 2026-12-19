// Local demo backend (used ONLY when VITE_DEMO is "true" or "1" in frontend/.env.local).
// Persists state in localStorage and broadcasts live changes to all open browser tabs via BroadcastChannel.
// Never imported or executed in production AWS builds.
import {
  CANCEL_REASON_LABELS,
  WARDS,
  type Ambulance,
  type AmbulanceNotice,
  type Candidate,
  type CancelReasonCode,
  type Capacity,
  type EnRouteEntry,
  type Hold,
  type Hospital,
  type Isbar,
  type MatchResult,
  type MedGiven,
  type Needs,
  type Patient,
  type Priority,
  type Referral,
  type ReferralEvent,
  type ReferralState,
  type ScoreParts,
  type Ward,
} from '@shared/types';
import { getSession } from './auth';

export class DemoApiError extends Error {
  status: number;
  code: string;
  data: Record<string, unknown>;
  constructor(status: number, code: string, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export type DemoLiveMsg =
  | { t: 'hospital'; id: string }
  | { t: 'ambulance'; id: string; refId?: string }
  | { t: 'alert'; id: string; severity?: string }
  | { t: 'forecast'; id: string }
  | { t: 'referral'; id: string; state?: string; from?: string; to?: string; prevTo?: string };

interface DemoAlert {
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

interface DemoDb {
  hospitals: Hospital[];
  ambulances: Ambulance[];
  referrals: Record<string, Referral>;
  events: Record<string, ReferralEvent[]>;
  holds: Record<string, Hold>;
  isbars: Record<string, Isbar>;
  alerts: DemoAlert[];
}

const DB_KEY = 'shishirsetu.demo.db.v1';
const CHANNEL_NAME = 'shishirsetu-demo';
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;

const DEPT_NAMES: Record<string, string> = { PULMO: 'Pulmonology', PEDS: 'Paediatrics', ANES: 'Anaesthesia' };
const EQUIP_NAMES: Record<string, string> = { VENT: 'Ventilator', BIPAP: 'BiPAP', HFNC: 'High-flow O₂' };
const ACTIVE_STATES: ReferralState[] = [
  'CREATED', 'TRIAGED', 'MATCHING', 'SOFT_HOLD', 'ESCALATED', 'CONFIRMED',
  'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'REROUTING',
];
const HOLDING_STATES: ReferralState[] = ['SOFT_HOLD', 'CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'REROUTING'];
const ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';

// Traffic multipliers so demo mode visibly shows road-time ranking diverging from straight line.
const DEMO_TRAFFIC_FACTOR: Record<string, number> = {
  A: 1.0,
  B: 1.3,
  C: 0.92,
  D: 1.65,
  E: 1.1,
  F: 1.2,
  G: 1.05,
  H: 1.25,
};

function newRefId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const c = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `R-${c.slice(0, 4)}-${c.slice(4)}`;
}

function seedDb(): DemoDb {
  const at = new Date().toISOString();
  const onDutyUntil = new Date(Date.now() + 14 * 3600_000).toISOString();
  const mk = (
    id: string,
    name: string,
    short: string,
    tier: Hospital['tier'],
    lat: number,
    lng: number,
    o2Hours: number,
    avgAcceptSec: number,
    wards: Partial<Record<Ward, [number, number]>>,
    depts: Record<string, boolean>,
    equip: Record<string, [number, number]>,
  ): Hospital => ({
    id,
    name,
    short,
    tier,
    lat,
    lng,
    o2Hours,
    avgAcceptSec,
    capacity: Object.fromEntries(
      Object.entries(wards).map(([w, [total, occupied]]) => [
        w,
        { ward: w as Ward, total, occupied, held: 0, available: total - occupied, ver: 1, updatedAt: at },
      ]),
    ) as Hospital['capacity'],
    departments: Object.fromEntries(
      Object.entries(depts).map(([code, on]) => [code, { code, name: DEPT_NAMES[code] ?? code, onDutyUntil: on ? onDutyUntil : null }]),
    ),
    equipment: Object.fromEntries(
      Object.entries(equip).map(([code, [working, total]]) => [code, { code, name: EQUIP_NAMES[code] ?? code, working, total }]),
    ),
  });

  const hospitals: Hospital[] = [
    mk('A', 'Civil Hospital A', 'CH-A', 'CH', 28.7041, 77.1025, 7, 95,
      { ICU: [8, 8], PICU: [2, 2], HDU: [10, 9], GEN: [60, 55], ISO: [6, 5] },
      { PULMO: false, PEDS: true, ANES: true }, { VENT: [4, 4], BIPAP: [3, 4], HFNC: [2, 2] }),
    mk('B', 'District Hospital B', 'DH-B', 'DH', 28.736, 77.117, 14, 70,
      { ICU: [12, 10], PICU: [4, 1], HDU: [12, 10], GEN: [90, 80], ISO: [8, 6] },
      { PULMO: true, PEDS: true, ANES: true }, { VENT: [0, 3], BIPAP: [4, 4], HFNC: [3, 3] }),
    mk('C', 'District Hospital C', 'DH-C', 'DH', 28.692, 77.152, 9, 45,
      { ICU: [14, 11], PICU: [4, 2], HDU: [12, 9], GEN: [100, 84], ISO: [10, 7] },
      { PULMO: true, PEDS: true, ANES: true }, { VENT: [3, 5], BIPAP: [5, 6], HFNC: [4, 4] }),
    mk('D', 'Civil Hospital D', 'CH-D', 'CH', 28.728, 77.164, 6, 140,
      { ICU: [8, 7], PICU: [2, 1], HDU: [8, 7], GEN: [50, 46], ISO: [4, 4] },
      { PULMO: true, PEDS: true, ANES: true }, { VENT: [2, 2], BIPAP: [2, 3], HFNC: [1, 2] }),
    mk('E', 'Medical College E', 'MC-E', 'MC', 28.665, 77.215, 30, 110,
      { ICU: [30, 24], PICU: [8, 4], HDU: [24, 18], GEN: [300, 250], ISO: [20, 12] },
      { PULMO: true, PEDS: true, ANES: true }, { VENT: [12, 14], BIPAP: [10, 10], HFNC: [8, 8] }),
    mk('F', 'Community Health Centre F', 'CHC-F', 'CHC', 28.76, 77.07, 5, 160,
      { GEN: [30, 26], ISO: [2, 1] },
      { PEDS: true }, { HFNC: [1, 1] }),
    mk('G', "Children's Hospital G", 'CHL-G', 'SPL', 28.68, 77.19, 18, 60,
      { PICU: [6, 6], HDU: [8, 7], GEN: [40, 36] },
      { PULMO: true, PEDS: true, ANES: true }, { VENT: [5, 6], BIPAP: [4, 4], HFNC: [6, 6] }),
    mk('H', 'Chest & TB Hospital H', 'TB-H', 'SPL', 28.715, 77.2, 20, 80,
      { ICU: [10, 8], HDU: [10, 8], GEN: [80, 70], ISO: [16, 12] },
      { PULMO: true, ANES: true }, { VENT: [6, 6], BIPAP: [6, 6], HFNC: [4, 5] }),
  ];

  const ambulances: Ambulance[] = Array.from({ length: 10 }, (_, i) => {
    const base = hospitals[i % hospitals.length];
    const id = String(i + 1).padStart(2, '0');
    return {
      id,
      unitType: i % 3 === 0 ? 'ALS' : 'BLS',
      status: 'free',
      lat: +(base.lat + ((i % 5) - 2) * 0.004).toFixed(5),
      lng: +(base.lng + ((i % 3) - 1) * 0.004).toFixed(5),
      crew: `crew.${id}`,
      baseHospitalId: base.id,
      updatedAt: at,
    };
  });

  return { hospitals, ambulances, referrals: {}, events: {}, holds: {}, isbars: {}, alerts: [] };
}

function loadDb(): DemoDb {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (raw) return JSON.parse(raw) as DemoDb;
  } catch {
    /* reset below */
  }
  const db = seedDb();
  saveDb(db, []);
  return db;
}

const localListeners = new Set<(m: DemoLiveMsg) => void>();

export function onDemoLive(fn: (m: DemoLiveMsg) => void) {
  localListeners.add(fn);
  const onMsg = (e: MessageEvent<DemoLiveMsg>) => fn(e.data);
  channel?.addEventListener('message', onMsg);
  return () => {
    localListeners.delete(fn);
    channel?.removeEventListener('message', onMsg);
  };
}

function emit(msgs: DemoLiveMsg[]) {
  for (const m of msgs) {
    localListeners.forEach((l) => l(m));
    channel?.postMessage(m);
  }
}

function saveDb(db: DemoDb, signals: DemoLiveMsg[]) {
  localStorage.setItem(DB_KEY, JSON.stringify(db));
  if (signals.length) emit(signals);
}

export function resetDemoDb() {
  const db = seedDb();
  saveDb(db, [
    { t: 'hospital', id: '*' },
    { t: 'referral', id: '*' },
    { t: 'ambulance', id: '*' },
    { t: 'alert', id: '*' },
  ]);
}

function me() {
  const s = getSession();
  if (!s) throw new DemoApiError(401, 'UNAUTHORIZED', 'Not signed in');
  return s.user;
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function roadEtaSim(from: { lat: number; lng: number }, to: { lat: number; lng: number }, toId?: string) {
  const km = Math.round(haversineKm(from, to) * 1.35 * 10) / 10;
  const factor = toId ? (DEMO_TRAFFIC_FACTOR[toId] ?? 1.15) : 1.15;
  const minutes = Math.max(3, Math.round(((km / 32) * 60) * factor));
  return { km, minutes, source: 'road' as const };
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const round2 = (x: number) => Math.round(x * 100) / 100;

function rankDemo(
  hospitals: Hospital[],
  needs: Needs,
  origin: { lat: number; lng: number },
  excludeIds: string[],
  priority: Priority,
  limit = 3,
): MatchResult {
  const now = new Date();
  const exclude = new Set(excludeIds);
  const weights: ScoreParts =
    priority === 'P1'
      ? { eta: 0.5, spare: 0.1, specialist: 0.15, load6h: 0.1, acceptFast: 0.1, o2: 0.05 }
      : { eta: 0.35, spare: 0.2, specialist: 0.15, load6h: 0.15, acceptFast: 0.1, o2: 0.05 };
  const candidates: Candidate[] = [];
  const rejected: MatchResult['rejected'] = [];

  for (const h of hospitals) {
    if (exclude.has(h.id)) continue;
    const cap = h.capacity[needs.ward];
    if (!cap || cap.total === 0) {
      rejected.push({ hospitalId: h.id, name: h.name, reason: `no ${needs.ward} ward` });
      continue;
    }
    if (cap.available <= 0) {
      rejected.push({ hospitalId: h.id, name: h.name, reason: `${needs.ward} full` });
      continue;
    }
    const dept = needs.department ? h.departments[needs.department] : undefined;
    const deptOnDuty = !!dept?.onDutyUntil && new Date(dept.onDutyUntil) > now;
    if (needs.department && !deptOnDuty) {
      rejected.push({ hospitalId: h.id, name: h.name, reason: `${dept?.name ?? needs.department} not on duty` });
      continue;
    }
    const missing = needs.equipment.find((code) => (h.equipment[code]?.working ?? 0) <= 0);
    if (missing) {
      const eq = h.equipment[missing];
      rejected.push({
        hospitalId: h.id,
        name: h.name,
        reason: eq && eq.total > 0 ? `${eq.name.toLowerCase()} under maintenance` : `no ${missing.toLowerCase()}`,
      });
      continue;
    }
    if (h.o2Hours < 4) {
      rejected.push({ hospitalId: h.id, name: h.name, reason: 'oxygen below 4 h' });
      continue;
    }

    const eta = roadEtaSim(origin, h, h.id);
    const occ = (cap.occupied + cap.held) / cap.total;
    const parts: ScoreParts = {
      eta: clamp01(1 - eta.minutes / 60),
      spare: clamp01(cap.available / Math.max(4, cap.total * 0.5)),
      specialist: needs.department ? 1 : 0.5,
      load6h: clamp01(1 - occ),
      acceptFast: clamp01(1 - h.avgAcceptSec / 180),
      o2: clamp01(h.o2Hours / 24),
    };
    const score = (Object.keys(weights) as (keyof ScoreParts)[]).reduce((s, k) => s + weights[k] * parts[k], 0);
    candidates.push({
      hospitalId: h.id,
      name: h.name,
      etaMin: eta.minutes,
      distanceKm: round2(eta.km),
      etaSource: eta.source,
      available: cap.available,
      score: round2(score),
      parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round2(v)])) as unknown as ScoreParts,
      why: [
        `${eta.minutes} min by road`,
        `${cap.available} ${needs.ward} free`,
        dept && deptOnDuty ? `${dept.name.toLowerCase()} on duty` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.etaMin - b.etaMin);
  return { candidates: candidates.slice(0, limit), rejected, weights };
}

function pushEvent(db: DemoDb, refId: string, from: ReferralState | null, to: ReferralState, by: string, detail?: string) {
  const at = new Date().toISOString();
  db.events[refId] ??= [];
  db.events[refId].push({ at, from, to, by, detail });
}

function addAlert(db: DemoDb, a: Omit<DemoAlert, 'id' | 'at'>) {
  db.alerts.unshift({ ...a, id: `AL-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString() });
  db.alerts = db.alerts.slice(0, 40);
}

function matchAndHold(db: DemoDb, ref: Referral, signals: DemoLiveMsg[]) {
  const from = db.hospitals.find((h) => h.id === ref.fromHospitalId);
  if (!from) return;
  const unit = ref.resumeState === 'IN_TRANSIT' && ref.ambulanceId ? db.ambulances.find((a) => a.id === ref.ambulanceId) : undefined;
  const ranked = rankDemo(db.hospitals, ref.needs, unit ?? from, [ref.fromHospitalId, ...(ref.excluded ?? [])], ref.priority, 10);
  const pick = ranked.candidates.find((c) => c.hospitalId === ref.preferredHospitalId) ?? ranked.candidates[0];
  const at = new Date().toISOString();
  if (!pick) {
    const prev = ref.state;
    ref.state = 'ESCALATED';
    ref.updatedAt = at;
    pushEvent(db, ref.id, prev, 'ESCALATED', 'saga', 'no hospital can take this patient · control room alerted');
    addAlert(db, {
      severity: 'red',
      kind: 'ESCALATED',
      title: `No hospital for ${ref.priority} ${ref.id}`,
      detail: `${ref.patient.label} at ${from.name} needs ${ref.needs.ward}. No eligible hospital right now.`,
      refId: ref.id,
      hospitalId: ref.fromHospitalId,
    });
    signals.push({ t: 'alert', id: ref.id, severity: 'red' }, { t: 'referral', id: ref.id, state: 'ESCALATED', from: ref.fromHospitalId });
    return;
  }
  const hosp = db.hospitals.find((h) => h.id === pick.hospitalId)!;
  const cap = hosp.capacity[ref.needs.ward]!;
  cap.available -= 1;
  cap.held += 1;
  cap.ver += 1;
  cap.updatedAt = at;

  const prev = ref.state;
  ref.holdAttempt += 1;
  ref.state = 'SOFT_HOLD';
  ref.toHospitalId = hosp.id;
  ref.updatedAt = at;
  db.holds[ref.id] = {
    refId: ref.id,
    hospitalId: hosp.id,
    ward: ref.needs.ward,
    attempt: ref.holdAttempt,
    status: 'ACTIVE',
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    createdAt: at,
  };
  pushEvent(db, ref.id, prev, 'SOFT_HOLD', 'saga', `bed held · ${hosp.id} ${ref.needs.ward} · attempt ${ref.holdAttempt} · 3-min offer`);
  signals.push(
    { t: 'hospital', id: hosp.id },
    { t: 'referral', id: ref.id, state: 'SOFT_HOLD', from: ref.fromHospitalId, to: hosp.id },
  );
}

function dispatchBestUnit(db: DemoDb, ref: Referral, signals: DemoLiveMsg[]) {
  const from = db.hospitals.find((h) => h.id === ref.fromHospitalId)!;
  const to = db.hospitals.find((h) => h.id === ref.toHospitalId)!;
  const at = new Date().toISOString();

  if (ref.resumeState && ref.ambulanceId) {
    const unit = db.ambulances.find((a) => a.id === ref.ambulanceId);
    if (unit && unit.refId === ref.id) {
      const d = roadEtaSim(unit, to, to.id);
      const resume = ref.resumeState;
      ref.state = resume;
      ref.etaArrivalAt = new Date(Date.now() + d.minutes * 60_000).toISOString();
      ref.etaSource = d.source;
      delete ref.resumeState;
      ref.updatedAt = at;
      pushEvent(db, ref.id, 'CONFIRMED', resume, 'saga', `unit ${unit.id} rerouted to ${to.id}`);
      signals.push({ t: 'referral', id: ref.id, state: resume, from: ref.fromHospitalId, to: to.id });
      return;
    }
  }

  const free = db.ambulances.filter((a) => a.status === 'free');
  if (!free.length) {
    addAlert(db, {
      severity: ref.priority === 'P1' ? 'red' : 'amber',
      kind: 'NO_AMBULANCE',
      title: `No free ambulance for ${ref.priority} ${ref.id}`,
      detail: `${ref.patient.label} accepted by ${to.name}, but all ambulances are busy.`,
      refId: ref.id,
      hospitalId: ref.fromHospitalId,
    });
    signals.push({ t: 'alert', id: ref.id });
    return;
  }
  const withKm = free.map((u) => ({ u, km: haversineKm(u, from) })).sort((a, b) => a.km - b.km);
  const nearest = withKm[0].km;
  const chosen =
    ref.priority === 'P1'
      ? withKm.find((x) => x.u.unitType === 'ALS' && x.km <= nearest + 3)?.u ?? withKm[0].u
      : withKm[0].u;

  const p = roadEtaSim(chosen, from, from.id);
  const d = roadEtaSim(from, to, to.id);
  chosen.status = 'to_pickup';
  chosen.refId = ref.id;
  delete chosen.lastNotice; // clear any previous cancel notice when a new job arrives
  chosen.updatedAt = at;

  ref.state = 'DISPATCHED';
  ref.ambulanceId = chosen.id;
  ref.etaPickupAt = new Date(Date.now() + p.minutes * 60_000).toISOString();
  ref.etaArrivalAt = new Date(Date.now() + (p.minutes + 5 + d.minutes) * 60_000).toISOString();
  ref.etaSource = 'road';
  ref.updatedAt = at;
  if (db.holds[ref.id]) {
    db.holds[ref.id].expiresAt = new Date(Date.now() + (p.minutes + 20 + d.minutes) * 60_000).toISOString();
  }
  pushEvent(
    db,
    ref.id,
    'CONFIRMED',
    'DISPATCHED',
    'saga',
    `unit ${chosen.id} (${chosen.unitType}) · pickup in ${p.minutes} min · ${p.km + d.km} km by road`,
  );
  signals.push(
    { t: 'ambulance', id: chosen.id, refId: ref.id },
    { t: 'referral', id: ref.id, state: 'DISPATCHED', from: ref.fromHospitalId, to: to.id },
  );
}

function releaseHoldInternal(
  db: DemoDb,
  ref: Referral,
  by: string,
  reason: string,
  nextState: ReferralState,
  excludeHospital: boolean,
  signals: DemoLiveMsg[],
) {
  const prev = ref.state;
  const prevTo = ref.toHospitalId;
  const hold = db.holds[ref.id];
  const at = new Date().toISOString();
  if (hold && hold.status === 'ACTIVE') {
    const h = db.hospitals.find((x) => x.id === hold.hospitalId);
    const cap = h?.capacity[hold.ward];
    if (cap && cap.held > 0) {
      cap.held -= 1;
      cap.available += 1;
      cap.ver += 1;
      cap.updatedAt = at;
      signals.push({ t: 'hospital', id: hold.hospitalId });
    }
    hold.status = 'RELEASED';
    pushEvent(db, ref.id, prev, nextState, by, `hold released at ${hold.hospitalId} ${hold.ward} · ${reason}`);
  } else {
    pushEvent(db, ref.id, prev, nextState, by, reason);
  }
  if (excludeHospital && prevTo) {
    ref.excluded = [...new Set([...(ref.excluded ?? []), prevTo])];
  }
  delete ref.toHospitalId;
  ref.state = nextState;
  ref.updatedAt = at;
  signals.push({ t: 'referral', id: ref.id, state: nextState, from: ref.fromHospitalId, prevTo });
}

function freeUnit(db: DemoDb, ambId: string | undefined, refId: string, notice: AmbulanceNotice | undefined, signals: DemoLiveMsg[]) {
  if (!ambId) return;
  const unit = db.ambulances.find((a) => a.id === ambId);
  if (!unit || unit.refId !== refId) return;
  unit.status = 'free';
  delete unit.refId;
  if (notice) unit.lastNotice = notice;
  unit.updatedAt = new Date().toISOString();
  signals.push({ t: 'ambulance', id: unit.id, refId });
}

function detailOf(db: DemoDb, id: string) {
  const ref = db.referrals[id];
  if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
  return { referral: ref, events: db.events[id] ?? [], hold: db.holds[id] ?? null, isbar: db.isbars[id] ?? null };
}

function myCrewUnit(db: DemoDb) {
  const u = me();
  if (!u.roles.includes('Crew')) throw new DemoApiError(403, 'FORBIDDEN', 'Crew accounts only');
  const unit = db.ambulances.find((a) => a.crew === u.username);
  if (!unit) throw new DemoApiError(404, 'NO_UNIT', `No ambulance linked to ${u.username}`);
  return unit;
}

const PROGRESS: Partial<Record<ReferralState, number>> = {
  SOFT_HOLD: 0,
  CONFIRMED: 1,
  DISPATCHED: 2,
  PICKED_UP: 3,
  IN_TRANSIT: 3,
  ARRIVED: 4,
};

export const demoApi = {
  reset: resetDemoDb,

  async copilot(question: string) {
    const db = loadDb();
    const freeIcu = db.hospitals.reduce((s, h) => s + (h.capacity.ICU?.available ?? 0), 0);
    const freePicu = db.hospitals.reduce((s, h) => s + (h.capacity.PICU?.available ?? 0), 0);
    const freeAmb = db.ambulances.filter((a) => a.status === 'free').length;
    return {
      answer: `[Local demo] Copilot AI requires Amazon Bedrock. Current snapshot for "${question}": ${freeIcu} ICU free, ${freePicu} PICU free, ${freeAmb}/${db.ambulances.length} ambulances free.`,
      highlights: { hospitalIds: ['C'], ambulanceIds: db.ambulances.filter((a) => a.status === 'free').slice(0, 2).map((a) => a.id) },
      tools: [{ name: 'district_capacity', summary: 'demo snapshot' }],
      latencyMs: 40,
      model: 'local-demo-stub',
    };
  },

  async forecast(): Promise<{ forecast: { at: string; whatIf?: boolean; env: { source: 'open-meteo' | 'unavailable' | 'what-if'; pm25Now: number | null; pm25Next24Max: number | null; aqi: number | null; category: string | null; tempNowC: number | null; nightMinC: number | null }; multiplier: number; risk: 'normal' | 'raised' | 'high' | 'severe'; wards: Record<string, any>; fillingNext: { hospitalId: string; ward: Ward; h6: number }[] } | null }> {
    const db = loadDb();
    const wards: Record<string, any> = {};
    for (const h of db.hospitals) {
      for (const w of WARDS) {
        const c = h.capacity[w];
        if (!c) continue;
        const now = (c.occupied + c.held) / c.total;
        wards[`${h.id}#${w}`] = { hospitalId: h.id, ward: w, total: c.total, now, h6: Math.min(1, now + 0.08), h12: Math.min(1, now + 0.14), h24: Math.min(1, now + 0.18), trendPerHour: 0.01 };
      }
    }
    return {
      forecast: {
        at: new Date().toISOString(),
        env: { source: 'what-if', pm25Now: 185, pm25Next24Max: 240, aqi: 310, category: 'Very Poor', tempNowC: 11, nightMinC: 7 },
        multiplier: 1.25,
        risk: 'raised',
        wards,
        fillingNext: Object.values(wards).filter((v: any) => v.h6 >= 0.85 && v.ward !== 'GEN').slice(0, 4).map((v: any) => ({ hospitalId: v.hospitalId, ward: v.ward, h6: v.h6 })),
      },
    };
  },

  async runForecast(whatIf?: { aqi: number; nightMinC: number }) {
    const base = await demoApi.forecast();
    if (base.forecast && whatIf) {
      base.forecast.whatIf = true;
      base.forecast.env.aqi = whatIf.aqi;
      base.forecast.env.nightMinC = whatIf.nightMinC;
    }
    return { forecast: base.forecast! };
  },

  async alerts() {
    return { alerts: loadDb().alerts };
  },

  async ackAlert(id: string) {
    const u = me();
    const db = loadDb();
    const a = db.alerts.find((x) => x.id === id);
    if (a) {
      a.ackBy = u.username;
      a.ackAt = new Date().toISOString();
      saveDb(db, [{ t: 'alert', id }]);
    }
    return { ok: true };
  },

  async triage(note: string) {
    const low = note.toLowerCase();
    const spo2Match = note.match(/(?:spo2|sats?|saturation)\s*[:=]?\s*(\d{2,3})/i);
    const rrMatch = note.match(/\brr\s*[:=]?\s*(\d{1,3})/i);
    const ageMatch = note.match(/(\d{1,3})\s*(?:yr|y|yo|year)/i);
    const ageYears = ageMatch ? Number(ageMatch[1]) : null;
    const spo2 = spo2Match ? Number(spo2Match[1]) : null;
    const respRate = rrMatch ? Number(rrMatch[1]) : null;
    const child = ageYears !== null && ageYears < 16;
    const ward: Ward = child ? 'PICU' : low.includes('tb') || low.includes('iso') ? 'ISO' : low.includes('icu') || (spo2 !== null && spo2 < 90) ? 'ICU' : 'HDU';
    const equipment = [
      ...(low.includes('vent') || low.includes('intubat') ? ['VENT'] : []),
      ...(low.includes('bipap') ? ['BIPAP'] : []),
      ...(low.includes('hfnc') || low.includes('high-flow') ? ['HFNC'] : []),
    ];
    const priority: Priority = (spo2 !== null && spo2 < 90) || equipment.includes('VENT') ? 'P1' : 'P2';
    const suggestion = {
      patientLabel: ageYears !== null ? `${child ? 'Child' : 'Adult'}, ${ageYears} y, respiratory distress` : 'Patient, respiratory referral',
      ageYears,
      sex: /\b(boy|man|male)\b/i.test(note) ? ('M' as const) : /\b(girl|woman|female)\b/i.test(note) ? ('F' as const) : null,
      spo2,
      respRate,
      ward,
      equipment,
      department: child ? 'PEDS' : 'PULMO',
      priority,
      reasons: ['Local demo parser (Bedrock AI disabled locally)'],
      missing: [...(spo2 === null ? ['SpO2'] : []), ...(ageYears === null ? ['age'] : [])],
    };
    return { suggestion, model: suggestion, adjustments: [], modelId: 'local-demo-stub', latencyMs: 35 };
  },

  async hospitals() {
    return { hospitals: loadDb().hospitals, at: new Date().toISOString() };
  },

  async hospital(id: string) {
    const h = loadDb().hospitals.find((x) => x.id === id);
    if (!h) throw new DemoApiError(404, 'NOT_FOUND', `No hospital ${id}`);
    return { hospital: h };
  },

  async capacity(id: string, b: { ward: Ward; occupiedDelta?: number; totalDelta?: number; force?: boolean }) {
    const u = me();
    const db = loadDb();
    const h = db.hospitals.find((x) => x.id === id);
    if (!h) throw new DemoApiError(404, 'NOT_FOUND', `No hospital ${id}`);
    const cap = h.capacity[b.ward];
    if (!cap) throw new DemoApiError(404, 'NOT_FOUND', `No ${b.ward} ward at ${id}`);
    const occD = b.occupiedDelta ?? 0;
    const totD = b.totalDelta ?? 0;
    const nextOcc = cap.occupied + occD;
    const nextTot = cap.total + totD;
    const nextAvail = nextTot - nextOcc - cap.held;
    if (nextOcc < 0 || nextTot < 0) throw new DemoApiError(400, 'BAD_REQUEST', 'Counts cannot be negative');

    const signals: DemoLiveMsg[] = [];
    let bumped: Referral | undefined;
    if (nextAvail < 0) {
      if (b.force && occD === 1 && totD === 0 && cap.held > 0) {
        const holders = Object.values(db.referrals)
          .filter((r) => r.toHospitalId === id && r.needs.ward === b.ward && HOLDING_STATES.includes(r.state) && (PROGRESS[r.state] ?? 99) < 4)
          .sort((a, c) => (PROGRESS[a.state] ?? 0) - (PROGRESS[c.state] ?? 0));
        const victim = holders[0];
        if (!victim) throw new DemoApiError(409, 'NO_BUMP', 'Every held bed is for a patient already at the door.');
        const at = new Date().toISOString();
        const hold = db.holds[victim.id];
        if (hold) hold.status = 'RELEASED';
        cap.held -= 1;
        cap.occupied += 1;
        cap.ver += 1;
        cap.updatedAt = at;
        const resume = victim.ambulanceId ? (victim.state === 'DISPATCHED' ? 'DISPATCHED' : 'IN_TRANSIT') : undefined;
        if (resume) victim.resumeState = resume;
        victim.excluded = [...new Set([...(victim.excluded ?? []), id])];
        delete victim.toHospitalId;
        const prev = victim.state;
        victim.state = 'MATCHING';
        victim.updatedAt = at;
        pushEvent(db, victim.id, prev, 'MATCHING', u.username, `bed at ${id} ${b.ward} given to a walk-in · rerouting`);
        signals.push({ t: 'hospital', id }, { t: 'referral', id: victim.id, state: 'MATCHING', prevTo: id });
        matchAndHold(db, victim, signals);
        bumped = victim;
        saveDb(db, signals);
        return { capacity: cap as Capacity, bumped };
      }
      throw new DemoApiError(409, 'OVER_COMMIT', 'Not enough free beds', { held: cap.held });
    }
    cap.occupied = nextOcc;
    cap.total = nextTot;
    cap.available = nextAvail;
    cap.ver += 1;
    cap.updatedAt = new Date().toISOString();
    signals.push({ t: 'hospital', id });
    saveDb(db, signals);
    return { capacity: cap as Capacity };
  },

  async resources(id: string, b: { o2Hours?: number; department?: { code: string; onDutyUntil: string | null }; equipment?: { code: string; working: number } }) {
    const db = loadDb();
    const h = db.hospitals.find((x) => x.id === id);
    if (!h) throw new DemoApiError(404, 'NOT_FOUND', `No hospital ${id}`);
    if (b.o2Hours !== undefined) h.o2Hours = b.o2Hours;
    if (b.department && h.departments[b.department.code]) {
      h.departments[b.department.code].onDutyUntil = b.department.onDutyUntil;
    }
    if (b.equipment && h.equipment[b.equipment.code]) {
      h.equipment[b.equipment.code].working = b.equipment.working;
    }
    saveDb(db, [{ t: 'hospital', id }]);
    return { hospital: h };
  },

  async match(needs: Needs, priority: Priority, fromHospitalId?: string) {
    const u = me();
    const db = loadDb();
    const fromId = fromHospitalId ?? u.hospitalId;
    if (!fromId) throw new DemoApiError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    const from = db.hospitals.find((h) => h.id === fromId);
    if (!from) throw new DemoApiError(404, 'NOT_FOUND', `No hospital ${fromId}`);
    return rankDemo(db.hospitals, needs, from, [fromId], priority);
  },

  async createReferral(b: { priority: Priority; needs: Needs; patient: Patient; fromHospitalId?: string; preferredHospitalId?: string }) {
    const u = me();
    const db = loadDb();
    const fromId = u.roles.includes('ControlRoom') ? b.fromHospitalId : u.hospitalId;
    if (!fromId) throw new DemoApiError(400, 'BAD_REQUEST', 'fromHospitalId is required');
    if (b.preferredHospitalId === fromId) {
      throw new DemoApiError(400, 'BAD_REQUEST', 'Cannot refer a patient to the hospital they are leaving');
    }
    const at = new Date().toISOString();
    const ref: Referral = {
      id: newRefId(),
      state: 'MATCHING',
      priority: b.priority,
      needs: b.needs,
      patient: b.patient,
      fromHospitalId: fromId,
      holdAttempt: 0,
      excluded: [],
      preferredHospitalId: b.preferredHospitalId,
      createdBy: u.username,
      createdAt: at,
      updatedAt: at,
    };
    db.referrals[ref.id] = ref;
    pushEvent(db, ref.id, null, 'MATCHING', u.username, `${ref.priority} · needs ${ref.needs.ward}${ref.needs.equipment.length ? ' + ' + ref.needs.equipment.join(', ') : ''}`);
    const signals: DemoLiveMsg[] = [{ t: 'referral', id: ref.id, state: 'MATCHING', from: fromId }];
    matchAndHold(db, ref, signals);
    saveDb(db, signals);
    return { referral: ref };
  },

  async referrals() {
    const u = me();
    const db = loadDb();
    const all = u.roles.includes('ControlRoom');
    const list = Object.values(db.referrals)
      .filter((r) => all || (!!u.hospitalId && (r.fromHospitalId === u.hospitalId || r.toHospitalId === u.hospitalId)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { referrals: list };
  },

  async referral(id: string) {
    return detailOf(loadDb(), id);
  },

  async accept(id: string) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    if (ref.state !== 'SOFT_HOLD') throw new DemoApiError(409, 'OFFER_CLOSED', 'This offer is no longer open');
    const at = new Date().toISOString();
    ref.state = 'CONFIRMED';
    ref.updatedAt = at;
    if (db.holds[id]) db.holds[id].expiresAt = new Date(Date.now() + 3600_000).toISOString();
    pushEvent(db, id, 'SOFT_HOLD', 'CONFIRMED', u.username, `accepted by ${ref.toHospitalId}`);
    const signals: DemoLiveMsg[] = [{ t: 'referral', id, state: 'CONFIRMED', from: ref.fromHospitalId, to: ref.toHospitalId }];
    dispatchBestUnit(db, ref, signals);
    saveDb(db, signals);
    return detailOf(db, id);
  },

  async decline(id: string) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    if (ref.state !== 'SOFT_HOLD') throw new DemoApiError(409, 'OFFER_CLOSED', 'This offer is no longer open');
    const signals: DemoLiveMsg[] = [];
    releaseHoldInternal(db, ref, u.username, `declined by ${ref.toHospitalId}`, 'MATCHING', true, signals);
    matchAndHold(db, ref, signals);
    saveDb(db, signals);
    return detailOf(db, id);
  },

  async skip(id: string) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    if (ref.state !== 'SOFT_HOLD') throw new DemoApiError(409, 'OFFER_CLOSED', 'There is no open offer to skip');
    const signals: DemoLiveMsg[] = [];
    releaseHoldInternal(db, ref, u.username, `skipped by referrer (no answer from ${ref.toHospitalId})`, 'MATCHING', true, signals);
    matchAndHold(db, ref, signals);
    saveDb(db, signals);
    return detailOf(db, id);
  },

  async cancel(id: string, b?: { reasonCode?: CancelReasonCode; reason?: string }) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    if (!ACTIVE_STATES.includes(ref.state)) {
      if (ref.state === 'CANCELLED') return detailOf(db, id);
      throw new DemoApiError(409, 'BAD_STATE', `Referral is ${ref.state}; cannot cancel`);
    }
    const label = b?.reasonCode ? CANCEL_REASON_LABELS[b.reasonCode] : '';
    const extra = b?.reason?.trim() ?? '';
    const reasonText = [label, extra].filter(Boolean).join(' — ') || 'Referral cancelled';
    const at = new Date().toISOString();
    ref.cancelReason = reasonText;
    ref.cancelReasonCode = b?.reasonCode;
    ref.cancelledBy = u.username;
    ref.cancelledAt = at;

    const signals: DemoLiveMsg[] = [];
    releaseHoldInternal(db, ref, u.username, `cancelled · ${reasonText}`, 'CANCELLED', false, signals);
    freeUnit(
      db,
      ref.ambulanceId,
      ref.id,
      { kind: 'CANCELLED', refId: ref.id, patientLabel: ref.patient.label, reason: reasonText, reasonCode: b?.reasonCode, by: u.username, at },
      signals,
    );
    saveDb(db, signals);
    return detailOf(db, id);
  },

  async handover(id: string) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    const hold = db.holds[id];
    if (!hold || hold.status !== 'ACTIVE') throw new DemoApiError(409, 'HOLD_GONE', 'No active bed hold for this referral');
    const prev = ref.state;
    const h = db.hospitals.find((x) => x.id === hold.hospitalId);
    const cap = h?.capacity[hold.ward];
    const at = new Date().toISOString();
    if (cap && cap.held > 0) {
      cap.held -= 1;
      cap.occupied += 1;
      cap.ver += 1;
      cap.updatedAt = at;
    }
    hold.status = 'CONSUMED';
    ref.state = 'HANDED_OVER';
    ref.updatedAt = at;
    pushEvent(db, id, prev, 'HANDED_OVER', u.username, `bed now occupied · ${hold.hospitalId} ${hold.ward}`);
    const signals: DemoLiveMsg[] = [
      { t: 'hospital', id: hold.hospitalId },
      { t: 'referral', id, state: 'HANDED_OVER', from: ref.fromHospitalId, to: ref.toHospitalId },
    ];
    freeUnit(db, ref.ambulanceId, ref.id, undefined, signals);
    saveDb(db, signals);
    return detailOf(db, id);
  },

  async saveIsbar(id: string, b: { situation: string; background: string; assessment: string; recommendation: string; medsGiven: (Omit<MedGiven, 'by'> & { by?: string })[] }) {
    const u = me();
    const db = loadDb();
    const ref = db.referrals[id];
    if (!ref) throw new DemoApiError(404, 'NOT_FOUND', `No referral ${id}`);
    const at = new Date().toISOString();
    const existing = db.isbars[id];
    const isbar: Isbar = {
      situation: b.situation.trim(),
      background: b.background.trim(),
      assessment: b.assessment.trim(),
      recommendation: b.recommendation.trim(),
      medsGiven: b.medsGiven.map((m) => ({ ...m, by: m.by ?? u.username })),
      enRoute: existing?.enRoute ?? [],
      updatedAt: at,
      updatedBy: u.username,
    };
    db.isbars[id] = isbar;
    ref.isbarUpdatedAt = at;
    ref.updatedAt = at;
    saveDb(db, [{ t: 'referral', id, state: ref.state, from: ref.fromHospitalId, to: ref.toHospitalId }]);
    return { isbar };
  },

  async ambulances() {
    return { ambulances: loadDb().ambulances };
  },

  async crewMe() {
    const db = loadDb();
    const unit = myCrewUnit(db);
    if (!unit.refId) return { ambulance: unit, referral: null, isbar: null };
    const ref = db.referrals[unit.refId] ?? null;
    if (!ref) return { ambulance: unit, referral: null, isbar: null };
    const from = db.hospitals.find((h) => h.id === ref.fromHospitalId);
    const to = ref.toHospitalId ? db.hospitals.find((h) => h.id === ref.toHospitalId) : null;
    const place = (h?: Hospital | null) => (h ? { id: h.id, name: h.name, lat: h.lat, lng: h.lng } : null);
    return { ambulance: unit, referral: ref, from: place(from) ?? undefined, to: place(to), isbar: db.isbars[ref.id] ?? null };
  },

  async crewStatus(to: 'PICKED_UP' | 'IN_TRANSIT' | 'ARRIVED') {
    const u = me();
    const db = loadDb();
    const unit = myCrewUnit(db);
    if (!unit.refId) throw new DemoApiError(409, 'NO_JOB', 'No transfer assigned to this unit');
    const ref = db.referrals[unit.refId];
    if (!ref) throw new DemoApiError(409, 'NO_JOB', 'Transfer is no longer assigned');
    const rank: Partial<Record<ReferralState, number>> = { DISPATCHED: 0, PICKED_UP: 1, IN_TRANSIT: 2, ARRIVED: 3, HANDED_OVER: 4 };
    if ((rank[ref.state] ?? -1) >= (rank[to] ?? 99)) return { referral: ref, already: true };
    const prev = ref.state;
    ref.state = to;
    ref.updatedAt = new Date().toISOString();
    unit.status = to === 'ARRIVED' ? 'at_hospital' : 'with_patient';
    unit.updatedAt = ref.updatedAt;
    pushEvent(db, ref.id, prev, to, u.username, `unit ${unit.id} · ${to.toLowerCase().replace('_', ' ')}`);
    saveDb(db, [
      { t: 'ambulance', id: unit.id, refId: ref.id },
      { t: 'referral', id: ref.id, state: to, from: ref.fromHospitalId, to: ref.toHospitalId },
    ]);
    return { referral: ref };
  },

  async crewLocation(lat: number, lng: number) {
    const db = loadDb();
    const unit = myCrewUnit(db);
    unit.lat = lat;
    unit.lng = lng;
    unit.updatedAt = new Date().toISOString();
    saveDb(db, [{ t: 'ambulance', id: unit.id, refId: unit.refId }]);
    return { ok: true };
  },

  async crewLogIsbar(entry: Omit<EnRouteEntry, 'by' | 'at'> & { at?: string }) {
    const u = me();
    const db = loadDb();
    const unit = myCrewUnit(db);
    if (!unit.refId) throw new DemoApiError(409, 'NO_JOB', 'No transfer assigned to this unit');
    const ref = db.referrals[unit.refId];
    if (!ref) throw new DemoApiError(409, 'NO_JOB', 'Transfer is no longer assigned');
    const at = new Date().toISOString();
    const cur: Isbar = db.isbars[ref.id] ?? {
      situation: '',
      background: '',
      assessment: '',
      recommendation: '',
      medsGiven: [],
      enRoute: [],
      updatedAt: at,
      updatedBy: u.username,
    };
    if (!cur.enRoute.some((e) => e.id === entry.id)) {
      cur.enRoute.push({ ...entry, at: entry.at ?? at, by: u.username });
      cur.updatedAt = at;
      cur.updatedBy = u.username;
      db.isbars[ref.id] = cur;
      ref.isbarUpdatedAt = at;
      ref.updatedAt = at;
      saveDb(db, [{ t: 'referral', id: ref.id, state: ref.state, from: ref.fromHospitalId, to: ref.toHospitalId }]);
    }
    return { isbar: cur };
  },
};
