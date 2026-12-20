// Ambulance crew app: phone-first. One big button for the next step, the two stops with ETAs,
// and optional GPS sharing that keeps everyone's ETA honest.
import { useEffect, useRef, useState } from 'react';
import type { EnRouteKind, Isbar, ReferralState } from '@shared/types';
import { api, type CrewJob } from '../lib/api';
import { flush, sendOrQueue, useOutbox } from '../lib/outbox';
import { DEPARTMENTS, EQUIPMENT, cx, hhmm, minsUntil } from '../lib/format';
import { useAction, useNow, usePoll } from '../lib/hooks';
import { Btn, Empty, ErrorLine, PriorityTag, Section, StateTrack } from '../components/ui';

const NEXT: Partial<Record<ReferralState, { to: 'PICKED_UP' | 'IN_TRANSIT' | 'ARRIVED'; label: (dest: string) => string }>> = {
  DISPATCHED: { to: 'PICKED_UP', label: () => 'Patient on board' },
  PICKED_UP: { to: 'IN_TRANSIT', label: (d) => `Leaving for ${d}` },
  IN_TRANSIT: { to: 'ARRIVED', label: (d) => `Arrived at ${d}` },
};

const mapsLink = (p: { lat: number; lng: number }) =>
  `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}&travelmode=driving`;

