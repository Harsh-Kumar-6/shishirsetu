// Receiving hospital desk: answer offers, receive patients, keep beds / equipment / oxygen true.
import { useMemo, useState } from 'react';
import { WARDS, type Hospital, type Referral, type Ward } from '@shared/types';
import { api, ApiError } from '../lib/api';
import { DEPARTMENTS, EQUIPMENT, WARD_NAMES, ago, cx, hhmm } from '../lib/format';
import { useAction, useNow, usePoll } from '../lib/hooks';
import { BackBtn, BedLegend, BedStrip, Btn, Countdown, Empty, ErrorLine, PriorityTag, Section, StateTrack, Stepper } from '../components/ui';
import { IsbarSheet } from '../components/IsbarSheet';
import { Transport } from './Refer';

const EN_ROUTE = ['CONFIRMED', 'DISPATCHED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'];

export function Desk({ hospitalId }: { hospitalId: string }) {
  const district = usePoll(() => api.hospitals(), 4000, [], (m) => m.t === 'hospital');
  const refs = usePoll(() => api.referrals(), 3000, [], (m) => (m.t === 'referral' && (m.to === hospitalId || m.prevTo === hospitalId || m.from === hospitalId)) || m.t === 'ambulance');
  const act = useAction();
  const now = useNow(1000);

  const hospitals = district.data?.hospitals ?? [];
  const me = hospitals.find((h) => h.id === hospitalId);
  const names = useMemo(() => Object.fromEntries(hospitals.map((h) => [h.id, h.name])), [hospitals]);
  const list = refs.data?.referrals ?? [];
  const incoming = list.filter((r) => r.toHospitalId === hospitalId && r.state === 'SOFT_HOLD');
  const enRoute = list.filter((r) => r.toHospitalId === hospitalId && EN_ROUTE.includes(r.state));

  const refreshAll = () => Promise.all([district.refresh(), refs.refresh()]);
  const respond = (r: Referral, kind: 'accept' | 'decline' | 'handover') =>
    act.run(`${kind}:${r.id}`, async () => {
      await api[kind](r.id);
      await refreshAll();
    });

  if (district.error && !me) return <ErrorLine>{district.error.message}</ErrorLine>;
  if (!me) return <p className="label">Loading…</p>;

  return (
    <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
      <div className="space-y-10">
        <Section title={`Incoming offers · ${incoming.length}`} aside="a bed is already held for each">
          <ErrorLine>{act.error}</ErrorLine>
          {incoming.length === 0 ? (
            <Empty>No offers waiting. New referrals for {me.short} appear here instantly.</Empty>
          ) : (
            <ul className="space-y-3">
              {incoming.map((r) => (
                <li key={r.id} className={cx('border-l-[3px] bg-sheet p-4', r.priority === 'P1' ? 'border-crit' : 'border-held')}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <PriorityTag p={r.priority} />
                        <span className="num text-xs text-ink-3">{r.id}</span>
                      </div>
                      <p className="mt-2 text-[15px] font-semibold">{r.patient.label}</p>
                      <p className="num mt-0.5 text-[13px] text-ink-2">
                        {r.patient.spo2 !== undefined && <>SpO₂ {r.patient.spo2}% · </>}
                        {r.patient.rr !== undefined && <>RR {r.patient.rr} · </>}
                        needs {r.needs.ward}
                        {r.needs.equipment.map((e) => ` + ${EQUIPMENT[e] ?? e}`)}
                        {r.needs.department && ` · ${DEPARTMENTS[r.needs.department] ?? r.needs.department}`}
                      </p>
                      {r.patient.notes && <p className="mt-1 text-[13px] text-ink-3">“{r.patient.notes}”</p>}
                      <p className="mt-2 text-xs text-ink-3">from {names[r.fromHospitalId] ?? r.fromHospitalId}</p>
                    </div>
                    <Countdown until={new Date(new Date(r.updatedAt).getTime() + 180_000).toISOString()} />
                  </div>
                  <div className="mt-4 flex gap-2">
                    <Btn variant="accept" busy={act.busy === `accept:${r.id}`} disabled={!!act.busy} onClick={() => respond(r, 'accept')}>
                      Accept
                    </Btn>
                    <Btn variant="danger" busy={act.busy === `decline:${r.id}`} disabled={!!act.busy} onClick={() => respond(r, 'decline')}>
                      Decline
                    </Btn>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section title={`On the way · ${enRoute.length}`}>
          {enRoute.length === 0 ? (
            <Empty>No accepted patients on the way.</Empty>
          ) : (
            <ul className="divide-y divide-rule border-y border-rule">
              {enRoute.map((r) => (
                <li key={r.id} className="py-4">
                  <div className="mb-3 flex items-center gap-2">
                    <PriorityTag p={r.priority} />
                    <span className="font-semibold">{r.patient.label}</span>
                    <span className="text-[13px] text-ink-3">from {names[r.fromHospitalId]} · accepted {hhmm(r.updatedAt)} ({ago(r.updatedAt, now)} ago)</span>
                  </div>
                  <StateTrack state={r.state} />
                  {r.ambulanceId && <Transport r={r} now={now} />}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <HandoverSheetToggle refId={r.id} fromName={names[r.fromHospitalId] ?? r.fromHospitalId} toName={me.name} />
                    <Btn variant="ghost" busy={act.busy === `handover:${r.id}`} disabled={!!act.busy} onClick={() => respond(r, 'handover')}>
                      Patient received · bed now occupied
                    </Btn>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>

      <div className="space-y-10">
        <Wards hospital={me} onChanged={district.refresh} />
        <Resources hospital={me} onChanged={district.refresh} />
      </div>
    </div>
  );
}

function Wards({ hospital, onChanged }: { hospital: Hospital; onChanged: () => Promise<void> }) {
  const act = useAction();
  const [walkIn, setWalkIn] = useState<{ ward: Ward; held: number } | null>(null);
  const [bumped, setBumped] = useState<string | null>(null);

  const admitAnyway = (ward: Ward) =>
    act.run(`force:${ward}`, async () => {
      const r = await api.capacity(hospital.id, { ward, occupiedDelta: 1, force: true });
      setWalkIn(null);
      setBumped(r.bumped ? `Walk-in admitted. ${r.bumped.patient.label} (${r.bumped.id}) is being rerouted to another hospital${r.bumped.ambulanceId ? `; ambulance ${r.bumped.ambulanceId} keeps going` : ''}.` : null);
      await onChanged();
    });
  const wards = WARDS.filter((w) => hospital.capacity[w]);

  const change = (ward: Ward, occupiedDelta: number, totalDelta: number) =>
    act.run(`${ward}`, async () => {
      try {
        await api.capacity(hospital.id, { ward, occupiedDelta, totalDelta });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'OVER_COMMIT' && occupiedDelta === 1 && Number(e.data.held) > 0) {
          setWalkIn({ ward, held: Number(e.data.held) });
          return;
        }
        if (e instanceof ApiError && e.code === 'OVER_COMMIT') {
          throw new Error(
            `${ward}: no free bed left. ${e.data.held} bed${e.data.held === 1 ? ' is' : 's are'} held for incoming patients. ` +
              'Open a surge bed or ask the control room to reroute.',
          );
        }
        throw e;
      }
      await onChanged();
    });

  return (
    <Section title={`Wards · ${hospital.name}`} aside={<BedLegend />}>
      <ErrorLine>{act.error}</ErrorLine>
      {walkIn && (
        <div className="mb-4 border-l-[3px] border-crit bg-crit/5 p-4 text-[13px]">
          <p className="font-semibold text-crit">No free {walkIn.ward} bed: {walkIn.held} held for incoming referral{walkIn.held > 1 ? 's' : ''}.</p>
          <p className="mt-1 text-ink-2">
            Admit the walk-in anyway? The incoming patient furthest from arriving loses the bed and is rerouted to another
            hospital automatically. Patients already at your door are never bumped.
          </p>
          <div className="mt-3 flex items-center gap-3">
            <Btn variant="danger" busy={act.busy === `force:${walkIn.ward}`} onClick={() => admitAnyway(walkIn.ward)}>Admit walk-in · reroute one</Btn>
            <BackBtn onClick={() => setWalkIn(null)} label="Back to wards" />
          </div>
        </div>
      )}
      {bumped && (
        <p className="mb-4 border-l-2 border-held px-3 py-2 text-[13px]">
          {bumped} <button className="ml-2 text-action underline" onClick={() => setBumped(null)}>OK</button>
        </p>
      )}
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-left">
            <th className="label pb-2 font-semibold">Ward</th>
            <th className="label pb-2 font-semibold">Beds</th>
            <th className="label pb-2 text-right font-semibold">Free</th>
            <th className="label whitespace-nowrap pb-2 pl-4 font-semibold">Patients</th>
            <th className="label whitespace-nowrap pb-2 pl-3 font-semibold">Open beds</th>
          </tr>
        </thead>
        <tbody>
          {wards.map((w) => {
            const c = hospital.capacity[w]!;
            return (
              <tr key={w} className="border-t border-rule align-middle">
                <td className="py-3 pr-3">
                  <div className="num font-semibold">{w}</div>
                  <div className="text-xs text-ink-3">{WARD_NAMES[w]}</div>
                </td>
                <td className="py-3 pr-3"><BedStrip cap={c} /></td>
                <td className="num py-3 text-right">
                  <span className={cx('text-lg font-semibold', c.available === 0 ? 'text-crit' : 'text-free')}>{c.available}</span>
                  <span className="text-ink-3">/{c.total}</span>
                  {c.held > 0 && <div className="text-xs text-held">{c.held} held</div>}
                </td>
                <td className="py-3 pl-4">
                  <Stepper decLabel={`Discharge from ${w}`} incLabel={`Admit to ${w}`} disabled={!!act.busy}
                    onDec={() => change(w, -1, 0)} onInc={() => change(w, 1, 0)} />
                </td>
                <td className="py-3 pl-3">
                  <Stepper decLabel={`Close a ${w} bed`} incLabel={`Open a ${w} surge bed`} disabled={!!act.busy}
                    onDec={() => change(w, 0, -1)} onInc={() => change(w, 0, 1)} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Section>
  );
}

function Resources({ hospital, onChanged }: { hospital: Hospital; onChanged: () => Promise<void> }) {
  const act = useAction();
  const [o2, setO2] = useState<string>('');
  const save = (body: Parameters<typeof api.resources>[1]) =>
    act.run('res', async () => {
      await api.resources(hospital.id, body);
      await onChanged();
    });

  return (
    <Section title="Specialists, equipment, oxygen">
      <ErrorLine>{act.error}</ErrorLine>
      <div className="grid gap-8 sm:grid-cols-2">
        <div>
          <p className="label mb-2">On duty now</p>
          <ul className="divide-y divide-rule border-y border-rule text-[13px]">
            {Object.values(hospital.departments).map((d) => {
              const on = !!d.onDutyUntil && new Date(d.onDutyUntil) > new Date();
              return (
                <li key={d.code} className="flex items-center justify-between py-2">
                  <span>
                    {d.name}
                    <span className={cx('ml-2 text-xs', on ? 'text-free' : 'text-ink-3')}>
                      {on ? `until ${hhmm(d.onDutyUntil!)}` : 'off duty'}
                    </span>
                  </span>
                  <Btn variant="quiet" disabled={!!act.busy}
                    onClick={() => save({ department: { code: d.code, onDutyUntil: on ? null : new Date(Date.now() + 12 * 3600_000).toISOString() } })}>
                    {on ? 'Sign off' : 'On duty 12 h'}
                  </Btn>
                </li>
              );
            })}
          </ul>
        </div>
        <div>
          <p className="label mb-2">Equipment working</p>
          <ul className="divide-y divide-rule border-y border-rule text-[13px]">
            {Object.values(hospital.equipment).map((e) => (
              <li key={e.code} className="flex items-center justify-between py-2">
                <span>
                  {e.name}
                  <span className={cx('num ml-2', e.working === 0 ? 'text-crit' : 'text-ink-2')}>{e.working}/{e.total}</span>
                </span>
                <Stepper decLabel={`${e.name} out of service`} incLabel={`${e.name} back in service`} disabled={!!act.busy}
                  onDec={() => e.working > 0 && save({ equipment: { code: e.code, working: e.working - 1 } })}
                  onInc={() => e.working < e.total && save({ equipment: { code: e.code, working: e.working + 1 } })} />
              </li>
            ))}
          </ul>
          <form
            className="mt-5 flex items-end gap-2"
            onSubmit={(ev) => {
              ev.preventDefault();
              const v = Number(o2);
              if (o2 !== '' && v >= 0) save({ o2Hours: v }).then(() => setO2(''));
            }}
          >
            <label className="flex-1">
              <span className="label mb-1 block">Oxygen left</span>
              <span className={cx('num mr-2 text-lg font-semibold', hospital.o2Hours < 4 ? 'text-crit' : 'text-ink')}>{hospital.o2Hours} h</span>
              <input className="num w-20" inputMode="decimal" placeholder="new" value={o2} onChange={(e) => setO2(e.target.value)} aria-label="New oxygen hours" />
            </label>
            <Btn variant="ghost" type="submit" disabled={!!act.busy || o2 === ''}>Update</Btn>
          </form>
        </div>
      </div>
    </Section>
  );
}

function HandoverSheetToggle({ refId, fromName, toName }: { refId: string; fromName: string; toName: string }) {
  const [open, setOpen] = useState(false);
  const detail = usePoll(
    () => (open ? api.referral(refId) : Promise.resolve(null)),
    4000,
    [open, refId],
    (m) => m.t === 'referral' && m.id === refId,
  );
  return (
    <>
      <Btn variant={open ? 'primary' : 'quiet'} onClick={() => setOpen((v) => !v)}>
        {open ? 'Hide ISBAR sheet' : 'ISBAR handover sheet'}
      </Btn>
      {open && (
        <div className="w-full space-y-2 pt-2">
          <BackBtn onClick={() => setOpen(false)} label="Back to transfer list" />
          {detail.data ? (
            <IsbarSheet referral={detail.data.referral} isbar={detail.data.isbar} fromName={fromName} toName={toName} printable />
          ) : detail.error ? (
            <ErrorLine>{detail.error.message}</ErrorLine>
          ) : (
            <p className="label">Loading handover sheet…</p>
          )}
        </div>
      )}
    </>
  );
}
