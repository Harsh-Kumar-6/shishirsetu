// Crew outbox: actions taken with no network are kept on the phone and sent, in order, when it's back.
// Server side, replays are safe: a status the transfer already passed is accepted as a no-op.
import { useSyncExternalStore } from 'react';
import type { EnRouteKind } from '@shared/types';
import { api, ApiError } from './api';

type Kind = 'status' | 'location' | 'isbar';
interface Item {
  id: string;
  kind: Kind;
  body: {
    to?: 'PICKED_UP' | 'IN_TRANSIT' | 'ARRIVED';
    lat?: number;
    lng?: number;
    isbar?: { id: string; kind: EnRouteKind; text: string; spo2?: number; rr?: number };
    at: string;
  };
}

let owner = '';
let items: Item[] = [];
let flushing = false;
let lastError: string | null = null;
let online = typeof navigator === 'undefined' ? true : navigator.onLine;
const listeners = new Set<() => void>();
let snapshot: { pending: number; online: boolean; lastError: string | null } = { pending: 0, online, lastError };

const key = () => `shishirsetu.outbox.${owner}`;
function persist() {
  try {
    localStorage.setItem(key(), JSON.stringify(items));
  } catch {
    /* storage full / blocked: the queue still works in memory */
  }
  snapshot = { pending: items.length, online, lastError };
  listeners.forEach((l) => l());
}

export function useOutbox(user: string) {
  if (owner !== user) {
    owner = user;
    try {
      items = JSON.parse(localStorage.getItem(key()) ?? '[]');
    } catch {
      items = [];
    }
    persist();
  }
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
  );
}

/** Network failure (no response at all) vs the server saying no. */
const isNetwork = (e: unknown) => !(e instanceof ApiError);

async function deliver(it: Item) {
  if (it.kind === 'status') return api.crewStatus(it.body.to!, it.body.at);
  if (it.kind === 'isbar') return api.crewLogIsbar({ ...it.body.isbar!, at: it.body.at });
  return api.crewLocation(it.body.lat!, it.body.lng!, it.body.at);
}

/** Send now if possible, otherwise queue. Returns true if it had to queue. */
export async function sendOrQueue(kind: Kind, body: Omit<Item['body'], 'at'>): Promise<boolean> {
  const it: Item = { id: crypto.randomUUID(), kind, body: { ...body, at: new Date().toISOString() } };
  if (online && !items.length) {
    try {
      await deliver(it);
      return false;
    } catch (e) {
      if (!isNetwork(e)) throw e;
    }
  }
  // Only the newest position matters; statuses keep their order.
  if (kind === 'location') items = items.filter((x) => x.kind !== 'location');
  items.push(it);
  persist();
  return true;
}

export async function flush() {
  if (flushing || !items.length) return;
  flushing = true;
  try {
    while (items.length) {
      try {
        await deliver(items[0]);
        lastError = null;
      } catch (e) {
        if (isNetwork(e)) break; // still offline: try later
        lastError = `${items[0].kind === 'status' ? items[0].body.to : items[0].kind} was rejected: ${(e as Error).message}`;
      }
      items.shift();
      persist();
    }
  } finally {
    flushing = false;
    persist();
  }
}

if (typeof window !== 'undefined') {
  const set = (v: boolean) => {
    online = v;
    persist();
    if (v) flush();
  };
  window.addEventListener('online', () => set(true));
  window.addEventListener('offline', () => set(false));
  setInterval(() => items.length && flush(), 15_000);
}
