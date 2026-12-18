// District control room: the whole district on one screen. Night-shift theme by default.
import { useMemo, useState } from 'react';
import { WARDS, type Ambulance, type Hospital, type Referral, type Ward } from '@shared/types';
import { api, type Alert } from '../lib/api';
import { ago, cx, isActive } from '../lib/format';
import { useAction, useNow, usePoll } from '../lib/hooks';
import { BedLegend, ErrorLine, Section } from '../components/ui';
import { ReferralTable } from './Refer';

export function Control() {
  const district = usePoll(() => api.hospitals(), 4000, [], (m) => m.t === 'hospital');
  const refs = usePoll(() => api.referrals(), 3000, [], (m) => m.t === 'referral');
  const amb = usePoll(() => api.ambulances(), 5000, [], (m) => m.t === 'ambulance');
  const alerts = usePoll(() => api.alerts(), 8000, [], (m) => m.t === 'alert');
  const ambulances = amb.data?.ambulances ?? [];
  const [focusWard, setFocusWard] = useState<Ward>('PICU');
  const hospitals = district.data?.hospitals ?? [];
  const referrals = refs.data?.referrals ?? [];
  const names = useMemo(() => Object.fromEntries(hospitals.map((h) => [h.id, h.name])), [hospitals]);
  const active = referrals.filter((r) => isActive(r.state));

  if (district.error && !hospitals.length) return <ErrorLine>{district.error.message}</ErrorLine>;

  const sum = (w: Ward, k: 'total' | 'available' | 'held') => hospitals.reduce((s, h) => s + (h.capacity[w]?.[k] ?? 0), 0);
  const offers = active.filter((r) => r.state === 'SOFT_HOLD').length;
  const lowO2 = hospitals.filter((h) => h.o2Hours < 6);
  const escalated = active.filter((r) => r.state === 'ESCALATED');

  return (
    <div className="space-y-10">
      {/* departure-board strip */}
      <div className="grid grid-cols-2 border-y border-rule sm:grid-cols-3 lg:grid-cols-6">
        {(['ICU', 'PICU', 'HDU'] as Ward[]).map((w) => {
          const free = sum(w, 'available');
          const total = sum(w, 'total');
          return (
            <Metric key={w} label={`${w} free`} warn={free <= 2}>
              <span className={free <= 2 ? 'text-crit' : ''}>{free}</span>
              <span className="text-ink-3 text-base">/{total}</span>
            </Metric>
          );
        })}
        <Metric label="Beds held for transfers"><span className="text-held">{WARDS.reduce((s, w) => s + sum(w, 'held'), 0)}</span></Metric>
        <Metric label="Ambulances free">
          {ambulances.filter((a) => a.status === 'free').length}
          <span className="text-ink-3 text-base">/{ambulances.length}</span>
        </Metric>
        <Metric label="Offers waiting" warn={offers > 0}>{offers}</Metric>
      </div>

      <AlertsPanel alerts={alerts.data?.alerts ?? []} onAck={alerts.refresh} />

      {escalated.length > 0 && (
        <div className="border-l-[3px] border-crit bg-crit/5 px-4 py-3">
          <p className="font-semibold text-crit">
            {escalated.length} patient{escalated.length > 1 ? 's' : ''} with no hospital available · matching retries every minute
          </p>
          <ul className="num mt-1 text-[13px] text-ink-2">
            {escalated.map((r) => (
              <li key={r.id}>
                {r.priority} · {r.id} · {r.patient.label} · at {names[r.fromHospitalId] ?? r.fromHospitalId} · needs {r.needs.ward}
                {r.needs.equipment.length ? ' + ' + r.needs.equipment.join(', ') : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {lowO2.length > 0 && (
        <p className="border-l-2 border-crit px-3 py-1 text-[13px]">
          <b className="text-crit">Oxygen low</b> · {lowO2.map((h) => `${h.short} ${h.o2Hours} h`).join(' · ')}
        </p>
      )}

      <div className="grid gap-10 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <Section
          title="District"
          aside={
            <span className="inline-flex">
              {(['ICU', 'PICU', 'HDU'] as Ward[]).map((w) => (
                <button key={w} onClick={() => setFocusWard(w)}
                  className={cx('num -ml-px h-6 px-2 text-[11px] font-semibold', focusWard === w ? 'bg-ink text-on-ink' : 'text-ink-3 shadow-[inset_0_0_0_1px_var(--rule)]')}>
                  {w}
                </button>
              ))}
            </span>
          }
        >
          <DistrictPlot hospitals={hospitals} referrals={active} ward={focusWard} ambulances={ambulances} />
        </Section>

        <Section title="Capacity by hospital" aside={<BedLegend />}>
          <CapacityMatrix hospitals={hospitals} />
        </Section>
      </div>

      <Section title={`Referrals · ${active.length} active`}>
        <ReferralTable rows={referrals} names={names} />
      </Section>
    </div>
  );
}

function Metric({ label, children, warn }: { label: string; children: React.ReactNode; warn?: boolean }) {
  return (
    <div className="border-rule px-4 py-3 [&:not(:first-child)]:border-l">
      <div className={cx('label', warn && '!text-crit')}>{label}</div>
      <div className="num mt-1 text-3xl font-semibold leading-none">{children}</div>
    </div>
  );
}

/**
 * Schematic plot of the district from lat/lng (not a road map). Each hospital is a square sized by
 * its beds in the chosen ward; lines are live transfers (dashed saffron = offered, solid = accepted).
 */
function DistrictPlot({ hospitals, referrals, ward, ambulances }: { hospitals: Hospital[]; referrals: Referral[]; ward: Ward; ambulances: Ambulance[] }) {
  if (!hospitals.length) return <div className="aspect-[4/3] bg-sheet" />;
  const W = 640;
  const H = 440;
  const pad = 56;
  const lats = hospitals.map((h) => h.lat);
  const lngs = hospitals.map((h) => h.lng);
  const [minLat, maxLat, minLng, maxLng] = [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)];
  const x = (lng: number) => pad + ((lng - minLng) / (maxLng - minLng || 1)) * (W - 2 * pad);
  const y = (lat: number) => H - pad - ((lat - minLat) / (maxLat - minLat || 1)) * (H - 2 * pad);
  const byId = Object.fromEntries(hospitals.map((h) => [h.id, h]));
  const grid = Array.from({ length: 9 }, (_, i) => i);

  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full bg-sheet" role="img" aria-label={`District plot, ${ward} availability`}>
        {grid.map((i) => (
          <g key={i} stroke="var(--rule)" strokeWidth="1">
            <line x1={(W / 8) * i} y1={0} x2={(W / 8) * i} y2={H} />
            <line x1={0} y1={(H / 8) * i} x2={W} y2={(H / 8) * i} />
          </g>
        ))}
        {referrals.map((r) => {
          const a = byId[r.fromHospitalId];
          const b = r.toHospitalId ? byId[r.toHospitalId] : undefined;
          if (!a || !b) return null;
          const offered = r.state === 'SOFT_HOLD';
          return (
            <line key={r.id} x1={x(a.lng)} y1={y(a.lat)} x2={x(b.lng)} y2={y(b.lat)}
              stroke={offered ? 'var(--held)' : r.priority === 'P1' ? 'var(--crit)' : 'var(--ink)'}
              strokeWidth={2} strokeDasharray={offered ? '6 5' : undefined} />
          );
        })}
        {hospitals.map((h) => {
          const c = h.capacity[ward];
          const size = c ? 14 + Math.min(26, Math.sqrt(c.total) * 5) : 10;
          const full = c && c.available === 0;
          const cx_ = x(h.lng);
          const cy_ = y(h.lat);
          return (
            <g key={h.id}>
              <rect x={cx_ - size / 2} y={cy_ - size / 2} width={size} height={size}
                fill={!c ? 'var(--paper)' : full ? 'var(--crit)' : 'var(--free)'}
                fillOpacity={!c ? 1 : full ? 0.9 : 0.25 + 0.75 * Math.min(1, c.available / Math.max(1, c.total * 0.5))}
                stroke={!c ? 'var(--rule)' : full ? 'var(--crit)' : 'var(--free)'} strokeWidth={1.5} />
              <text x={cx_ + size / 2 + 6} y={cy_ - 2} fontFamily="IBM Plex Sans Condensed" fontWeight={600} fontSize={13} fill="var(--ink)">
                {h.short}
              </text>
              <text x={cx_ + size / 2 + 6} y={cy_ + 13} fontFamily="IBM Plex Mono" fontSize={11} fill={full ? 'var(--crit)' : 'var(--ink-3)'}>
                {c ? `${c.available}/${c.total} ${ward}` : `no ${ward}`}
                {c && c.held > 0 ? ` · ${c.held} held` : ''}
              </text>
            </g>
          );
        })}
        {/* ambulances last, so they sit on top of hospitals */}
        {ambulances.map((a) => {
          const busy = a.status !== 'free';
          const ax = x(Math.min(maxLng, Math.max(minLng, a.lng)));
          const ay = y(Math.min(maxLat, Math.max(minLat, a.lat)));
          return (
            <g key={a.id} transform={`translate(${ax} ${ay})`}>
              <title>{`Ambulance ${a.id} (${a.unitType}) · ${busy ? a.status.replace('_', ' ') : 'free'}`}</title>
              <rect x={-5} y={-5} width={10} height={10} transform="rotate(45)"
                fill={busy ? 'var(--action)' : 'var(--sheet)'} stroke={busy ? 'var(--action)' : 'var(--ink-3)'} strokeWidth={1.5} />
              {busy && <text x={9} y={4} fontFamily="IBM Plex Mono" fontSize={10} fill="var(--action)">{a.id}</text>}
            </g>
          );
        })}
      </svg>
      <figcaption className="mt-2 text-xs text-ink-3">
        Schematic from GPS positions, not a road map. Square size = {ward} beds; fill = share free; red = full.
        Dashed saffron = bed offered, solid = transfer accepted. ◆ = ambulance (filled = on a job).
      </figcaption>
    </figure>
  );
}

function CapacityMatrix({ hospitals }: { hospitals: Hospital[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] text-[13px]">
        <thead>
          <tr className="text-left">
            <th className="label pb-2 font-semibold">Hospital</th>
            {WARDS.map((w) => <th key={w} className="label pb-2 text-right font-semibold">{w}</th>)}
            <th className="label pb-2 text-right font-semibold">Vent</th>
            <th className="label pb-2 text-right font-semibold">O₂</th>
          </tr>
        </thead>
        <tbody>
          {hospitals.map((h) => (
            <tr key={h.id} className="border-t border-rule">
              <td className="py-2 pr-3">
                <div className="font-semibold">{h.short}</div>
                <div className="text-xs text-ink-3">{h.name}</div>
              </td>
              {WARDS.map((w) => {
                const c = h.capacity[w];
                if (!c) return <td key={w} className="num py-2 text-right text-ink-3">·</td>;
                return (
                  <td key={w} className="num py-2 pl-2 text-right align-top">
                    <span className={cx('font-semibold', c.available === 0 ? 'text-crit' : 'text-ink')}>{c.available}</span>
                    <span className="text-ink-3">/{c.total}</span>
                    {c.held > 0 && <div className="text-[11px] text-held">{c.held} held</div>}
                    <div className="ml-auto mt-1 flex h-[3px] w-12 overflow-hidden bg-rule">
                      <span className="bg-occ" style={{ width: `${(c.occupied / c.total) * 100}%` }} />
                      <span className="bg-held" style={{ width: `${(c.held / c.total) * 100}%` }} />
                    </div>
                  </td>
                );
              })}
              <td className={cx('num py-2 pl-2 text-right', (h.equipment.VENT?.working ?? 0) === 0 && 'text-crit')}>
                {h.equipment.VENT ? `${h.equipment.VENT.working}/${h.equipment.VENT.total}` : '·'}
              </td>
              <td className={cx('num py-2 pl-2 text-right', h.o2Hours < 6 && 'font-semibold text-crit')}>{h.o2Hours} h</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AlertsPanel({ alerts, onAck }: { alerts: Alert[]; onAck: () => Promise<void> }) {
  const act = useAction();
  const now = useNow(15_000);
  const open = alerts.filter((a) => !a.ackAt);
  const recent = alerts.filter((a) => a.ackAt).slice(0, 3);
  if (!alerts.length) return null;
  return (
    <section>
      <header className="mb-2 flex items-center gap-3">
        <h2 className={cx('label shrink-0', open.length ? '!text-crit' : '!text-ink-2')}>Alerts · {open.length} open</h2>
        <div className="h-px flex-1 bg-rule" />
        <span className="text-xs text-ink-3">also sent by email to the district officer</span>
      </header>
      <ul className="divide-y divide-rule border-y border-rule">
        {[...open, ...recent].map((a) => (
          <li key={a.id} className={cx('grid grid-cols-[6px_1fr_auto] gap-3 py-2.5', a.ackAt && 'opacity-50')}>
            <span className={cx('h-full', a.severity === 'red' ? 'bg-crit' : 'bg-held')} />
            <div className="min-w-0">
              <p className="text-[13px] font-semibold">{a.title}</p>
              <p className="text-xs text-ink-2">{a.detail}</p>
            </div>
            <div className="flex flex-col items-end gap-1 text-right">
              <span className="num text-xs text-ink-3">{ago(a.at, now)} ago</span>
              {a.ackAt ? (
                <span className="text-[11px] text-ink-3">seen by {a.ackBy}</span>
              ) : (
                <button className="label hover:!text-ink" disabled={!!act.busy}
                  onClick={() => act.run(a.id, async () => { await api.ackAlert(a.id); await onAck(); })}>
                  Acknowledge
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
