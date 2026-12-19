// Road travel time from Amazon Location Service (traffic-aware), with a straight-line fallback
// so a routing outage never blocks a dispatch.
import { CalculateRoutesCommand, GeoRoutesClient } from '@aws-sdk/client-geo-routes';
import { estimateEta, type Origin } from './matcher';

const geo = new GeoRoutesClient({});

export interface Eta {
  minutes: number;
  km: number;
  source: 'road' | 'estimate';
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { eta: Eta; expiresAt: number }>();
const keyOf = (from: Origin, to: Origin) =>
  `${from.lat.toFixed(3)},${from.lng.toFixed(3)}->${to.lat.toFixed(3)},${to.lng.toFixed(3)}`;

export async function roadEta(from: Origin, to: Origin): Promise<Eta> {
  const k = keyOf(from, to);
  const hit = cache.get(k);
  if (hit && hit.expiresAt > Date.now()) return hit.eta;
  try {
    const out = await geo.send(
      new CalculateRoutesCommand({
        Origin: [from.lng, from.lat],
        Destination: [to.lng, to.lat],
        TravelMode: 'Car',
        DepartNow: true,
        LegAdditionalFeatures: ['Summary'],
      }),
    );
    const sum = out.Routes?.[0]?.Summary;
    if (sum?.Duration !== undefined && sum.Distance !== undefined) {
      const eta: Eta = { minutes: Math.max(1, Math.round(sum.Duration / 60)), km: Math.round(sum.Distance / 100) / 10, source: 'road' };
      cache.set(k, { eta, expiresAt: Date.now() + CACHE_TTL_MS });
      return eta;
    }
  } catch (err) {
    console.warn('road route failed, using estimate', (err as Error).name);
  }
  const e = estimateEta(from, to);
  return { minutes: e.etaMin, km: Math.round(e.distanceKm * 10) / 10, source: 'estimate' };
}
