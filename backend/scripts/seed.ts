// Seeds a fictional North Delhi district: 8 hospitals, 10 ambulances, one login per role.
// Re-running resets the demo: all referrals and holds are deleted and counters go back to these numbers.
//   npm run seed      (first run generates a demo password into backend/.env, which is gitignored)
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { BatchWriteCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { ListExecutionsCommand, SFNClient, StopExecutionCommand } from '@aws-sdk/client-sfn';
import { appendFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { stackOutputs } from './stack';

type Ward = 'ICU' | 'PICU' | 'HDU' | 'GEN' | 'ISO';
interface Seed {
  id: string;
  name: string;
  short: string;
  tier: string;
  lat: number;
  lng: number;
  o2Hours: number;
  avgAcceptSec: number;
  wards: Partial<Record<Ward, [total: number, occupied: number]>>;
  depts: Record<string, boolean>; // on duty now?
  equip: Record<string, [working: number, total: number]>;
}

const DEPT_NAMES: Record<string, string> = { PULMO: 'Pulmonology', PEDS: 'Paediatrics', ANES: 'Anaesthesia' };
const EQUIP_NAMES: Record<string, string> = { VENT: 'Ventilator', BIPAP: 'BiPAP', HFNC: 'High-flow O₂' };

// Story from the approach doc: A is full and refers out, B's ventilator is down,
// C is the best match, D is close but nearly full, E is far with space.
const HOSPITALS: Seed[] = [
  { id: 'A', name: 'Civil Hospital A', short: 'CH-A', tier: 'CH', lat: 28.7041, lng: 77.1025, o2Hours: 7, avgAcceptSec: 95,
    wards: { ICU: [8, 8], PICU: [2, 2], HDU: [10, 9], GEN: [60, 55], ISO: [6, 5] },
    depts: { PULMO: false, PEDS: true, ANES: true }, equip: { VENT: [4, 4], BIPAP: [3, 4], HFNC: [2, 2] } },
  { id: 'B', name: 'District Hospital B', short: 'DH-B', tier: 'DH', lat: 28.7360, lng: 77.1170, o2Hours: 14, avgAcceptSec: 70,
    wards: { ICU: [12, 10], PICU: [4, 1], HDU: [12, 10], GEN: [90, 80], ISO: [8, 6] },
    depts: { PULMO: true, PEDS: true, ANES: true }, equip: { VENT: [0, 3], BIPAP: [4, 4], HFNC: [3, 3] } },
  { id: 'C', name: 'District Hospital C', short: 'DH-C', tier: 'DH', lat: 28.6920, lng: 77.1520, o2Hours: 9, avgAcceptSec: 45,
    wards: { ICU: [14, 11], PICU: [4, 2], HDU: [12, 9], GEN: [100, 84], ISO: [10, 7] },
    depts: { PULMO: true, PEDS: true, ANES: true }, equip: { VENT: [3, 5], BIPAP: [5, 6], HFNC: [4, 4] } },
  { id: 'D', name: 'Civil Hospital D', short: 'CH-D', tier: 'CH', lat: 28.7280, lng: 77.1640, o2Hours: 6, avgAcceptSec: 140,
    wards: { ICU: [8, 7], PICU: [2, 1], HDU: [8, 7], GEN: [50, 46], ISO: [4, 4] },
    depts: { PULMO: true, PEDS: true, ANES: true }, equip: { VENT: [2, 2], BIPAP: [2, 3], HFNC: [1, 2] } },
  { id: 'E', name: 'Medical College E', short: 'MC-E', tier: 'MC', lat: 28.6650, lng: 77.2150, o2Hours: 30, avgAcceptSec: 110,
    wards: { ICU: [30, 24], PICU: [8, 4], HDU: [24, 18], GEN: [300, 250], ISO: [20, 12] },
    depts: { PULMO: true, PEDS: true, ANES: true }, equip: { VENT: [12, 14], BIPAP: [10, 10], HFNC: [8, 8] } },
  { id: 'F', name: 'Community Health Centre F', short: 'CHC-F', tier: 'CHC', lat: 28.7600, lng: 77.0700, o2Hours: 5, avgAcceptSec: 160,
    wards: { GEN: [30, 26], ISO: [2, 1] },
    depts: { PEDS: true }, equip: { HFNC: [1, 1] } },
  { id: 'G', name: "Children's Hospital G", short: 'CHL-G', tier: 'SPL', lat: 28.6800, lng: 77.1900, o2Hours: 18, avgAcceptSec: 60,
    wards: { PICU: [6, 6], HDU: [8, 7], GEN: [40, 36] },
    depts: { PULMO: true, PEDS: true, ANES: true }, equip: { VENT: [5, 6], BIPAP: [4, 4], HFNC: [6, 6] } },
  { id: 'H', name: 'Chest & TB Hospital H', short: 'TB-H', tier: 'SPL', lat: 28.7150, lng: 77.2000, o2Hours: 20, avgAcceptSec: 80,
    wards: { ICU: [10, 8], HDU: [10, 8], GEN: [80, 70], ISO: [16, 12] },
    depts: { PULMO: true, ANES: true }, equip: { VENT: [6, 6], BIPAP: [6, 6], HFNC: [4, 5] } },
];

const AMBULANCES = Array.from({ length: 10 }, (_, i) => {
  const base = HOSPITALS[i % HOSPITALS.length];
  return {
    id: String(i + 1).padStart(2, '0'),
    unitType: i % 3 === 0 ? 'ALS' : 'BLS',
    lat: +(base.lat + (Math.random() - 0.5) * 0.02).toFixed(5),
    lng: +(base.lng + (Math.random() - 0.5) * 0.02).toFixed(5),
    baseHospitalId: base.id,
  };
});

async function main() {
  const out = await stackOutputs();
  const { ddb, TABLE, gsi, key } = await import('../src/lib/ddb');
  const district = process.env.DISTRICT ?? 'north';
  const now = new Date();
  const at = now.toISOString();
  const onDutyUntil = new Date(now.getTime() + 14 * 3600 * 1000).toISOString();

  // 0. stop sagas still running for referrals we are about to delete
  const sfn = new SFNClient({ region: out.Region });
  let stopped = 0;
  let nextToken: string | undefined;
  do {
    const page = await sfn.send(new ListExecutionsCommand({ stateMachineArn: out.SagaArn, statusFilter: 'RUNNING', nextToken }));
    for (const e of page.executions ?? []) {
      await sfn.send(new StopExecutionCommand({ executionArn: e.executionArn, cause: 'demo reset (seed)' }));
      stopped++;
    }
    nextToken = page.nextToken;
  } while (nextToken);

  // 1. wipe referrals, holds and their events (a reset must never leave holds without counters)
  const doomed: { PK: string; SK: string }[] = [];
  let ExclusiveStartKey: Record<string, any> | undefined;
  do {
    const page = await ddb.send(new ScanCommand({ TableName: TABLE, ProjectionExpression: 'PK, SK', ExclusiveStartKey }));
    for (const it of page.Items ?? []) {
      if (/^(REF|HOLD|HOSP|AMB|ALERT|ALERTKEY|FCST|SNAP)#/.test(it.PK)) doomed.push({ PK: it.PK, SK: it.SK });
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  await batch(ddb, TABLE, doomed.map((Key) => ({ DeleteRequest: { Key } })));

  // 2. hospitals
  const items: Record<string, any>[] = [];
  const hg = (pk: string, sk: string) => ({ GSI1PK: gsi.districtHospitals(district), GSI1SK: `${pk}#${sk}` });
  for (const h of HOSPITALS) {
    const m = key.hosp(h.id);
    items.push({ ...m, ...hg(m.PK, m.SK), type: 'HOSP', id: h.id, name: h.name, short: h.short, tier: h.tier,
      lat: h.lat, lng: h.lng, o2Hours: h.o2Hours, avgAcceptSec: h.avgAcceptSec, district, updatedAt: at });
    for (const [ward, [total, occupied]] of Object.entries(h.wards)) {
      const k = key.cap(h.id, ward);
      items.push({ ...k, ...hg(k.PK, k.SK), type: 'CAP', ward, total, occupied, held: 0, available: total - occupied, ver: 1, updatedAt: at });
    }
    for (const [code, onDuty] of Object.entries(h.depts)) {
      const k = key.dept(h.id, code);
      items.push({ ...k, ...hg(k.PK, k.SK), type: 'DEPT', code, name: DEPT_NAMES[code], onDutyUntil: onDuty ? onDutyUntil : null, updatedAt: at });
    }
    for (const [code, [working, total]] of Object.entries(h.equip)) {
      const k = key.equip(h.id, code);
      items.push({ ...k, ...hg(k.PK, k.SK), type: 'EQUIP', code, name: EQUIP_NAMES[code], working, total, updatedAt: at });
    }
  }
  // 3. ambulances (GSI2 = free ambulances)
  for (const a of AMBULANCES) {
    items.push({ ...key.amb(a.id), type: 'AMB', ...a, status: 'free', crew: `crew.${a.id}`,
      GSI1PK: `DISTAMB#${district}`, GSI1SK: `AMB#${a.id}`, // district list (control map, crew lookup)
      GSI2PK: gsi.ambulanceStatus('free'), GSI2SK: `AMB#${a.id}`, updatedAt: at }); // sparse: free units only
  }
  await batch(ddb, TABLE, items.map((Item) => ({ PutRequest: { Item } })));

  // 4. logins: one per role, plus a desk login per hospital
  let password = process.env.SEED_PASSWORD;
  if (!password) {
    // Meets the pool policy: upper, lower, digit, 8+ chars.
    password = 'Ss1-' + randomBytes(9).toString('base64url');
    appendFileSync(resolve(import.meta.dirname, '../.env'), `SEED_PASSWORD=${password}\n`);
    console.log('Generated a new demo password and saved it to backend/.env (gitignored).');
  }
  const users: [username: string, group: string, hospitalId?: string][] = [
    ['control', 'ControlRoom'],
    ['doctor.a', 'Doctor', 'A'],
    ['doctor.b', 'Doctor', 'B'],
    ...HOSPITALS.map((h) => [`desk.${h.id.toLowerCase()}`, 'HospitalDesk', h.id] as [string, string, string]),
    ...AMBULANCES.map((a) => [`crew.${a.id}`, 'Crew'] as [string, string]),
  ];
  const cognito = new CognitoIdentityProviderClient({ region: out.Region });
  for (const [username, group, hospitalId] of users) {
    try {
      await cognito.send(new AdminCreateUserCommand({
        UserPoolId: out.UserPoolId,
        Username: username,
        MessageAction: 'SUPPRESS',
        UserAttributes: hospitalId ? [{ Name: 'custom:hospitalId', Value: hospitalId }] : [],
      }));
    } catch (err) {
      if ((err as Error).name !== 'UsernameExistsException') throw err;
    }
    await cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: out.UserPoolId, Username: username, Password: password, Permanent: true }));
    await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: out.UserPoolId, Username: username, GroupName: group }));
  }

  // 5. frontend config from the stack (no copy-pasting IDs)
  const env = [
    `VITE_API_URL=${out.ApiUrl}`,
    `VITE_REGION=${out.Region}`,
    `VITE_USER_POOL_ID=${out.UserPoolId}`,
    `VITE_USER_POOL_CLIENT_ID=${out.UserPoolClientId}`,
    `VITE_EVENTS_HTTP=${out.EventsHttp}`,
    `VITE_EVENTS_REALTIME=${out.EventsRealtime}`,
  ].join('\n');
  writeFileSync(resolve(import.meta.dirname, '../../frontend/.env.local'), env + '\n');

  console.log(`Stopped ${stopped} running saga(s). Removed ${doomed.length} old rows, wrote ${items.length} rows: ${HOSPITALS.length} hospitals, ${AMBULANCES.length} ambulances.`);
  console.log('Logins (password is SEED_PASSWORD in backend/.env):');
  for (const [u, g, h] of users) console.log(`  ${u.padEnd(10)} ${g}${h ? ` · hospital ${h}` : ''}`);
  console.log('Frontend config written to frontend/.env.local');
}

async function batch(ddb: any, TableName: string, reqs: any[]) {
  for (let i = 0; i < reqs.length; i += 25) {
    let RequestItems: any = { [TableName]: reqs.slice(i, i + 25) };
    for (let tries = 0; RequestItems && Object.keys(RequestItems).length; tries++) {
      const res = await ddb.send(new BatchWriteCommand({ RequestItems }));
      RequestItems = res.UnprocessedItems;
      if (tries > 8) throw new Error('BatchWrite kept returning unprocessed items');
      if (RequestItems && Object.keys(RequestItems).length) await new Promise((r) => setTimeout(r, 100 * 2 ** tries));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
