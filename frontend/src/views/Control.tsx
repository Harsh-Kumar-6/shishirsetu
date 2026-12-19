// District control room: the whole district on one screen. Night-shift theme by default.
import { Fragment, useMemo, useState, type FormEvent } from 'react';
import { WARDS, type Ambulance, type Hospital, type Referral, type Ward } from '@shared/types';
import { api, type Alert, type CopilotAnswer, type Forecast } from '../lib/api';
import { ago, cx, hhmm, isActive } from '../lib/format';
import { useAction, useNow, usePoll } from '../lib/hooks';
import { BedLegend, Btn, ErrorLine, Section } from '../components/ui';
import { ReferralTable } from './Refer';

export function Control() {
  const district = usePoll(() => api.hospitals(), 4000, [], (m) => m.t === 'hospital');
  const refs = usePoll(() => api.referrals(), 3000, [], (m) => m.t === 'referral');
  const amb = usePoll(() => api.ambulances(), 5000, [], (m) => m.t === 'ambulance');
  const alerts = usePoll(() => api.alerts(), 8000, [], (m) => m.t === 'alert');
  const ambulances = amb.data?.ambulances ?? [];
  const [focusWard, setFocusWard] = useState<Ward>('PICU');
  const [highlight, setHighlight] = useState<CopilotAnswer['highlights'] | null>(null);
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

      <Copilot onHighlight={setHighlight} />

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
          <DistrictPlot hospitals={hospitals} referrals={active} ward={focusWard} ambulances={ambulances} highlight={highlight} />
        </Section>

        <Section title="Capacity by hospital" aside={<BedLegend />}>
          <CapacityMatrix hospitals={hospitals} />
        </Section>
      </div>

      <SurgeOutlook hospitals={hospitals} />

      <Fleet ambulances={ambulances} referrals={active} names={names} />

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
function DistrictPlot({ hospitals, referrals, ward, ambulances, highlight }: { hospitals: Hospital[]; referrals: Referral[]; ward: Ward; ambulances: Ambulance[]; highlight: CopilotAnswer['highlights'] | null }) {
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
          const lit = highlight?.hospitalIds.includes(h.id);
          return (
            <g key={h.id}>
              {lit && <rect x={cx_ - size / 2 - 7} y={cy_ - size / 2 - 7} width={size + 14} height={size + 14} fill="none" stroke="var(--action)" strokeWidth={2.5} strokeDasharray="4 3" />}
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
              {highlight?.ambulanceIds.includes(a.id) && <circle r={12} fill="none" stroke="var(--action)" strokeWidth={2} />}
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

const pct = (x: number) => `${Math.round(x * 100)}%`;
const tone = (x: number) => (x >= 0.95 ? 'text-crit' : x >= 0.85 ? 'text-held' : 'text-ink');
const RISK_LABEL = { normal: 'Normal', raised: 'Raised', high: 'High', severe: 'Severe' } as const;

/** Section 12: live air + cold -> respiratory risk -> which wards fill up next. Plus a what-if. */
function SurgeOutlook({ hospitals }: { hospitals: Hospital[] }) {
  const live = usePoll(() => api.forecast(), 60_000, [], (m) => m.t === 'forecast');
  const act = useAction();
  const [whatIf, setWhatIf] = useState<Forecast | null>(null);
  const [aqi, setAqi] = useState('450');
  const [cold, setCold] = useState('6');
  const f = whatIf ?? live.data?.forecast ?? null;
  const names = Object.fromEntries(hospitals.map((h) => [h.id, h.short]));

  const rows = f
    ? hospitals
        .map((h) => ({ h, cells: (['ICU', 'PICU', 'HDU'] as Ward[]).map((w) => f.wards[`${h.id}#${w}`]) }))
        .filter((r) => r.cells.some(Boolean))
        .sort((a, b) => Math.max(...b.cells.map((c) => c?.h24 ?? 0)) - Math.max(...a.cells.map((c) => c?.h24 ?? 0)))
    : [];

  return (
    <Section
      title={<>Winter surge outlook{f?.whatIf && <span className="ml-2 bg-held px-1.5 py-0.5 text-[10px] text-white">WHAT-IF</span>}</>}
      aside={f && (f.whatIf ? 'scenario: not saved, not used for referrals' : `updated ${hhmm(f.at)} · air and temperature from Open-Meteo`)}
    >
      {!f && !live.data && !live.error ? (
        <p className="label">Loading forecast…</p>
      ) : !f ? (
        <Btn variant="ghost" busy={act.busy === 'run'} onClick={() => act.run('run', async () => { await api.runForecast(); await live.refresh(); })}>
          Run the first forecast
        </Btn>
      ) : (
        <div className="grid gap-8 xl:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
          <div className="space-y-5">
            <div className="grid grid-cols-3 border-y border-rule">
              <Metric label="AQI (CPCB)" warn={(f.env.aqi ?? 0) > 200}>
                {f.env.aqi ?? '—'}
                <span className="ml-1 text-xs font-normal text-ink-3">{f.env.category}</span>
              </Metric>
              <Metric label="Night low">{f.env.nightMinC ?? '—'}<span className="text-base text-ink-3">°C</span></Metric>
              <Metric label="Respiratory load" warn={f.risk === 'high' || f.risk === 'severe'}>
                ×{f.multiplier.toFixed(2)}
                <span className="ml-1 text-xs font-normal text-ink-3">{RISK_LABEL[f.risk]}</span>
              </Metric>
            </div>
            {f.env.source === 'open-meteo' && (
              <p className="text-xs text-ink-3">
                PM2.5 {f.env.pm25Now} µg/m³ now, up to {f.env.pm25Next24Max} in the next 24 h; {f.env.tempNowC} °C now.
                Each AQI point above 100 adds 0.15% to respiratory admissions, each °C below 12 at night adds 4%.
              </p>
            )}
            {f.env.source === 'unavailable' && <p className="text-xs text-crit">Air and weather feed unavailable: trends only.</p>}
            {f.fillingNext.length > 0 ? (
              <div className="border-l-[3px] border-held px-3 py-2 text-[13px]">
                <p className="font-semibold">Expected full within 6 h</p>
                <p className="text-ink-2">{f.fillingNext.map((x) => `${names[x.hospitalId] ?? x.hospitalId} ${x.ward} (${pct(x.h6)})`).join(' · ')}</p>
                <p className="mt-1 text-xs text-ink-3">New referrals are already ranked away from these. Consider surge beds.</p>
              </div>
            ) : (
              <p className="text-[13px] text-ink-2">No critical-care ward is expected to fill in the next 6 h.</p>
            )}

            <form className="flex flex-wrap items-end gap-2 border-t border-rule pt-4"
              onSubmit={(e) => { e.preventDefault(); act.run('whatif', async () => setWhatIf((await api.runForecast({ aqi: Number(aqi), nightMinC: Number(cold) })).forecast)); }}>
              <label><span className="label mb-1 block">What if AQI</span><input className="num w-20" value={aqi} onChange={(e) => setAqi(e.target.value)} inputMode="numeric" /></label>
              <label><span className="label mb-1 block">Night low °C</span><input className="num w-20" value={cold} onChange={(e) => setCold(e.target.value)} inputMode="numeric" /></label>
              <Btn type="submit" variant="ghost" busy={act.busy === 'whatif'}>Run what-if</Btn>
              {whatIf ? (
                <Btn type="button" variant="quiet" onClick={() => setWhatIf(null)}>Back to live</Btn>
              ) : (
                <Btn type="button" variant="quiet" disabled={!!act.busy} onClick={() => act.run('run', async () => { await api.runForecast(); await live.refresh(); })}>Refresh live</Btn>
              )}
            </form>
          </div>

          <div className="overflow-x-auto">
            <p className="label mb-2">Who fills up next · beds in use now → in 6 h → in 24 h</p>
            <table className="w-full min-w-[520px] text-[13px]">
              <thead>
                <tr className="text-left">
                  <th className="label pb-2 font-semibold">Hospital</th>
                  {['ICU', 'PICU', 'HDU'].map((w) => <th key={w} className="label pb-2 font-semibold">{w}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ h, cells }) => (
                  <tr key={h.id} className="border-t border-rule">
                    <td className="py-2 pr-3 font-semibold">{h.short}</td>
                    {cells.map((c, i) => (
                      <td key={i} className="py-2 pr-3">
                        {c ? (
                          <div>
                            <span className="num">
                              <span className={tone(c.now)}>{pct(c.now)}</span>
                              <span className="text-ink-3"> → </span>
                              <span className={tone(c.h6)}>{pct(c.h6)}</span>
                              <span className="text-ink-3"> → </span>
                              <span className={cx('font-semibold', tone(c.h24))}>{pct(c.h24)}</span>
                            </span>
                            <div className="mt-1 flex h-[3px] w-28 bg-rule" title={`${pct(c.h24)} in 24 h`}>
                              <span className={c.h24 >= 0.95 ? 'bg-crit' : c.h24 >= 0.85 ? 'bg-held' : 'bg-free'} style={{ width: `${Math.min(100, c.h24 * 100)}%` }} />
                            </div>
                          </div>
                        ) : <span className="text-ink-3">·</span>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-ink-3">
              Rule-based model (not trained): current occupancy + weather-driven extra admissions + the ward's own trend over the last hours. Over 100% = demand beyond beds.
            </p>
          </div>
        </div>
      )}
    </Section>
  );
}

const SUGGESTIONS = [
  'Where can a ventilated child from Civil Hospital A go within 30 minutes?',
  'Which critical-care wards fill up first tonight?',
  'Is any transfer at risk right now?',
  'Which free ambulance is closest to Civil Hospital A?',
];

/** **bold** only: the copilot's answers are short plain text. */
function Rich({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') ? <b key={i}>{p.slice(2, -2)}</b> : <Fragment key={i}>{p}</Fragment>))}</>;
}

/** Section 13: ask the board in plain language. Read-only answers from live data; the map highlights them. */
function Copilot({ onHighlight }: { onHighlight: (h: CopilotAnswer['highlights'] | null) => void }) {
  const [q, setQ] = useState('');
  const [turns, setTurns] = useState<{ q: string; a?: CopilotAnswer; error?: string }[]>([]);
  const act = useAction();

  function ask(question: string, e?: FormEvent) {
    e?.preventDefault();
    const text = question.trim();
    if (text.length < 3 || act.busy) return;
    setQ('');
    const history = turns.filter((t) => t.a).slice(-3).flatMap((t) => [
      { role: 'user' as const, text: t.q },
      { role: 'assistant' as const, text: t.a!.answer },
    ]);
    setTurns((ts) => [...ts, { q: text }]);
    act.run('ask', async () => {
      try {
        const a = await api.copilot(text, history);
        setTurns((ts) => ts.map((t, i) => (i === ts.length - 1 ? { ...t, a } : t)));
        onHighlight(a.highlights.hospitalIds.length || a.highlights.ambulanceIds.length ? a.highlights : null);
      } catch (err) {
        setTurns((ts) => ts.map((t, i) => (i === ts.length - 1 ? { ...t, error: (err as Error).message } : t)));
      }
    });
  }

  return (
    <Section title="Ask the board" aside="read-only · answers from live data · Amazon Nova">
      <div className="space-y-3">
        {turns.slice(-3).map((t, i) => (
          <div key={i} className="text-[13px]">
            <p className="font-semibold text-ink-2">› {t.q}</p>
            {t.a ? (
              <div className="mt-1 border-l-[3px] border-action pl-3">
                <p className="text-[14px] leading-relaxed"><Rich text={t.a.answer} /></p>
                <p className="mt-1 text-[11px] text-ink-3">
                  checked: {t.a.tools.map((x) => x.summary).join(' · ') || 'nothing (answered from the rules)'} · {(t.a.latencyMs / 1000).toFixed(1)} s
                  {t.a.highlights.hospitalIds.length > 0 && ' · highlighted on the map'}
                </p>
              </div>
            ) : t.error ? (
              <p className="mt-1 text-crit">{t.error}</p>
            ) : (
              <p className="mt-1 flex items-center gap-2 text-ink-3"><span className="pulse inline-block size-2 rounded-full bg-action" /> checking live data…</p>
            )}
          </div>
        ))}
        <form onSubmit={(e) => ask(q, e)} className="flex gap-2">
          <input className="flex-1" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about beds, transfers, ambulances or tonight's surge…" maxLength={500} />
          <Btn type="submit" busy={act.busy === 'ask'} disabled={q.trim().length < 3}>Ask</Btn>
          {turns.length > 0 && <Btn type="button" variant="ghost" onClick={() => { setTurns([]); onHighlight(null); }}>Clear</Btn>}
        </form>
        {turns.length === 0 && (
          <div className="flex flex-wrap gap-2">
            {SUGGESTIONS.map((x) => (
              <button key={x} onClick={() => ask(x)} className="px-2.5 py-1 text-left text-[12px] text-ink-2 shadow-[inset_0_0_0_1px_var(--rule)] hover:text-ink hover:shadow-[inset_0_0_0_1px_var(--ink)]">
                {x}
              </button>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}

const UNIT_STATUS: Record<string, string> = { free: 'Free', to_pickup: 'To pickup', with_patient: 'Patient on board', at_hospital: 'At hospital' };

/** Every ambulance, its crew login, and its job: which crew to sign in as for a transfer. */
function Fleet({ ambulances, referrals, names }: { ambulances: Ambulance[]; referrals: Referral[]; names: Record<string, string> }) {
  const now = useNow(15_000);
  const jobs = Object.fromEntries(referrals.filter((r) => r.ambulanceId).map((r) => [r.ambulanceId!, r]));
  const sorted = [...ambulances].sort((a, b) => Number(a.status === 'free') - Number(b.status === 'free') || a.id.localeCompare(b.id));
  return (
    <Section title={`Ambulances · ${ambulances.filter((a) => a.status !== 'free').length} on jobs`} aside="nearest free unit is dispatched; sign in as its crew to drive it">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-[13px]">
          <thead>
            <tr className="text-left">
              {['Unit', 'Crew login', 'Status', 'Job', 'Arrives'].map((h) => <th key={h} className="label pb-2 font-semibold">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {sorted.map((a) => {
              const r = jobs[a.id];
              return (
                <tr key={a.id} className={cx('border-t border-rule', a.status === 'free' && 'text-ink-3')}>
                  <td className="num py-2 pr-3 font-semibold">{a.id} <span className="font-normal text-ink-3">{a.unitType}</span></td>
                  <td className="num py-2 pr-3">crew.{a.id}</td>
                  <td className={cx('py-2 pr-3', a.status !== 'free' && 'font-semibold text-action')}>{UNIT_STATUS[a.status] ?? a.status}</td>
                  <td className="py-2 pr-3">
                    {r ? <><span className="num">{r.id}</span> · {names[r.fromHospitalId] ?? r.fromHospitalId} → {r.toHospitalId ? names[r.toHospitalId] ?? r.toHospitalId : 'rerouting'}</> : '—'}
                  </td>
                  <td className="num py-2">{r?.etaArrivalAt ? `${hhmm(r.etaArrivalAt)} (${Math.max(0, Math.round((new Date(r.etaArrivalAt).getTime() - now) / 60_000))} min)` : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}
