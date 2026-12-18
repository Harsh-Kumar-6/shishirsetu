// Proves live push end to end: subscribe like a browser (Cognito token over WebSocket),
// change a bed count through the API, and time how long until the signal arrives.
import { client, login } from './api';
import { stackOutputs } from './stack';

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function main() {
  const out = await stackOutputs();
  const token = await login(out, 'control');
  const auth = { host: out.EventsHttp, Authorization: token };
  const ws = new WebSocket(`wss://${out.EventsRealtime}/event/realtime`, ['aws-appsync-event-ws', `header-${b64url(auth)}`]);
  const got: { at: number; msg: any }[] = [];
  let subscribed: () => void;
  const ready = new Promise<void>((r) => (subscribed = r));

  ws.onopen = () => ws.send(JSON.stringify({ type: 'connection_init' }));
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.type === 'connection_ack') {
      ws.send(JSON.stringify({ type: 'subscribe', id: crypto.randomUUID(), channel: '/district/north', authorization: auth }));
    } else if (m.type === 'subscribe_success') subscribed();
    else if (m.type === 'data') got.push({ at: Date.now(), msg: JSON.parse(m.event) });
    else if (m.type !== 'ka') console.log('ws:', m.type, JSON.stringify(m.errors ?? ''));
  };
  ws.onerror = (e) => console.log('ws error', (e as any).message ?? e);

  await Promise.race([ready, new Promise((_, rej) => setTimeout(() => rej(new Error('no subscribe_success in 10s')), 10_000))]);
  console.log('✅ subscribed with a Cognito token');

  const desk = client(out, await login(out, 'desk.e'), true);
  const t0 = Date.now();
  await desk('POST', '/hospitals/E/capacity', { ward: 'GEN', occupiedDelta: 1 });
  while (Date.now() - t0 < 15_000 && !got.some((g) => g.msg.t === 'hospital' && g.msg.id === 'E')) await new Promise((r) => setTimeout(r, 100));
  const hit = got.find((g) => g.msg.t === 'hospital' && g.msg.id === 'E');
  console.log(hit ? `✅ capacity change pushed in ${hit.at - t0} ms: ${JSON.stringify(hit.msg)}` : '❌ no push within 15 s');
  await desk('POST', '/hospitals/E/capacity', { ward: 'GEN', occupiedDelta: -1 });
  ws.close();
  process.exit(hit ? 0 : 1);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
