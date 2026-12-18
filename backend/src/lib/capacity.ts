import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Capacity, Department, Equipment, Hospital, Ward } from '../shared/types';
import { ddb, gsi, key, TABLE } from './ddb';
import { HttpError } from './http';

type Item = Record<string, any>;

function blankHospital(id: string): Hospital {
  return {
    id,
    name: id,
    short: id,
    lat: 0,
    lng: 0,
    tier: 'DH',
    o2Hours: 0,
    avgAcceptSec: 120,
    capacity: {},
    departments: {},
    equipment: {},
  };
}

/** Folds the rows of one or more hospital partitions into Hospital objects. */
export function assembleHospitals(items: Item[]): Hospital[] {
  const byId = new Map<string, Hospital>();
  for (const it of items) {
    const id = String(it.PK).slice('HOSP#'.length);
    const h = byId.get(id) ?? blankHospital(id);
    byId.set(id, h);
    const sk = String(it.SK);
    if (sk === 'META') {
      Object.assign(h, {
        name: it.name,
        short: it.short ?? it.name,
        lat: it.lat,
        lng: it.lng,
        tier: it.tier,
        o2Hours: it.o2Hours ?? 0,
        avgAcceptSec: it.avgAcceptSec ?? 120,
      });
    } else if (sk.startsWith('CAP#')) {
      const c: Capacity = {
        ward: it.ward,
        total: it.total,
        occupied: it.occupied,
        held: it.held,
        available: it.available,
        ver: it.ver,
        updatedAt: it.updatedAt,
      };
      h.capacity[c.ward] = c;
    } else if (sk.startsWith('DEPT#')) {
      const d: Department = { code: it.code, name: it.name, onDutyUntil: it.onDutyUntil ?? null };
      h.departments[d.code] = d;
    } else if (sk.startsWith('EQUIP#')) {
      const e: Equipment = { code: it.code, name: it.name, working: it.working, total: it.total };
      h.equipment[e.code] = e;
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Whole district in one GSI query: every hospital, ward, department and piece of equipment. */
export async function districtSnapshot(): Promise<Hospital[]> {
  const items: Item[] = [];
  let ExclusiveStartKey: Item | undefined;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': gsi.districtHospitals() },
        ExclusiveStartKey,
      }),
    );
    items.push(...(out.Items ?? []));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return assembleHospitals(items);
}

export async function getHospital(id: string): Promise<Hospital> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': `HOSP#${id}` },
      ConsistentRead: true,
    }),
  );
  if (!out.Items?.length) throw new HttpError(404, 'NOT_FOUND', `No hospital ${id}`);
  return assembleHospitals(out.Items)[0];
}

/**
 * Nurse-reported change: occupiedDelta (+1 admit / walk-in, -1 discharge) and/or
 * totalDelta (open or close surge beds). Held beds are owned by the system and never change here.
 * One conditional update keeps the invariant: new available = available + totalDelta - occupiedDelta >= 0.
 */
export async function adjustCapacity(
  hospitalId: string,
  ward: Ward,
  occupiedDelta: number,
  totalDelta: number,
): Promise<Capacity> {
  const now = new Date().toISOString();
  const needFree = occupiedDelta - totalDelta; // how many free beds this change consumes
  try {
    const out = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.cap(hospitalId, ward),
        UpdateExpression:
          'SET occupied = occupied + :o, #total = #total + :t, available = available - :need, ver = ver + :one, updatedAt = :now',
        ConditionExpression:
          'attribute_exists(PK) AND available >= :need AND occupied >= :minusO',
        ExpressionAttributeNames: { '#total': 'total' },
        ExpressionAttributeValues: {
          ':o': occupiedDelta,
          ':t': totalDelta,
          ':need': needFree,
          ':minusO': -occupiedDelta,
          ':one': 1,
          ':now': now,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    const it = out.Attributes!;
    return {
      ward: it.ward,
      total: it.total,
      occupied: it.occupied,
      held: it.held,
      available: it.available,
      ver: it.ver,
      updatedAt: it.updatedAt,
    };
  } catch (err) {
    if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
    const cur = await ddb.send(
      new GetCommand({ TableName: TABLE, Key: key.cap(hospitalId, ward), ConsistentRead: true }),
    );
    if (!cur.Item) throw new HttpError(404, 'NOT_FOUND', `${hospitalId} has no ${ward} ward`);
    if (cur.Item.occupied < -occupiedDelta) {
      throw new HttpError(409, 'NEGATIVE', 'Occupied beds cannot go below zero');
    }
    // A walk-in took a bed that is promised to an incoming referral: over-commit (Tier 2 protocol).
    throw new HttpError(409, 'OVER_COMMIT', 'Not enough free beds; the remaining beds are held for incoming referrals', {
      available: cur.Item.available,
      held: cur.Item.held,
    });
  }
}

export async function updateResources(
  hospitalId: string,
  patch: {
    o2Hours?: number;
    department?: { code: string; onDutyUntil: string | null };
    equipment?: { code: string; working: number };
  },
): Promise<Hospital> {
  const now = new Date().toISOString();
  if (patch.o2Hours !== undefined) {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.hosp(hospitalId),
        UpdateExpression: 'SET o2Hours = :v, updatedAt = :now',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':v': patch.o2Hours, ':now': now },
      }),
    );
  }
  if (patch.department) {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.dept(hospitalId, patch.department.code),
        UpdateExpression: 'SET onDutyUntil = :v, updatedAt = :now',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':v': patch.department.onDutyUntil, ':now': now },
      }),
    );
  }
  if (patch.equipment) {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: key.equip(hospitalId, patch.equipment.code),
        UpdateExpression: 'SET working = :v, updatedAt = :now',
        ConditionExpression: 'attribute_exists(PK) AND #total >= :v',
        ExpressionAttributeNames: { '#total': 'total' },
        ExpressionAttributeValues: { ':v': patch.equipment.working, ':now': now },
      }),
    );
  }
  return getHospital(hospitalId);
}
