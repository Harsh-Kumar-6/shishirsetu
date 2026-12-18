// End-to-end check against the deployed API: refer -> match -> hold -> accept -> handover,
// plus the permission and over-commit guards. Leaves the district as it found it except for
// one handed-over patient (re-run `npm run seed` to reset).
import { client, login } from './api';
import { stackOutputs } from './stack';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '✅' : '❌'} ${name}${!ok && detail !== undefined ? ' → ' + JSON.stringify(detail) : ''}`);
  if (!ok) failures++;
}

async function main() {
  const out = await stackOutputs();
  const doctor = client(out, await login(out, 'doctor.a'));
  const control = client(out, await login(out, 'control'));

  const snap = await doctor('GET', '/hospitals');
  check('doctor can read district capacity', snap.status === 200 && snap.data.hospitals.length === 8, snap);

  const needs = { ward: 'PICU', equipment: ['VENT'], department: 'PULMO' };
  const m = await doctor('POST', '/match', { needs });
  const top = m.data.candidates?.[0];
  check('matcher ranks candidates', m.status === 200 && !!top, m.data);
  console.log('   ranked:', m.data.candidates.map((c: any) => `${c.hospitalId} ${c.score} (${c.why})`).join(' | '));
  console.log('   filtered:', m.data.rejected.map((r: any) => `${r.hospitalId}: ${r.reason}`).join(' | '));

  const created = await doctor('POST', '/referrals', {
    priority: 'P1',
    needs,
    patient: { label: 'Child, 4 y', ageYears: 4, spo2: 84, rr: 48, notes: 'chest indrawing' },
  });
  const id = created.data.referral?.id;
  check('doctor creates referral (state MATCHING)', created.status === 200 && created.data.referral.state === 'MATCHING', created.data);

  const desk = client(out, await login(out, `desk.${top.hospitalId.toLowerCase()}`));
  const otherDesk = client(out, await login(out, top.hospitalId === 'E' ? 'desk.c' : 'desk.e'));

  const before = (await control('GET', `/hospitals/${top.hospitalId}`)).data.hospital.capacity.PICU;
  const h1 = await doctor('POST', `/referrals/${id}/hold`, { hospitalId: top.hospitalId, attempt: 1 });
  check(`hold won at ${top.hospitalId}`, h1.status === 200 && h1.data.won === true, h1.data);
  const h2 = await doctor('POST', `/referrals/${id}/hold`, { hospitalId: top.hospitalId, attempt: 1 });
  check('retrying the same hold is a no-op (idempotent replay)', h2.data.won === true && h2.data.replay === true, h2.data);
  const after = (await control('GET', `/hospitals/${top.hospitalId}`)).data.hospital.capacity.PICU;
  check('counters: available -1, held +1, invariant holds',
    after.available === before.available - 1 && after.held === before.held + 1 &&
      after.total === after.occupied + after.held + after.available, { before, after });

  const wrong = await otherDesk('POST', `/referrals/${id}/accept`);
  check('another hospital cannot accept the offer (403)', wrong.status === 403, wrong);
  const edit = await desk('POST', '/hospitals/A/capacity', { ward: 'ICU', occupiedDelta: -1 });
  check("a desk cannot edit another hospital's capacity (403)", edit.status === 403, edit);

  const acc = await desk('POST', `/referrals/${id}/accept`);
  check('receiving desk accepts → CONFIRMED', acc.data.referral?.state === 'CONFIRMED', acc.data);
  const ho = await desk('POST', `/referrals/${id}/handover`);
  check('handover → HANDED_OVER', ho.data.referral?.state === 'HANDED_OVER', ho.data);
  const done = (await control('GET', `/hospitals/${top.hospitalId}`)).data.hospital.capacity.PICU;
  check('counters: held -1, occupied +1', done.held === before.held && done.occupied === before.occupied + 1, { before, done });
  console.log('   history:', ho.data.events.map((e: any) => `${e.from ?? '∅'}→${e.to}`).join(', '));

  // Walk-in over-commit guard: fill every free bed, then one more must be refused.
  const free = done.available;
  if (free > 0) await desk('POST', `/hospitals/${top.hospitalId}/capacity`, { ward: 'PICU', occupiedDelta: free });
  const over = await desk('POST', `/hospitals/${top.hospitalId}/capacity`, { ward: 'PICU', occupiedDelta: 1 });
  check('admitting into a full ward is refused (OVER_COMMIT)', over.status === 409 && over.data.code === 'OVER_COMMIT', over.data);
  if (free > 0) await desk('POST', `/hospitals/${top.hospitalId}/capacity`, { ward: 'PICU', occupiedDelta: -free });

  const bad = await doctor('POST', '/referrals', { priority: 'P9', needs, patient: { label: '' } });
  check('invalid input is rejected (400)', bad.status === 400, bad.data);

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
