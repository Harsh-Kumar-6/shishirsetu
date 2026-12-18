// Runs the surge model against live data and stores the result for the board and the matcher.
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { WARDS, type Hospital, type Ward } from '../shared/types';
import { raiseAlert } from './alerts';
import { districtSnapshot } from './capacity';
import { ddb, DISTRICT, TABLE } from './ddb';
import { FILL_WARNING, forecastWard, indianAqi, riskLevel, riskMultiplier, type WardForecast } from './surge';

export interface Environment {
  source: 'open-meteo' | 'unavailable' | 'what-if';
  pm25Now: number | null;
  pm25Next24Max: number | null;
  aqi: number | null; // CPCB scale, from the next-24 h mean PM2.5
  category: string | null;
  tempNowC: number | null;
  nightMinC: number | null;
}

export interface Forecast {
  at: string;
  /** true = a what-if scenario (not saved, never used for real referrals). */
  whatIf?: boolean;
  env: Environment;
  multiplier: number;
  risk: 'normal' | 'raised' | 'high' | 'severe';
  /** key = `${hospitalId}#${ward}` */
  wards: Record<string, WardForecast & { hospitalId: string; ward: Ward; total: number }>;
  fillingNext: { hospitalId: string; ward: Ward; h6: number }[];
}

const FCST_KEY = { PK: `FCST#${DISTRICT}`, SK: 'META' };

async function getJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json() as Promise<any>;
}

/** Live PM2.5 and temperature for the district centre from Open-Meteo (free, no key). */
export async function fetchEnvironment(lat: number, lng: number): Promise<Environment> {
  try {
    const q = `latitude=${lat.toFixed(3)}&longitude=${lng.toFixed(3)}&timezone=Asia%2FKolkata`;
    const [air, wx] = await Promise.all([
      getJson(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}&current=pm2_5&hourly=pm2_5&forecast_days=2`),
      getJson(`https://api.open-meteo.com/v1/forecast?${q}&current=temperature_2m&hourly=temperature_2m&forecast_days=2`),
    ]);
    const nowIdx = Math.max(0, (air.hourly.time as string[]).findIndex((t) => t >= String(air.current.time).slice(0, 13)));
    const next24 = (air.hourly.pm2_5 as (number | null)[]).slice(nowIdx, nowIdx + 24).filter((x): x is number => x !== null);
    const mean24 = next24.length ? next24.reduce((a, b) => a + b, 0) / next24.length : air.current.pm2_5;
    const temps = (wx.hourly.temperature_2m as (number | null)[]).slice(0, 36).filter((x): x is number => x !== null);
    const { aqi, category } = indianAqi(mean24);
    return {
      source: 'open-meteo',
      pm25Now: Math.round(air.current.pm2_5),
      pm25Next24Max: next24.length ? Math.round(Math.max(...next24)) : null,
      aqi,
      category,
      tempNowC: Math.round(wx.current.temperature_2m * 10) / 10,
      nightMinC: temps.length ? Math.round(Math.min(...temps) * 10) / 10 : null,
    };
  } catch (err) {
    console.warn('environment fetch failed', (err as Error).message);
    return { source: 'unavailable', pm25Now: null, pm25Next24Max: null, aqi: null, category: null, tempNowC: null, nightMinC: null };
  }
}

const usedKey = (h: Hospital, w: Ward) => `${h.id}#${w}`;

export interface WhatIf {
  aqi: number;
  nightMinC: number;
}

