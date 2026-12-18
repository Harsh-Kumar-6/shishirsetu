import { useCallback, useEffect, useRef, useState } from 'react';
import { onLive, useLiveStatus, type LiveMessage } from './live';

/**
 * Keeps data fresh: re-fetches when a live signal matching `live` arrives (AppSync Events),
 * and polls every `ms` as a safety net (every 30 s while the live socket is connected).
 */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = [], live?: (m: LiveMessage) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await fnRef.current();
      if (mine === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (mine === seq.current) setError(e as Error);
    }
  }, []);

  // Showing something else now (e.g. another referral): drop the old data, don't flash it.
  const depsKey = JSON.stringify(deps);
  const firstDeps = useRef(depsKey);
  useEffect(() => {
    if (firstDeps.current !== depsKey) {
      firstDeps.current = depsKey;
      setData(null);
    }
  }, [depsKey]);

  const liveStatus = useLiveStatus();
  const every = live && liveStatus === 'live' ? Math.max(ms, 30_000) : ms;
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    if (!liveRef.current) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = onLive((m) => {
      if (!liveRef.current?.(m)) return;
      if (t) clearTimeout(t);
      t = setTimeout(refresh, 150); // collapse bursts (one transaction = several signals)
    });
    return () => {
      off();
      if (t) clearTimeout(t);
    };
  }, [refresh]);

  useEffect(() => {
    refresh();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, every);
    const onVis = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [every, refresh, ...deps]);

  return { data, error, refresh };
}

/** Current time, ticking every `ms`. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Runs an async action, exposing busy + last error, so buttons can't double-submit. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(name);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(null);
    }
  }, []);
  return { busy, error, setError, run };
}
