// Proves the Cedar policies in Verified Permissions decide exactly like the unit-tested mirror,
// for every role x action x resource combination. Run: npm run avp-check
import { stackOutputs } from './stack';

async function main() {
  await stackOutputs();
  if (!process.env.POLICY_STORE_ID) throw new Error('PolicyStoreId output missing: deploy first');
  const { isAllowed, avpDecision } = await import('../src/lib/authz');
  type A = Parameters<typeof isAllowed>[1];
  const users = [
    { username: 'control', roles: ['ControlRoom'], hospitalId: null },
    { username: 'doctor.a', roles: ['Doctor'], hospitalId: 'A' },
    { username: 'doctor.b', roles: ['Doctor'], hospitalId: 'B' },
    { username: 'desk.a', roles: ['HospitalDesk'], hospitalId: 'A' },
    { username: 'desk.c', roles: ['HospitalDesk'], hospitalId: 'C' },
    { username: 'desk.d', roles: ['HospitalDesk'], hospitalId: 'D' },
    { username: 'crew.01', roles: ['Crew'], hospitalId: null },
    { username: 'nobody', roles: [], hospitalId: null },
    { username: 'deskless', roles: ['HospitalDesk'], hospitalId: null },
  ] as any[];
  const actions: A[] = ['ReadCapacity', 'UpdateCapacity', 'CreateReferral', 'Match', 'ReadReferral', 'ListAllReferrals', 'PlaceHold', 'RespondToOffer', 'ReleaseHold', 'Handover'];
  const ref = (from: string, to?: string) => ({ id: `R-${from}${to ?? 'X'}`, fromHospitalId: from, toHospitalId: to }) as any;
  const resources = [{}, { hospitalId: 'A' }, { hospitalId: 'C' }, { referral: ref('A', 'C') }, { referral: ref('A') }, { referral: ref('B', 'D') }, { referral: ref('D', 'A') }, { referral: ref('C', 'C') }];
  const cases = users.flatMap((u) => actions.flatMap((a) => resources.map((r) => ({ u, a, r }))));
  let agree = 0, allow = 0;
  const diffs: string[] = [];
  for (let i = 0; i < cases.length; i += 20) {
    await Promise.all(cases.slice(i, i + 20).map(async ({ u, a, r }) => {
      const local = isAllowed(u, a, r);
      const remote = await avpDecision(u, a, r);
      if (remote === null) throw new Error('AVP unreachable');
      if (remote === local) agree++;
      else diffs.push(`${u.username} ${a} ${JSON.stringify(r)}: AVP=${remote} mirror=${local}`);
      if (remote) allow++;
    }));
  }
  console.log(`${agree}/${cases.length} decisions agree (${allow} allow, ${cases.length - allow} deny)`);
  for (const d of diffs.slice(0, 20)) console.log('  ✗ ' + d);
  process.exit(diffs.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