export async function runForecast(whatIf?: WhatIf): Promise<Forecast> {
  const hospitals = await districtSnapshot();
  const lat = hospitals.reduce((s, h) => s + h.lat, 0) / hospitals.length;
  const lng = hospitals.reduce((s, h) => s + h.lng, 0) / hospitals.length;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const [live, prev, history] = await Promise.all([
    whatIf ? Promise.resolve(null) : fetchEnvironment(lat, lng),
    getForecast(),
    recentSnapshots(now),
  ]);
  const env: Environment = live ?? {
    source: 'what-if', pm25Now: null, pm25Next24Max: null, aqi: whatIf!.aqi,
    category: indianAqiCategory(whatIf!.aqi), tempNowC: null, nightMinC: whatIf!.nightMinC,
  };
  const multiplier = env.aqi !== null && env.nightMinC !== null ? riskMultiplier(env.aqi, env.nightMinC) : 1;

  const wards: Forecast['wards'] = {};
  const snap: Record<string, number> = {};
  for (const h of hospitals) {
    for (const w of WARDS) {
      const cap = h.capacity[w];
      if (!cap || !cap.total) continue;
      const k = usedKey(h, w);
      snap[k] = cap.occupied + cap.held;
      const hist = history.map((s) => ({ hoursAgo: (now - s.t) / 3_600_000, used: s.used[k] })).filter((p) => p.used !== undefined);
      wards[k] = { ...forecastWard(cap, w, multiplier, [...hist, { hoursAgo: 0, used: snap[k] }]), hospitalId: h.id, ward: w, total: cap.total };
    }
  }
  const fillingNext = Object.values(wards)
    // will fill (not already full: those are on the board already)
    .filter((f) => (f.ward === 'ICU' || f.ward === 'PICU' || f.ward === 'HDU') && f.h6 >= FILL_WARNING && f.now < FILL_WARNING)
    .sort((a, b) => b.h6 - a.h6)
    .map((f) => ({ hospitalId: f.hospitalId, ward: f.ward, h6: f.h6 }));

  const forecast: Forecast = { at, env, multiplier, risk: riskLevel(multiplier), wards, fillingNext, ...(whatIf ? { whatIf: true } : {}) };
  if (whatIf) return forecast; // scenario only: not saved, no alerts, matcher keeps using the real one
  await Promise.all([
    ddb.send(new PutCommand({ TableName: TABLE, Item: { ...FCST_KEY, type: 'FCST', ...forecast } })),
    ddb.send(new PutCommand({ TableName: TABLE, Item: { PK: `SNAP#${DISTRICT}`, SK: at, used: snap, ttl: Math.floor(now / 1000) + 3 * 86400 } })),
  ]);

  // Pre-emptive alert: a critical-care ward that wasn't about to fill last time, now is.
  for (const f of fillingNext) {
    const was = prev?.wards[`${f.hospitalId}#${f.ward}`]?.h6 ?? 0;
    if (was >= FILL_WARNING) continue;
    const h = hospitals.find((x) => x.id === f.hospitalId)!;
    await raiseAlert({
      key: `fill-${f.hospitalId}-${f.ward}`, dedupeMinutes: 180, severity: 'amber', kind: 'FORECAST',
      title: `${h.short} ${f.ward} expected full within ~6 h (${Math.round(f.h6 * 100)}%)`,
      detail: `Forecast from current occupancy${env.aqi !== null ? `, AQI ${env.aqi} (${env.category}) and a night low of ${env.nightMinC} °C` : ''}. New referrals are already steered away; consider opening surge beds or moving stable patients.`,
      hospitalId: f.hospitalId,
    });
  }
  return forecast;
}

export async function getForecast(): Promise<Forecast | null> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: FCST_KEY }));
  if (!out.Item) return null;
  const { PK: _pk, SK: _sk, type: _t, ...f } = out.Item;
  return f as Forecast;
}

/** Map for the matcher: `${hospitalId}#${ward}` -> occupancy share in 6 h (only if fresh). */
export async function forecast6hMap(maxAgeHours = 3): Promise<Record<string, number> | undefined> {
  const f = await getForecast();
  if (!f || Date.now() - new Date(f.at).getTime() > maxAgeHours * 3_600_000) return undefined;
  return Object.fromEntries(Object.entries(f.wards).map(([k, v]) => [k, v.h6]));
}

function indianAqiCategory(aqi: number) {
  return aqi <= 50 ? 'Good' : aqi <= 100 ? 'Satisfactory' : aqi <= 200 ? 'Moderate' : aqi <= 300 ? 'Poor' : aqi <= 400 ? 'Very poor' : 'Severe';
}

async function recentSnapshots(now: number): Promise<{ t: number; used: Record<string, number> }[]> {
  const since = new Date(now - 12 * 3_600_000).toISOString();
  const out = await ddb.send(new QueryCommand({
    TableName: TABLE,
    KeyConditionExpression: 'PK = :pk AND SK >= :since',
    ExpressionAttributeValues: { ':pk': `SNAP#${DISTRICT}`, ':since': since },
  }));
  return (out.Items ?? []).map((i) => ({ t: new Date(i.SK).getTime(), used: i.used }));
}
