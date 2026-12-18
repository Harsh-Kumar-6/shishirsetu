// Demo helper: plays the ambulance crew for a dispatched transfer.
//   npm run drive -- R-XXXX-XXXX [--speed 10]
// Moves the unit to the pickup, marks Picked up / In transit, drives to the destination, marks Arrived.
// --speed N = N× real time (default 20: a 20-minute drive takes 1 minute).
import { client, login } from './api';
import { stackOutputs } from './stack';

const refId = process.argv[2];
const speedArg = process.argv.indexOf('--speed');
const SPEED = speedArg > 0 ? Number(process.argv[speedArg + 1]) : 20;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!refId?.startsWith('R-')) throw new Error('usage: npm run drive -- R-XXXX-XXXX [--speed 20]');
  const out = await stackOutputs();
  const control = client(out, await login(out, 'control'), true);
  const { referral } = (await control('GET', `/referrals/${refId}`)).data;
  if (!referral?.ambulanceId) throw new Error(`${refId} has no ambulance yet (state ${referral?.state})`);
  const crew = client(out, await login(out, `crew.${referral.ambulanceId}`), true);
  const job = (await crew('GET', '/crew/me')).data;
  console.log(`unit ${job.ambulance.id} · ${job.from.name} → ${job.to.name} · ${SPEED}× speed`);

  async function driveTo(target: { lat: number; lng: number }, minutes: number) {
    const start = (await crew('GET', '/crew/me')).data.ambulance;
    const steps = Math.max(6, Math.round(minutes));
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      await crew('POST', '/crew/location', { lat: start.lat + (target.lat - start.lat) * f, lng: start.lng + (target.lng - start.lng) * f });
      process.stdout.write('.');
      await sleep(((minutes * 60_000) / steps) / SPEED);
    }
    process.stdout.write('\n');
  }
  const minsUntil = (iso?: string) => (iso ? Math.max(2, (new Date(iso).getTime() - Date.now()) / 60_000) : 10);

  if (job.referral.state === 'DISPATCHED') {
    await driveTo(job.from, minsUntil(job.referral.etaPickupAt));
    console.log('picked up:', (await crew('POST', '/crew/status', { to: 'PICKED_UP' })).data.referral?.state);
    await sleep(3000);
  }
  if (['PICKED_UP', 'DISPATCHED'].includes((await crew('GET', '/crew/me')).data.referral.state)) {
    console.log('in transit:', (await crew('POST', '/crew/status', { to: 'IN_TRANSIT' })).data.referral?.state);
  }
  const now = (await crew('GET', '/crew/me')).data.referral;
  await driveTo(job.to, minsUntil(now.etaArrivalAt));
  console.log('arrived:', (await crew('POST', '/crew/status', { to: 'ARRIVED' })).data.referral?.state);
  console.log(`now ask ${job.to.name}'s desk to press "Patient received".`);
}
main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
