// One shared AppSync Events WebSocket for the whole app. Messages are tiny "X changed" signals;
// screens re-fetch what they show. If the socket drops, polling keeps everything correct.
import { useSyncExternalStore } from 'react';
import { getSession, idToken, IS_DEMO, onSession } from './auth';
import { onDemoLive } from './demoApi';

const HTTP = import.meta.env.VITE_EVENTS_HTTP as string | undefined;
const REALTIME = import.meta.env.VITE_EVENTS_REALTIME as string | undefined;
const CHANNEL = '/district/north';

export type LiveMessage =
  | { t: 'hospital'; id: string }
  | { t: 'ambulance'; id: string; refId?: string }
  | { t: 'alert'; id: string; severity?: string }
  | { t: 'forecast'; id: string }
  | { t: 'referral'; id: string; state?: string; from?: string; to?: string; prevTo?: string };

type Status = 'off' | 'connecting' | 'live';

let ws: WebSocket | null = null;
let status: Status = 'off';
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let kaTimer: ReturnType<typeof setTimeout> | null = null;
const handlers = new Set<(m: LiveMessage) => void>();
const statusListeners = new Set<() => void>();

function setStatus(s: Status) {
  status = s;
  statusListeners.forEach((l) => l());
}

const b64url = (o: unknown) =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let demoUnsub: (() => void) | null = null;

async function connect() {
  if (IS_DEMO) {
    if (!getSession() || demoUnsub) return;
    demoUnsub = onDemoLive((m) => handlers.forEach((h) => h(m)));
    setStatus('live');
    return;
  }
  if (!HTTP || !REALTIME || !getSession() || ws) return;
  setStatus('connecting');
  let token: string;
  try {
    token = await idToken();
  } catch {
    setStatus('off');
    return;
  }
  const auth = { host: HTTP, Authorization: token };
  const sock = new WebSocket(`wss://${REALTIME}/event/realtime`, ['aws-appsync-event-ws', `header-${b64url(auth)}`]);
  ws = sock;

  let timeoutMs = 300_000;
  const armKeepAlive = () => {
    if (kaTimer) clearTimeout(kaTimer);
    kaTimer = setTimeout(() => sock.close(), timeoutMs); // server went quiet: reconnect
  };

  sock.onopen = () => sock.send(JSON.stringify({ type: 'connection_init' }));
  sock.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    armKeepAlive();
    if (m.type === 'connection_ack') {
      timeoutMs = m.connectionTimeoutMs ?? timeoutMs;
      sock.send(JSON.stringify({ type: 'subscribe', id: crypto.randomUUID(), channel: CHANNEL, authorization: auth }));
    } else if (m.type === 'subscribe_success') {
      retry = 0;
      setStatus('live');
    } else if (m.type === 'data') {
      try {
        const msg = JSON.parse(m.event) as LiveMessage;
        handlers.forEach((h) => h(msg));
      } catch {
        /* ignore malformed */
      }
    } else if (m.type === 'subscribe_error' || m.type === 'error') {
      sock.close();
    }
  };
  sock.onclose = () => {
    if (kaTimer) clearTimeout(kaTimer);
    if (ws === sock) ws = null;
    setStatus('off');
    if (getSession() && handlers.size) {
      retryTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++) * (0.5 + Math.random()));
    }
  };
}

function disconnect() {
  if (demoUnsub) {
    demoUnsub();
    demoUnsub = null;
  }
  if (retryTimer) clearTimeout(retryTimer);
  ws?.close();
  ws = null;
  setStatus('off');
}

onSession((s) => (s ? connect() : disconnect()));

/** Listen for live signals; connects on first listener. */
export function onLive(h: (m: LiveMessage) => void) {
  handlers.add(h);
  connect();
  return () => {
    handlers.delete(h);
  };
}

export function useLiveStatus(): Status {
  return useSyncExternalStore(
    (l) => {
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
    () => status,
  );
}
