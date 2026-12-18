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

export async function roadEta(from: Origin, to: Origin): Promise<Eta> {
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
      return { minutes: Math.max(1, Math.round(sum.Duration / 60)), km: Math.round(sum.Distance / 100) / 10, source: 'road' };
    }
  } catch (err) {
    console.warn('road route failed, using estimate', (err as Error).name);
  }
  const e = estimateEta(from, to);
  return { minutes: e.etaMin, km: Math.round(e.distanceKm * 10) / 10, source: 'estimate' };
}