export function Crew({ username }: { username: string }) {
  const job = usePoll(() => api.crewMe(), 5000, [], (m) => m.t === 'ambulance' || m.t === 'referral');
  const act = useAction();
  const now = useNow(15_000);
  const box = useOutbox(username);
  const gps = useGps();
  // Steps pressed while offline show at once; the server catches up when the queue is sent.
  const [pressed, setPressed] = useState<ReferralState | null>(null);
  const dismissKey = `shishirsetu.noticeDismissed.${username}`;
  const [dismissedAt, setDismissedAt] = useState<string | null>(() => {
    try {
      return localStorage.getItem(dismissKey);
    } catch {
      return null;
    }
  });

  // Last known job, so the screen still opens with no network.
  const cacheKey = `shishirsetu.crewjob.${username}`;
  useEffect(() => {
    if (job.data) {
      try {
        localStorage.setItem(cacheKey, JSON.stringify(job.data));
      } catch {
        /* ignore */
      }
    }
  }, [job.data, cacheKey]);
  const currentRefId = job.data?.referral?.id ?? null;
  useEffect(() => {
    setPressed(null);
  }, [currentRefId]);
  const cached = (() => {
    try {
      return JSON.parse(localStorage.getItem(cacheKey) ?? 'null') as CrewJob | null;
    } catch {
      return null;
    }
  })();
  const data = job.data ?? cached;

  if (!data) return job.error ? <ErrorLine>{job.error.message}</ErrorLine> : <p className="label">Loading…</p>;
  const { ambulance: unit, from, to } = data;
  const order: ReferralState[] = ['DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'];
  const serverRef = data.referral;
  const ref = serverRef && pressed && order.indexOf(pressed) > order.indexOf(serverRef.state) && order.includes(serverRef.state)
    ? { ...serverRef, state: pressed }
    : serverRef;
  const next = ref ? NEXT[ref.state] : undefined;
  const offline = !box.online || (!!job.error && !job.data);
  const headingTo = ref?.state === 'DISPATCHED' ? from : to;

  const notice = !ref && unit.lastNotice && dismissedAt !== unit.lastNotice.at ? unit.lastNotice : null;
  const dismissNotice = () => {
    if (!unit.lastNotice) return;
    setDismissedAt(unit.lastNotice.at);
    try {
      localStorage.setItem(dismissKey, unit.lastNotice.at);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="mx-auto max-w-lg space-y-8">
      {(offline || box.pending > 0) && (
        <div className={cx('flex items-center justify-between px-3 py-2 text-[13px]', offline ? 'bg-held/15' : 'bg-sheet')}>
          <span>
            <b>{offline ? 'Offline.' : 'Back online.'}</b>{' '}
            {box.pending > 0 ? `${box.pending} update${box.pending > 1 ? 's' : ''} saved on this phone, sent automatically when the network is back.` : 'Showing the last known job.'}
          </span>
          {!offline && box.pending > 0 && <button className="label hover:!text-ink" onClick={() => flush()}>Send now</button>}
        </div>
      )}
      {box.lastError && <ErrorLine>{box.lastError}</ErrorLine>}
      <div className="flex items-baseline justify-between border-b border-rule pb-3">
        <div>
          <p className="label">Unit</p>
          <p className="num text-3xl font-semibold leading-none">
            {unit.id} <span className="text-base text-ink-3">{unit.unitType}</span>
          </p>
        </div>
        <p className={cx('label', unit.status === 'free' ? '!text-free' : '!text-held')}>
          {unit.status === 'free' ? 'Available' : unit.status.replace('_', ' ')}
        </p>
      </div>

      {!ref ? (
        <>
          {notice && (
            <div className="border-l-[3px] border-crit bg-crit/5 p-4 text-[14px]">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-semibold text-crit">Transfer {notice.refId} cancelled</p>
                  <p className="mt-1 text-ink">
                    {notice.patientLabel} — <b>{notice.reason}</b>
                  </p>
                  <p className="num mt-1 text-xs text-ink-3">
                    Cancelled by {notice.by} at {hhmm(notice.at)}. Your unit is available for dispatch.
                  </p>
                </div>
                <Btn variant="quiet" onClick={dismissNotice}>Dismiss</Btn>
              </div>
            </div>
          )}
          <Empty>
            No transfer assigned to unit {unit.id}. Stay ready: when a hospital accepts a patient near you, the job appears here.
          </Empty>
          <BusyUnits mine={unit.id} />
        </>
      ) : (
        <>
          <Section title="Patient">
            <div className="flex items-start gap-3">
              <PriorityTag p={ref.priority} />
              <div>
                <p className="text-lg font-semibold leading-tight">{ref.patient.label}</p>
                <p className="num mt-1 text-[13px] text-ink-2">
                  {ref.patient.spo2 !== undefined && `SpO₂ ${ref.patient.spo2}% · `}
                  {ref.patient.rr !== undefined && `RR ${ref.patient.rr} · `}
                  {ref.needs.ward}
                  {ref.needs.equipment.map((e) => ` + ${EQUIPMENT[e] ?? e}`)}
                  {ref.needs.department && ` · ${DEPARTMENTS[ref.needs.department] ?? ref.needs.department}`}
                </p>
                {ref.patient.notes && <p className="mt-1 text-[13px] text-ink-3">“{ref.patient.notes}”</p>}
              </div>
            </div>
          </Section>

          <ol className="space-y-0 border-y border-rule">
            <Stop n={1} label="Pickup" place={from?.name ?? ref.fromHospitalId} active={ref.state === 'DISPATCHED'} done={ref.state !== 'DISPATCHED'}
              eta={ref.state === 'DISPATCHED' ? ref.etaPickupAt : undefined} now={now} />
            <Stop n={2} label="Destination" place={to?.name ?? ref.toHospitalId ?? '—'} active={ref.state === 'PICKED_UP' || ref.state === 'IN_TRANSIT'}
              done={ref.state === 'ARRIVED'} eta={ref.state !== 'ARRIVED' ? ref.etaArrivalAt : undefined} now={now} />
          </ol>
          {ref.etaSource && (
            <p className="-mt-6 text-xs text-ink-3">
              ETAs {ref.etaSource === 'road' ? 'from road routes in current traffic' : 'are straight-line estimates'}
              {gps.on ? ', updated from your GPS' : ''}.
            </p>
          )}

          <ErrorLine>{act.error}</ErrorLine>
          {['MATCHING', 'SOFT_HOLD', 'CONFIRMED', 'ESCALATED'].includes(ref.state) ? (
            <p className="border-l-[3px] border-held bg-held/10 px-3 py-3 text-[15px]">
              <b>Destination changed.</b> The bed was given to a walk-in; a new hospital is being found now.
              Keep the patient stable; the new destination and route appear here in a moment.
            </p>
          ) : next ? (
            <Btn className="h-16 w-full text-lg" variant={next.to === 'ARRIVED' ? 'accept' : 'primary'} busy={!!act.busy}
              onClick={() => act.run('status', async () => {
                const queued = await sendOrQueue('status', { to: next.to });
                setPressed(next.to);
                if (!queued) await job.refresh();
              })}>
              {next.label(to?.name ?? 'hospital')}
            </Btn>
          ) : (
            <p className="border-l-2 border-free px-3 py-2 text-[15px]">
              Arrived. Hand the patient over; the desk at {to?.name} confirms on their screen.
            </p>
          )}
          {headingTo && ref.state !== 'ARRIVED' && (
            <a className="block text-center text-[13px] font-semibold text-action underline underline-offset-4" href={mapsLink(headingTo)} target="_blank" rel="noreferrer">
              Directions to {headingTo.name}
            </a>
          )}

          <StateTrack state={ref.state} />

          <CrewTreatmentLog
            fromName={from?.name ?? ref.fromHospitalId}
            isbar={data.isbar ?? null}
            onLog={async (entry) => {
              const queued = await sendOrQueue('isbar', { isbar: entry });
              if (!queued) await job.refresh();
              return queued;
            }}
          />
        </>
      )}

      <div className="flex items-center justify-between border-t border-rule pt-4 text-[13px]">
        <div>
          <p className="font-semibold">Share my location</p>
          <p className="text-xs text-ink-3">
            {gps.error ?? (gps.on ? (gps.lastSent ? `Sent ${hhmm(new Date(gps.lastSent).toISOString())}` : 'Waiting for GPS…') : 'Off: ETAs use the route only')}
          </p>
        </div>
        <Btn variant={gps.on ? 'danger' : 'ghost'} onClick={gps.toggle}>{gps.on ? 'Stop' : 'Share'}</Btn>
      </div>
      <p className="text-center text-xs text-ink-3">Signed in as {username}</p>
    </div>
  );
}

function Stop({ n, label, place, active, done, eta, now }: { n: number; label: string; place: string; active: boolean; done: boolean; eta?: string; now: number }) {
  return (
    <li className={cx('flex items-center gap-4 py-4', n > 1 && 'border-t border-rule')}>
      <span className={cx('num grid size-8 shrink-0 place-items-center text-sm font-semibold',
        done ? 'bg-ink text-on-ink' : active ? 'pulse bg-held text-white' : 'shadow-[inset_0_0_0_1.5px_var(--rule)] text-ink-3')}>
        {done ? '✓' : n}
      </span>
      <div className="min-w-0 flex-1">
        <p className="label">{label}</p>
        <p className={cx('text-[15px] font-semibold', done && 'text-ink-3')}>{place}</p>
      </div>
      {eta && (
        <div className="text-right">
          <p className="num text-xl font-semibold leading-none">{minsUntil(eta, now)}</p>
          <p className="num text-xs text-ink-3">{hhmm(eta)}</p>
        </div>
      )}
    </li>
  );
}

/** Watches the phone's GPS and sends at most one position every 10 s while sharing is on. */
function useGps() {
  const [on, setOn] = useState(false);
  const [lastSent, setLastSent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastRef = useRef(0);

  useEffect(() => {
    if (!on) return;
    if (!('geolocation' in navigator)) {
      setError('This device has no GPS');
      setOn(false);
      return;
    }
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        if (Date.now() - lastRef.current < 10_000) return;
        lastRef.current = Date.now();
        sendOrQueue('location', { lat: pos.coords.latitude, lng: pos.coords.longitude })
          .then((queued) => {
            setLastSent(Date.now());
            setError(queued ? 'Offline: last position kept, sent when back online' : null);
          })
          .catch((e) => setError((e as Error).message));
      },
      (e) => {
        setError(e.code === e.PERMISSION_DENIED ? 'Location permission denied' : 'GPS unavailable');
        setOn(false);
      },
      { enableHighAccuracy: true, maximumAge: 5000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [on]);

  return { on, lastSent, error, toggle: () => setOn((v) => !v) };
}

function CrewTreatmentLog({
  fromName,
  isbar,
  onLog,
}: {
  fromName: string;
  isbar: Isbar | null;
  onLog: (entry: { id: string; kind: EnRouteKind; text: string; spo2?: number; rr?: number }) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<EnRouteKind>('o2');
  const [text, setText] = useState('');
  const [spo2, setSpo2] = useState('');
  const [rr, setRr] = useState('');
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const act = useAction();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    act.run('log', async () => {
      const queued = await onLog({
        id: crypto.randomUUID(),
        kind,
        text: text.trim(),
        spo2: spo2.trim() ? Number(spo2) : undefined,
        rr: rr.trim() ? Number(rr) : undefined,
      });
      setText('');
      setSpo2('');
      setRr('');
      setSavedMsg(queued ? 'Saved offline — will sync when online' : 'Sent to receiving hospital');
    });
  };

  return (
    <Section title="Clinical handover (ISBAR)">
      {isbar && isbar.medsGiven.length > 0 && (
        <div className="mb-4 border-l-2 border-ink bg-sheet p-3 text-[13px]">
          <p className="label mb-1">Given at {fromName}</p>
          <ul className="space-y-0.5">
            {isbar.medsGiven.map((m) => (
              <li key={m.id}>
                <b>{m.drug}</b> {m.dose}
                {m.route ? ` (${m.route})` : ''} <span className="num text-xs text-ink-3">· {hhmm(m.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {isbar?.recommendation && (
        <p className="mb-4 text-[13px] text-ink-2">
          <span className="label mr-1.5">Handover note</span>
          {isbar.recommendation}
        </p>
      )}
      <form onSubmit={submit} className="space-y-2 border-t border-rule pt-3 text-[13px]">
        <p className="label">Log treatment during journey</p>
        <div className="flex flex-wrap gap-2">
          <select value={kind} onChange={(e) => setKind(e.target.value as EnRouteKind)} aria-label="Entry type">
            <option value="o2">Oxygen</option>
            <option value="med">Medication</option>
            <option value="vital">Repeat vitals</option>
            <option value="note">Note</option>
          </select>
          <input className="min-w-[160px] flex-1" placeholder="e.g. 10 L non-rebreather mask" value={text} onChange={(e) => setText(e.target.value)} />
        </div>
        <div className="flex items-center gap-2">
          <input className="num w-24" inputMode="decimal" placeholder="SpO₂ %" value={spo2} onChange={(e) => setSpo2(e.target.value.replace(/[^\d]/g, ''))} />
          <input className="num w-24" inputMode="decimal" placeholder="RR /min" value={rr} onChange={(e) => setRr(e.target.value.replace(/[^\d]/g, ''))} />
          <Btn type="submit" variant="ghost" className="ml-auto" busy={!!act.busy} disabled={!text.trim()}>
            Add log
          </Btn>
        </div>
        <ErrorLine>{act.error}</ErrorLine>
        {savedMsg && <p className="text-xs text-free">{savedMsg}</p>}
      </form>
      {isbar && isbar.enRoute.length > 0 && (
        <ul className="mt-4 divide-y divide-rule border-t border-rule text-[12px]">
          {isbar.enRoute.map((e) => (
            <li key={e.id} className="flex justify-between gap-2 py-1.5">
              <span>
                <span className="label mr-1.5">{e.kind}</span>
                {e.text}
                {e.spo2 !== undefined && ` · SpO₂ ${e.spo2}%`}
                {e.rr !== undefined && ` · RR ${e.rr}`}
              </span>
              <span className="num shrink-0 text-ink-3">{hhmm(e.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Dispatch picks the nearest free unit, so a job may go to another crew: say which. */
function BusyUnits({ mine }: { mine: string }) {
  const fleet = usePoll(() => api.ambulances(), 10_000, [], (m) => m.t === 'ambulance');
  const busy = (fleet.data?.ambulances ?? []).filter((a) => a.status !== 'free' && a.id !== mine);
  if (!busy.length) return null;
  return (
    <p className="text-[13px] text-ink-2">
      Jobs right now went to the nearest units:{' '}
      {busy.map((a, i) => (
        <span key={a.id}>
          {i > 0 && ', '}
          <b className="num">unit {a.id}</b> <span className="num text-ink-3">(crew.{a.id})</span>
        </span>
      ))}
      .
    </p>
  );
}
