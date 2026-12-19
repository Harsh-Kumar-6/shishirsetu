// Ambulance dispatch. Same rule as beds: one transaction decides who gets a unit, so two accepted
// transfers can never be given the same ambulance.
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Ambulance, AmbulanceNotice, AmbulanceStatus, Hospital, Referral } from '../shared/types';
import { ddb, DISTRICT, gsi, key, TABLE, withTxnRetry } from './ddb';
import { haversineKm } from './matcher';
import { boardSortKey, eventItem } from './referrals';
import { roadEta, type Eta } from './routes';

type Item = Record<string, any>;

export const districtAmbulancesKey = (d = DISTRICT) => `DISTAMB#${d}`;

const toAmbulance = (it: Item): Ambulance => ({
  id: it.id,
  unitType: it.unitType,
  status: it.status,
  lat: it.lat,
  lng: it.lng,
  crew: it.crew,
  baseHospitalId: it.baseHospitalId,
  refId: it.refId,
  lastNotice: it.lastNotice,
  updatedAt: it.updatedAt,
  etaAt: it.etaAt,
});

export async function listAmbulances(): Promise<Ambulance[]> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': districtAmbulancesKey() },
    }),
  );
  return (out.Items ?? []).map(toAmbulance).sort((a, b) => a.id.localeCompare(b.id));
}

export async function getAmbulance(id: string): Promise<Ambulance | null> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: key.amb(id), ConsistentRead: true }));
  return out.Item ? toAmbulance(out.Item) : null;
}

/** Free units via the sparse GSI2 index (only free ambulances carry GSI2 keys). */
export async function freeAmbulances(): Promise<Ambulance[]> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': gsi.ambulanceStatus('free') },
    }),
  );
  return (out.Items ?? []).map(toAmbulance);
}

/**
 * Order free units for a pickup: P1 prefers an ALS (advanced life support) unit unless it is much
 * further than the nearest BLS one; otherwise nearest first.
 */
export function rankUnits(units: Ambulance[], pickup: { lat: number; lng: number }, priority: Referral['priority']) {
  const withKm = units.map((u) => ({ u, km: haversineKm(u, pickup) }));
  withKm.sort((a, b) => a.km - b.km);
  if (priority !== 'P1') return withKm.map((x) => x.u);
  const nearest = withKm[0]?.km ?? 0;
  const als = withKm.filter((x) => x.u.unitType === 'ALS' && x.km <= nearest + 3);
  return [...als, ...withKm.filter((x) => !als.includes(x))].map((x) => x.u);
}

const addMin = (base: Date, min: number) => new Date(base.getTime() + min * 60_000).toISOString();

/**
 * CONFIRMED -> DISPATCHED with the best free unit. Returns null if no unit is free
 * (the saga waits and tries again). Tries the next unit if another dispatch took it first.
 */
export async function dispatch(ref: Referral, from: Hospital, to: Hospital): Promise<{ ambulance: Ambulance; toPickup: Eta; toDest: Eta } | null> {
  const ranked = rankUnits(await freeAmbulances(), from, ref.priority).slice(0, 4);
  for (const unit of ranked) {
    const [toPickup, toDest] = await Promise.all([roadEta(unit, from), roadEta(from, to)]);
    const now = new Date();
    const at = now.toISOString();
    const etaPickupAt = addMin(now, toPickup.minutes);
    const etaArrivalAt = addMin(now, toPickup.minutes + 5 + toDest.minutes); // 5 min to load the patient
    const holdUntil = addMin(now, toPickup.minutes + 5 + toDest.minutes + 15);
    const source = toPickup.source === 'road' && toDest.source === 'road' ? 'road' : 'estimate';
    try {
      await withTxnRetry(() =>
        ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: TABLE,
                  Key: key.amb(unit.id),
                  UpdateExpression: 'SET #status = :busy, refId = :ref, updatedAt = :at REMOVE GSI2PK, GSI2SK, lastNotice',
                  ConditionExpression: '#status = :free',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: { ':busy': 'to_pickup', ':free': 'free', ':ref': ref.id, ':at': at },
                },
              },
              {
                Update: {
                  TableName: TABLE,
                  Key: key.ref(ref.id),
                  UpdateExpression:
                    'SET #state = :d, ambulanceId = :amb, etaPickupAt = :p, etaArrivalAt = :a, etaSource = :src, updatedAt = :at, GSI1SK = :g',
                  ConditionExpression: '#state = :c',
                  ExpressionAttributeNames: { '#state': 'state' },
                  ExpressionAttributeValues: {
                    ':d': 'DISPATCHED', ':c': 'CONFIRMED', ':amb': unit.id, ':p': etaPickupAt, ':a': etaArrivalAt,
                    ':src': source, ':at': at, ':g': boardSortKey('DISPATCHED', at),
                  },
                },
              },
              {
                // the bed now waits for the ambulance: ETA + 15 min
                Update: {
                  TableName: TABLE,
                  Key: key.hold(ref.id),
                  UpdateExpression: 'SET expiresAt = :e',
                  ConditionExpression: '#status = :active',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: { ':e': holdUntil, ':active': 'ACTIVE' },
                },
              },
              {
                Put: {
                  TableName: TABLE,
                  Item: eventItem(ref.id, {
                    at, from: 'CONFIRMED', to: 'DISPATCHED', by: 'saga',
                    detail: `unit ${unit.id} (${unit.unitType}) · pickup in ${toPickup.minutes} min · arrival ~${hhmmIST(etaArrivalAt)} · ${toPickup.km + toDest.km} km${source === 'road' ? ' by road' : ' (estimate)'}`,
                  }),
                },
              },
            ],
          }),
        ),
      );
      return { ambulance: { ...unit, status: 'to_pickup', refId: ref.id }, toPickup, toDest };
    } catch (err) {
      const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') continue; // unit taken a moment ago: next one
      throw err;
    }
  }
  return null;
}

