// Race simulator (section 07): N referrals grab the last K beds of one ward at the same moment.
// Passes only if exactly K win, the rest are told NO_BED, and total = occupied + held + available.
//
//   npm run race -- --racers 500 --beds 1           # direct: 500 truly simultaneous DynamoDB transactions
//   npm run race -- --api --racers 100 --beds 3     # through API Gateway + Lambda (retries throttling)
//
// Uses a temporary hospital "RACE" (not on the district board) and deletes everything afterwards.
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { client, login } from './api';
import { stackOutputs } from './stack';

const arg = (name: string, def: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const viaApi = process.argv.includes('--api');
const RACERS = arg('racers', viaApi ? 100 : 500);
const BEDS = arg('beds', 1);
const HOSP = 'RACE';

async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

async function main() {
  const out = await stackOutputs();
  const { ddb, TABLE, key } = await import('../src/lib/ddb');
  const { placeHold } = await import('../src/lib/holds');
  const { createReferral, newReferralId } = await import('../src/lib/referrals');
  const at = new Date().toISOString();

  // 1. a ward with exactly BEDS free beds
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...key.hosp(HOSP), type: 'HOSP', id: HOSP, name: 'Race test hospital', lat: 28.7, lng: 77.15, o2Hours: 24, avgAcceptSec: 60 } }));
  await ddb.send(new PutCommand({ TableName: TABLE, Item: { ...key.cap(HOSP, 'ICU'), type: 'CAP', ward: 'ICU', total: BEDS + 5, occupied: 5, held: 0, available: BEDS, ver: 1, updatedAt: at } }));

  // 2. N referrals waiting in MATCHING, all needing ICU
  const ids = Array.from({ length: RACERS }, () => newReferralId());
  await pool(ids, 25, (id) =>
    createReferral({ id, state: 'MATCHING', priority: 'P1', needs: { ward: 'ICU', equipment: [] }, patient: { label: 'race test' },
      fromHospitalId: 'A', holdAttempt: 0, createdBy: 'race', createdAt: at, updatedAt: at }),
  );
  console.log(`${RACERS} referrals race for ${BEDS} ICU bed${BEDS > 1 ? 's' : ''} at ${HOSP} — ${viaApi ? 'through API Gateway + Lambda' : 'directly against DynamoDB'}`);

  // 3. GO: everyone at once
  const call = viaApi ? client(out, await login(out, 'control'), true) : null; // manual hold = control-room override
  const t0 = performance.now();
  const results = await Promise.all(
    ids.map(async (id) => {
      const s = performance.now();
      try {
        if (call) {
          const r = await call('POST', `/referrals/${id}/hold`, { hospitalId: HOSP, attempt: 1 });
          return { id, ms: performance.now() - s, won: r.data.won === true, noBed: r.data.reason === 'NO_BED', err: r.status !== 200 ? `${r.status} ${r.data.code}` : null };
        }
        const r = await placeHold(id, 1, HOSP, 'ICU', 'race');
        return { id, ms: performance.now() - s, won: r.won, noBed: !r.won && r.reason === 'NO_BED', err: null };
      } catch (e) {
        return { id, ms: performance.now() - s, won: false, noBed: false, err: (e as Error).name };
      }
    }),
  );
  const wall = performance.now() - t0;

  // 4. verify against the database, not the responses
  const cap = (await ddb.send(new GetCommand({ TableName: TABLE, Key: key.cap(HOSP, 'ICU'), ConsistentRead: true }))).Item!;
  const holds = await pool(ids, 50, async (id) => (await ddb.send(new GetCommand({ TableName: TABLE, Key: key.hold(id), ConsistentRead: true }))).Item);
  const activeHolds = holds.filter((h) => h?.status === 'ACTIVE').length;
  const won = results.filter((r) => r.won).length;
  const noBed = results.filter((r) => r.noBed).length;
  const errors = results.filter((r) => r.err);

  const invariant = cap.total === cap.occupied + cap.held + cap.available && cap.available >= 0;
  const pass = won === BEDS && activeHolds === BEDS && cap.held === BEDS && cap.available === 0 && invariant && errors.length === 0;

  console.log(`  winners           ${won}   (expected ${BEDS})`);
  console.log(`  told NO_BED       ${noBed}`);
  console.log(`  errors            ${errors.length}${errors.length ? '  ' + [...new Set(errors.map((e) => e.err))].join(', ') : ''}`);
  console.log(`  active holds (db) ${activeHolds}`);
  console.log(`  ward counters     total ${cap.total} = occupied ${cap.occupied} + held ${cap.held} + available ${cap.available}  ${invariant ? '✓' : '✗'}`);
  console.log(`  double bookings   ${Math.max(0, activeHolds - BEDS, cap.held - BEDS)}`);
  console.log(`  latency           p50 ${pct(results.map((r) => r.ms), 50).toFixed(0)} ms · p99 ${pct(results.map((r) => r.ms), 99).toFixed(0)} ms · all done in ${(wall / 1000).toFixed(1)} s`);
  console.log(pass ? '\n✅ PASS — exactly one winner per bed, 0 double bookings' : '\n❌ FAIL');

  // 5. clean up everything this run created
  const keys: { PK: string; SK: string }[] = [key.hosp(HOSP), key.cap(HOSP, 'ICU')];
  await pool(ids, 25, async (id) => {
    keys.push(key.hold(id));
    const rows = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `REF#${id}` }, ProjectionExpression: 'PK, SK' }));
    for (const r of rows.Items ?? []) keys.push({ PK: r.PK, SK: r.SK });
  });
  for (let i = 0; i < keys.length; i += 25) {
    let RequestItems: any = { [TABLE]: keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })) };
    while (RequestItems && Object.keys(RequestItems).length) {
      RequestItems = (await ddb.send(new BatchWriteCommand({ RequestItems }))).UnprocessedItems;
    }
  }
  console.log(`(cleaned up ${keys.length} rows)`);
  process.exit(pass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
