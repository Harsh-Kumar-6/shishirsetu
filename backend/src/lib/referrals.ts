import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Hold, Referral, ReferralEvent, ReferralState } from '../shared/types';
import { ddb, gsi, key, TABLE } from './ddb';
import { HttpError } from './http';

type Item = Record<string, any>;

const ID_ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O (easy to read out on a phone call)

/** e.g. R-7KQ2-M9XD: 8 random chars from a secure source (34^8 ≈ 1.8e12), so bursts never collide. */
export function newReferralId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const c = [...bytes].map((b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
  return `R-${c.slice(0, 4)}-${c.slice(4)}`;
}

/** GSI1 sort key for the district board; rewritten on every state change. */
export const boardSortKey = (state: ReferralState, at: string) => `${state}#${at}`;

export function toReferral(it: Item): Referral {
  return {
    id: it.id,
    state: it.state,
    priority: it.priority,
    needs: it.needs,
    patient: it.patient,
    fromHospitalId: it.fromHospitalId,
    toHospitalId: it.toHospitalId,
    holdAttempt: it.holdAttempt ?? 0,
    createdBy: it.createdBy,
    createdAt: it.createdAt,
    updatedAt: it.updatedAt,
  };
}

export function eventItem(refId: string, e: ReferralEvent): Item {
  return { ...key.refEvt(refId, e.at), type: 'EVT', ...e };
}

export async function getReferral(id: string): Promise<Referral> {
  const out = await ddb.send(new GetCommand({ TableName: TABLE, Key: key.ref(id), ConsistentRead: true }));
  if (!out.Item) throw new HttpError(404, 'NOT_FOUND', `No referral ${id}`);
  return toReferral(out.Item);
}

export async function getReferralDetail(id: string) {
  const [rows, hold] = await Promise.all([
    ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `REF#${id}` },
        ConsistentRead: true,
      }),
    ),
    ddb.send(new GetCommand({ TableName: TABLE, Key: key.hold(id), ConsistentRead: true })),
  ]);
  const meta = rows.Items?.find((i) => i.SK === 'META');
  if (!meta) throw new HttpError(404, 'NOT_FOUND', `No referral ${id}`);
  const events: ReferralEvent[] = (rows.Items ?? [])
    .filter((i) => String(i.SK).startsWith('EVT#'))
    .map((i) => ({ at: i.at, from: i.from, to: i.to, by: i.by, detail: i.detail }));
  return {
    referral: toReferral(meta),
    events,
    hold: (hold.Item as Hold | undefined) ?? null,
  };
}

export async function createReferral(r: Referral): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...key.ref(r.id),
        type: 'REF',
        ...r,
        GSI1PK: gsi.districtReferrals(),
        GSI1SK: boardSortKey(r.state, r.updatedAt),
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    }),
  );
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: eventItem(r.id, {
        at: r.createdAt,
        from: null,
        to: r.state,
        by: r.createdBy,
        detail: `${r.priority} · needs ${r.needs.ward}${r.needs.equipment.length ? ' + ' + r.needs.equipment.join(', ') : ''}`,
      }),
    }),
  );
}

/** Newest first. Control room sees all; others only referrals from or to their hospital. */
export async function listReferrals(hospitalId: string | null, limit = 200): Promise<Referral[]> {
  const out = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': gsi.districtReferrals() },
    }),
  );
  return (out.Items ?? [])
    .map(toReferral)
    .filter((r) => !hospitalId || r.fromHospitalId === hospitalId || r.toHospitalId === hospitalId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}
