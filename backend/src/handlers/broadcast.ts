// λ broadcaster: turns table changes (from EventBridge) into tiny "something changed" signals on
// AppSync Events. Screens re-fetch what they need, so no patient data travels over the socket.
import type { EventBridgeEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { DISTRICT } from '../lib/ddb';

const HTTP = process.env.EVENTS_HTTP ?? '';
const KEY = process.env.EVENTS_KEY ?? '';

interface StreamRecord {
  eventName: 'INSERT' | 'MODIFY' | 'REMOVE';
  dynamodb: { Keys: Record<string, any>; NewImage?: Record<string, any>; OldImage?: Record<string, any> };
}

export type LiveMessage =
  | { t: 'hospital'; id: string }
  | { t: 'ambulance'; id: string; refId?: string }
  | { t: 'alert'; id: string; severity?: string }
  | { t: 'forecast'; id: string }
  | { t: 'referral'; id: string; state?: string; from?: string; to?: string; prevTo?: string };

export function toMessage(r: StreamRecord): LiveMessage | null {
  const keys = unmarshall(r.dynamodb.Keys as any);
  const pk = String(keys.PK);
  if (pk.startsWith('HOSP#')) return { t: 'hospital', id: pk.slice(5) };
  if (pk.startsWith('FCST#')) return { t: 'forecast', id: pk.slice(5) };
  if (pk.startsWith('ALERT#')) {
    const n = r.dynamodb.NewImage ? unmarshall(r.dynamodb.NewImage as any) : {};
    return { t: 'alert', id: pk.slice(6), severity: n.severity };
  }
  if (pk.startsWith('AMB#')) {
    const n = r.dynamodb.NewImage ? unmarshall(r.dynamodb.NewImage as any) : {};
    const o = r.dynamodb.OldImage ? unmarshall(r.dynamodb.OldImage as any) : {};
    return { t: 'ambulance', id: pk.slice(4), refId: n.refId ?? o.refId };
  }
  if (pk.startsWith('REF#') && keys.SK === 'META') {
    const n = r.dynamodb.NewImage ? unmarshall(r.dynamodb.NewImage as any) : {};
    const o = r.dynamodb.OldImage ? unmarshall(r.dynamodb.OldImage as any) : {};
    if (n.offerToken !== o.offerToken && n.state === o.state) return null; // token bookkeeping only
    return { t: 'referral', id: pk.slice(4), state: n.state, from: n.fromHospitalId, to: n.toHospitalId, prevTo: o.toHospitalId };
  }
  return null;
}

export async function handler(ev: EventBridgeEvent<'TableChange', StreamRecord>) {
  const msg = toMessage(ev.detail);
  if (!msg) return;
  const res = await fetch(`https://${HTTP}/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ channel: `/district/${DISTRICT}`, events: [JSON.stringify(msg)] }),
  });
  if (!res.ok) throw new Error(`publish failed ${res.status}: ${await res.text()}`); // EventBridge retries
}
