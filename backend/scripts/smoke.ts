// End-to-end checks against the deployed API, driving the saga like real users would.
//   npm run smoke               happy path, decline cascade, escalation, cancel, guards (~1 min)
//   npm run smoke -- --timeout  also waits out a full offer window to test auto-release (~4 min)
// Re-run `npm run seed` afterwards to reset the district.
import { client, login } from './api';
import { stackOutputs } from './stack';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? '✅' : '❌'} ${name}${!ok && detail !== undefined ? ' → ' + JSON.stringify(detail).slice(0, 400) : ''}`);
  if (!ok) failures++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const out = await stackOutputs();
  const as = async (u: string) => client(out, await login(out, u), true);
  const [doctor, control, deskC, deskD, deskE] = await Promise.all(['doctor.a', 'control', 'desk.c', 'desk.d', 'desk.e'].map(as));
  const desks: Record<string, Awaited<ReturnType<typeof as>>> = { C: deskC, D: deskD, E: deskE };
  for (const h of ['B', 'F', 'G', 'H']) desks[h] = await as(`desk.${h.toLowerCase()}`);
  const alertsFor = async (pred: (a: any) => boolean, label: string, ms = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = (await control('GET', '/alerts')).data.alerts?.find(pred);
      if (hit) return hit;
      await sleep(1000);
    }
    check(`${label} (no alert after ${ms / 1000}s)`, false);
    return null;
  };

  /** Poll a referral until pred holds (the saga runs asynchronously). */
  async function waitFor(id: string, pred: (r: any) => boolean, label: string, ms = 30_000) {
    const t0 = Date.now();
    let last: any;
    while (Date.now() - t0 < ms) {
      last = (await control('GET', `/referrals/${id}`)).data;
      if (last?.referral && pred(last.referral)) return last;
      await sleep(800);
    }
    check(`${label} (timed out after ${ms / 1000}s)`, false, last?.referral);
    return last;
  }
  const cap = async (h: string, w: string) => (await control('GET', `/hospitals/${h}`)).data.hospital.capacity[w];
  const refer = (body: any) => doctor('POST', '/referrals', { priority: 'P2', patient: { label: 'smoke test' }, ...body });

  // ---- 1. happy path: saga holds the doctor's pick, desk accepts, patient handed over
  const picuBefore = await cap('C', 'PICU');
  const r1 = await refer({ priority: 'P1', needs: { ward: 'PICU', equipment: ['VENT'], department: 'PULMO' }, preferredHospitalId: 'C',
    patient: { label: 'Child, 4 y', ageYears: 4, spo2: 84, rr: 48 } });
  check('doctor creates referral → saga starts', r1.status === 200, r1.data);
  const id1 = r1.data.referral.id;
  let d = await waitFor(id1, (r) => r.state === 'SOFT_HOLD', 'saga holds a bed by itself');
  check('…at the hospital the doctor picked (C)', d.referral.toHospitalId === 'C', d.referral);
  const picuHeld = await cap('C', 'PICU');
  check('C PICU: available −1, held +1', picuHeld.available === picuBefore.available - 1 && picuHeld.held === picuBefore.held + 1, { picuBefore, picuHeld });

  check('another desk cannot accept (403)', (await deskD('POST', `/referrals/${id1}/accept`)).status === 403);
  check('doctor cannot place a manual hold (403, control-room override only)',
    (await doctor('POST', `/referrals/${id1}/hold`, { hospitalId: 'E', attempt: 9 })).status === 403);
  const acc = await deskC('POST', `/referrals/${id1}/accept`);
  check('desk C accepts → CONFIRMED', acc.data.referral?.state === 'CONFIRMED', acc.data);
  const again = await deskC('POST', `/referrals/${id1}/accept`);
  check('accepting twice is refused (offer closed)', again.status === 409, again.data);

  // ---- 1b. dispatch + crew: saga sends the nearest unit (ALS for P1), crew drives the states
  d = await waitFor(id1, (r) => r.state === 'DISPATCHED', 'saga dispatches an ambulance after accept');
  const unitId = d.referral.ambulanceId;
  check(`unit ${unitId} assigned with road ETAs (${d.referral.etaSource})`, !!unitId && !!d.referral.etaArrivalAt && !!d.referral.etaPickupAt, d.referral);
  const units = (await control('GET', '/ambulances')).data.ambulances;
  const unit = units.find((u: any) => u.id === unitId);
  check('P1 gets an ALS unit, now marked to_pickup', unit?.unitType === 'ALS' && unit?.status === 'to_pickup' && unit?.refId === id1, unit);
  const crew = await as(`crew.${unitId}`);
  const otherCrew = await as(unitId === '01' ? 'crew.02' : 'crew.01');
  const me = await crew('GET', '/crew/me');
  check('crew sees the job: patient, pickup A, destination C', me.data.referral?.id === id1 && me.data.from?.id === 'A' && me.data.to?.id === 'C', me.data);
  check('another crew has no access to this transfer', (await otherCrew('GET', '/crew/me')).data.referral?.id !== id1);
  check('crew cannot skip straight to ARRIVED', (await crew('POST', '/crew/status', { to: 'ARRIVED' })).status === 409);
  const pu = await crew('POST', '/crew/status', { to: 'PICKED_UP' });
  check('crew: PICKED_UP', pu.data.referral?.state === 'PICKED_UP', pu.data);
  const loc = await crew('POST', '/crew/location', { lat: 28.698, lng: 77.13 });
  check('GPS update accepted', loc.status === 200, loc.data);
  check('crew: IN_TRANSIT', (await crew('POST', '/crew/status', { to: 'IN_TRANSIT' })).data.referral?.state === 'IN_TRANSIT');
  check('crew: ARRIVED', (await crew('POST', '/crew/status', { to: 'ARRIVED' })).data.referral?.state === 'ARRIVED');

  const ho = await deskC('POST', `/referrals/${id1}/handover`);
  check('handover → HANDED_OVER, bed occupied', ho.data.referral?.state === 'HANDED_OVER', ho.data);
  const picuAfter = await cap('C', 'PICU');
  check('C PICU: held back to before, occupied +1', picuAfter.held === picuBefore.held && picuAfter.occupied === picuBefore.occupied + 1, { picuBefore, picuAfter });
  const freed = (await control('GET', '/ambulances')).data.ambulances.find((u: any) => u.id === unitId);
  check('after handover the unit is free again', freed?.status === 'free' && !freed?.refId, freed);

  // ---- 2. decline cascade: first hospital declines, saga offers the next one, never the decliner again
  const r2 = await refer({ needs: { ward: 'ICU', equipment: [] }, preferredHospitalId: 'D' });
  const id2 = r2.data.referral.id;
  d = await waitFor(id2, (r) => r.state === 'SOFT_HOLD', 'saga offers to D');
  const first = d.referral.toHospitalId;
  check('first offer goes to the picked hospital D', first === 'D', d.referral);
  const icuD = await cap('D', 'ICU');
  const dec = await desks[first]('POST', `/referrals/${id2}/decline`);
  check('D declines → bed returned at once', dec.status === 200 && (await cap('D', 'ICU')).held === icuD.held - 1, dec.data);
  d = await waitFor(id2, (r) => r.state === 'SOFT_HOLD' && r.toHospitalId !== first, 'saga cascades to the next hospital');
  check(`…next offer is ${d.referral.toHospitalId}, and D is excluded`, (d.referral.excluded ?? []).includes('D'), d.referral);
  const cancel2 = await doctor('POST', `/referrals/${id2}/cancel`);
  check('doctor cancels → CANCELLED and the held bed is released', cancel2.data.referral?.state === 'CANCELLED' && cancel2.data.hold?.status === 'RELEASED', cancel2.data);

  // ---- 3. escalation: nobody has an ECMO machine
  const r3 = await refer({ needs: { ward: 'ICU', equipment: ['ECMO'] } });
  const id3 = r3.data.referral.id;
  await waitFor(id3, (r) => r.state === 'ESCALATED', 'no candidate → ESCALATED to the control room');
  const esc = await alertsFor((a) => a.kind === 'ESCALATED' && a.refId === id3, 'escalation raises a red alert');
  if (esc) check(`escalation alert on the board: "${esc.title}"`, esc.severity === 'red');
  const cancel3 = await control('POST', `/referrals/${id3}/cancel`);
  check('control room cancels the escalated referral', cancel3.data.referral?.state === 'CANCELLED', cancel3.data);

  // ---- 3b. over-commit: a walk-in takes the bed held for an accepted transfer -> reroute, same ambulance
  const r4 = await refer({ priority: 'P2', needs: { ward: 'ICU', equipment: [] }, preferredHospitalId: 'C', patient: { label: 'Man, 60 y, pneumonia' } });
  const id4 = r4.data.referral.id;
  await waitFor(id4, (r) => r.state === 'SOFT_HOLD' && r.toHospitalId === 'C', 'offer to C for the over-commit test');
  await deskC('POST', `/referrals/${id4}/accept`);
  d = await waitFor(id4, (r) => r.state === 'DISPATCHED', 'dispatched before the walk-in');
  const unit4 = d.referral.ambulanceId;
  const icuC = await cap('C', 'ICU');
  if (icuC.available > 0) await deskC('POST', '/hospitals/C/capacity', { ward: 'ICU', occupiedDelta: icuC.available });
  const refused = await deskC('POST', '/hospitals/C/capacity', { ward: 'ICU', occupiedDelta: 1 });
  check('walk-in without force is refused (OVER_COMMIT)', refused.data.code === 'OVER_COMMIT', refused.data);
  const forced = await deskC('POST', '/hospitals/C/capacity', { ward: 'ICU', occupiedDelta: 1, force: true });
  check(`walk-in admitted anyway; ${id4} is the one bumped`, forced.status === 200 && forced.data.bumped?.id === id4, forced.data);
  const icuAfter = await cap('C', 'ICU');
  check('C ICU: held bed became the walk-in\'s (held −1, occupied +1, still 0 free)',
    icuAfter.held === icuC.held - 1 && icuAfter.occupied === icuC.occupied + icuC.available + 1 && icuAfter.available === 0, { icuC, icuAfter });
  d = await waitFor(id4, (r) => r.state === 'SOFT_HOLD' && r.toHospitalId !== 'C', 'reroute: saga offers another hospital');
  const newH = d.referral.toHospitalId;
  check(`rerouted to ${newH}, C excluded, unit ${unit4} kept`, (d.referral.excluded ?? []).includes('C') && d.referral.ambulanceId === unit4, d.referral);
  await desks[newH]('POST', `/referrals/${id4}/accept`);
  d = await waitFor(id4, (r) => r.state === 'DISPATCHED' && r.toHospitalId === newH, 'new hospital accepts → same ambulance resumes to it');
  check('no second ambulance was dispatched', d.referral.ambulanceId === unit4, d.referral);
  const bumpAlert = await alertsFor((a) => a.kind === 'OVER_COMMIT' && a.refId === id4, 'over-commit raises an alert');
  if (bumpAlert) check(`over-commit alert: "${bumpAlert.title}"`, true);
  await doctor('POST', `/referrals/${id4}/cancel`);
  await deskC('POST', '/hospitals/C/capacity', { ward: 'ICU', occupiedDelta: -(icuC.available + 1) });

  // ---- 3c. oxygen alert
  const deskF = desks.F;
  await deskF('POST', '/hospitals/F/resources', { o2Hours: 3 });
  const o2 = await alertsFor((a) => a.kind === 'OXYGEN' && a.hospitalId === 'F', 'oxygen < 4 h raises an alert');
  if (o2) check(`oxygen alert: "${o2.title}"`, o2.severity === 'red');
  await deskF('POST', '/hospitals/F/resources', { o2Hours: 5 });
  const ack = o2 && (await control('POST', `/alerts/${o2.id}/ack`));
  check('control room acknowledges the alert', !!ack && ack.status === 200);
  check('a desk cannot acknowledge alerts (403)', (await deskF('POST', `/alerts/${o2?.id}/ack`)).status === 403);

  // ---- 4. guards
  const free = (await cap('C', 'PICU')).available;
  if (free > 0) await deskC('POST', '/hospitals/C/capacity', { ward: 'PICU', occupiedDelta: free });
  const over = await deskC('POST', '/hospitals/C/capacity', { ward: 'PICU', occupiedDelta: 1 });
  check('admitting into a full ward is refused (OVER_COMMIT)', over.status === 409 && over.data.code === 'OVER_COMMIT', over.data);
  if (free > 0) await deskC('POST', '/hospitals/C/capacity', { ward: 'PICU', occupiedDelta: -free });
  check("a desk cannot edit another hospital's capacity (403)", (await deskC('POST', '/hospitals/A/capacity', { ward: 'ICU', occupiedDelta: -1 })).status === 403);
  check('invalid input is rejected (400)', (await doctor('POST', '/referrals', { priority: 'P9' })).status === 400);

  // ---- 5. optional: nobody answers, the offer expires and the saga moves on by itself
  if (process.argv.includes('--timeout')) {
    const r5 = await refer({ needs: { ward: 'HDU', equipment: [] }, preferredHospitalId: 'E' });
    const id5 = r5.data.referral.id;
    d = await waitFor(id5, (r) => r.state === 'SOFT_HOLD', 'offer to E');
    const secs = Number(process.env.OFFER_SECONDS ?? 180);
    console.log(`   waiting ${secs}s for the offer to expire…`);
    d = await waitFor(id5, (r) => r.state === 'SOFT_HOLD' && r.toHospitalId !== 'E', 'after timeout, saga offers the next hospital', (secs + 60) * 1000);
    check('E excluded after not answering', (d.referral.excluded ?? []).includes('E'), d.referral);
    await doctor('POST', `/referrals/${id5}/cancel`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