/** Back on the free list (handover done, referral cancelled). Only if still assigned to this referral. */
export async function freeAmbulance(ambulanceId: string, refId: string, notice?: AmbulanceNotice): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.amb(ambulanceId),
        UpdateExpression: `SET #status = :free, GSI2PK = :g2, GSI2SK = :g2sk, updatedAt = :at${notice ? ', lastNotice = :notice' : ''} REMOVE refId`,
        ConditionExpression: 'refId = :ref',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':free': 'free', ':g2': gsi.ambulanceStatus('free'), ':g2sk': `AMB#${ambulanceId}`,
          ':at': new Date().toISOString(), ':ref': refId,
          ...(notice ? { ':notice': notice } : {}),
        },
      }),
    );
  } catch (err) {
    if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
  }
}

export async function updateAmbulance(id: string, patch: { lat?: number; lng?: number; status?: AmbulanceStatus; etaAt?: string }) {
  const sets: string[] = ['updatedAt = :at'];
  const vals: Record<string, unknown> = { ':at': new Date().toISOString() };
  const names: Record<string, string> = {};
  if (patch.lat !== undefined && patch.lng !== undefined) {
    sets.push('lat = :lat', 'lng = :lng');
    vals[':lat'] = patch.lat;
    vals[':lng'] = patch.lng;
  }
  if (patch.etaAt) {
    sets.push('etaAt = :eta');
    vals[':eta'] = patch.etaAt;
  }
  if (patch.status) {
    sets.push('#status = :s');
    names['#status'] = 'status';
    vals[':s'] = patch.status;
  }
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: key.amb(id),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
      ExpressionAttributeValues: vals,
    }),
  );
}

/** New arrival estimate after a GPS update or a status change. */
export async function updateEta(refId: string, fields: { etaPickupAt?: string; etaArrivalAt: string; etaSource: 'road' | 'estimate' }) {
  const sets = ['etaArrivalAt = :a', 'etaSource = :s'];
  const vals: Record<string, unknown> = { ':a': fields.etaArrivalAt, ':s': fields.etaSource };
  if (fields.etaPickupAt) {
    sets.push('etaPickupAt = :p');
    vals[':p'] = fields.etaPickupAt;
  }
  await ddb.send(new UpdateCommand({ TableName: TABLE, Key: key.ref(refId), UpdateExpression: `SET ${sets.join(', ')}`, ExpressionAttributeValues: vals }));
}

export const minutesFromNow = (min: number) => addMin(new Date(), min);

function hhmmIST(iso: string) {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

/**
 * After a reroute: a new hospital accepted while the ambulance was already out. Keep the same unit,
 * point it at the new destination: CONFIRMED -> resumeState (DISPATCHED or IN_TRANSIT), new ETAs.
 */
export async function resumeTransport(ref: Referral, from: Hospital, to: Hospital): Promise<boolean> {
  const unit = ref.ambulanceId ? await getAmbulance(ref.ambulanceId) : null;
  if (!unit || unit.refId !== ref.id || !ref.resumeState) return false;
  const now = new Date();
  const at = now.toISOString();
  let etaPickupAt: string | undefined;
  let arrivalMin: number;
  let source: 'road' | 'estimate';
  if (ref.resumeState === 'DISPATCHED') {
    const [p, d] = await Promise.all([roadEta(unit, from), roadEta(from, to)]);
    etaPickupAt = addMin(now, p.minutes);
    arrivalMin = p.minutes + 5 + d.minutes;
    source = p.source === 'road' && d.source === 'road' ? 'road' : 'estimate';
  } else {
    const d = await roadEta(unit, to);
    arrivalMin = d.minutes;
    source = d.source;
  }
  const etaArrivalAt = addMin(now, arrivalMin);
  await withTxnRetry(() =>
    ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: key.ref(ref.id),
              UpdateExpression: `SET #state = :s, etaArrivalAt = :a, etaSource = :src, updatedAt = :at, GSI1SK = :g${etaPickupAt ? ', etaPickupAt = :p' : ''} REMOVE resumeState`,
              ConditionExpression: '#state = :c',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: {
                ':s': ref.resumeState, ':c': 'CONFIRMED', ':a': etaArrivalAt, ':src': source, ':at': at,
                ':g': boardSortKey(ref.resumeState!, at), ...(etaPickupAt ? { ':p': etaPickupAt } : {}),
              },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: key.hold(ref.id),
              UpdateExpression: 'SET expiresAt = :e',
              ConditionExpression: '#status = :active',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':e': addMin(now, arrivalMin + 15), ':active': 'ACTIVE' },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: eventItem(ref.id, {
                at, from: 'CONFIRMED', to: ref.resumeState!, by: 'saga',
                detail: `unit ${unit.id} rerouted to ${to.id} · arrival ~${hhmmIST(etaArrivalAt)}`,
              }),
            },
          },
        ],
      }),
    ),
  );
  return true;
}
