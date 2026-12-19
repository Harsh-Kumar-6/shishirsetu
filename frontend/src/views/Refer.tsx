// Referring doctor (and hospital desk / control room): describe the patient, see ranked beds with
// reasons, hold one, and follow the transfer. Losing a race falls through to the next hospital.
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  CANCEL_REASONS,
  CANCEL_REASON_LABELS,
  PRIORITIES,
  WARDS,
  type Candidate,
  type CancelReasonCode,
  type Isbar,
  type MatchResult,
  type MedGiven,
  type Needs,
  type Priority,
  type Referral,
  type ScoreParts,
  type Ward,
} from '@shared/types';
import type { User } from '../lib/auth';
import { api, type TriageResult } from '../lib/api';
import { DEPARTMENTS, EQUIPMENT, STATE_LABEL, WARD_NAMES, ago, cx, hhmm, isActive, minsUntil } from '../lib/format';
import { useAction, useNow, usePoll } from '../lib/hooks';
import { BackBtn, Btn, Countdown, Empty, ErrorLine, PriorityTag, Section, StateTrack } from '../components/ui';
import { IsbarSheet } from '../components/IsbarSheet';

const PRIORITY_HELP: Record<Priority, string> = {
  P1: 'Critical · minutes matter',
  P2: 'Urgent · within the hour',
  P3: 'Semi-urgent',
  P4: 'Routine transfer',
};

const PARTS: { key: keyof ScoreParts; label: string }[] = [
  { key: 'eta', label: 'Road ETA' },
  { key: 'spare', label: 'Spare beds' },
  { key: 'specialist', label: 'Specialist' },
  { key: 'load6h', label: 'Load in 6 h' },
  { key: 'acceptFast', label: 'Answers fast' },
  { key: 'o2', label: 'O₂ reserve' },
];

const DEFAULT_WEIGHTS: ScoreParts = { eta: 0.35, spare: 0.2, specialist: 0.15, load6h: 0.15, acceptFast: 0.1, o2: 0.05 };

interface Form {
  label: string;
  age: string;
  sex: '' | 'M' | 'F' | 'O';
  spo2: string;
  rr: string;
  notes: string;
  ward: Ward;
  equipment: string[];
  department: string;
  priority: Priority;
  from: string;
}

const BLANK: Form = { label: '', age: '', sex: '', spo2: '', rr: '', notes: '', ward: 'ICU', equipment: [], department: '', priority: 'P2', from: '' };

export function Refer({ user }: { user: User }) {
  const isControl = user.roles.includes('ControlRoom');
  const [f, setF] = useState<Form>(BLANK);
  const [match, setMatch] = useState<MatchResult | null>(null);
  const [current, setCurrent] = useState<Referral | null>(null);
  const [prevForm, setPrevForm] = useState<Form | null>(null);
  const [note, setNote] = useState('');
  const [ai, setAi] = useState<TriageResult | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelCode, setCancelCode] = useState<CancelReasonCode>('PATIENT_STABILIZED');
  const [cancelNote, setCancelNote] = useState('');
  const act = useAction();
  const now = useNow(15_000);

  const district = usePoll(() => api.hospitals(), 15000);
  const names = useMemo(
    () => Object.fromEntries((district.data?.hospitals ?? []).map((h) => [h.id, h.name])),
    [district.data],
  );
  const mine = usePoll(() => api.referrals(), 4000, [], (m) => m.t === 'referral');
  const detail = usePoll(() => (current ? api.referral(current.id) : Promise.resolve(null)), 2000, [current?.id], (m) => m.t === 'referral' && m.id === current?.id);
  const live = detail.data?.referral ?? current;
  const fromId = isControl ? f.from : user.hospitalId ?? '';

  const needs: Needs = { ward: f.ward, equipment: f.equipment, department: f.department || undefined };
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));

  /** AI triage: note -> filled form -> ranked beds. The doctor still reviews and presses Refer. */
  function fillFromNote() {
    act.run('triage', async () => {
      if (isControl && !fromId) throw new Error('Choose the hospital the patient is at first');
      const r = await api.triage(note);
      const t = r.suggestion;
      const str = (v: number | null) => (v === null ? '' : String(v));
      const next: Form = {
        ...f,
        label: t.patientLabel,
        age: str(t.ageYears),
        sex: t.sex ?? '',
        spo2: str(t.spo2),
        rr: str(t.respRate),
        notes: note.trim(),
        ward: t.ward,
        equipment: t.equipment,
        department: t.department ?? '',
        priority: t.priority,
      };
      setF(next);
      setAi(r);
      setMatch(await api.match({ ward: next.ward, equipment: next.equipment, department: next.department || undefined }, next.priority, fromId));
    });
  }

  function findBeds(e?: FormEvent) {
    e?.preventDefault();
    act.run('match', async () => {
      if (!fromId) throw new Error('Choose the hospital the patient is at');
      setMatch(await api.match(needs, f.priority, fromId));
    });
  }

  /** Create the referral; the saga holds the bed (trying the doctor's pick first) and runs the offer cascade. */
  function refer(pick: Candidate) {
    act.run('refer', async () => {
      if (!f.label.trim()) throw new Error('Describe the patient first (e.g. “Child, 4 y, wheeze”)');
      const num = (s: string) => (s.trim() === '' ? undefined : Number(s));
      const { referral } = await api.createReferral({
        priority: f.priority,
        needs,
        fromHospitalId: isControl ? fromId : undefined,
        preferredHospitalId: pick.hospitalId,
        patient: {
          label: f.label.trim(),
          ageYears: num(f.age),
          sex: f.sex || undefined,
          spo2: num(f.spo2),
          rr: num(f.rr),
          notes: f.notes.trim() || undefined,
        },
      });
      setCurrent(referral);
      await mine.refresh();
    });
  }

  const after = (fn: () => Promise<unknown>) => async () => {
    await fn();
    await Promise.all([detail.refresh(), mine.refresh()]);
  };
  const skip = () => live && act.run('skip', after(() => api.skip(live.id)));
  const cancel = () =>
    live &&
    act.run('cancel', async () => {
      await api.cancel(live.id, { reasonCode: cancelCode, reason: cancelNote.trim() || undefined });
      setCancelOpen(false);
      setCancelNote('');
      await Promise.all([detail.refresh(), mine.refresh()]);
    });

  function startNew() {
    setF(BLANK);
    setPrevForm(null);
    setNote('');
    setAi(null);
    setMatch(null);
    setCurrent(null);
    setCancelOpen(false);
    act.setError(null);
  }

  function backFromReferral() {
    setCurrent(null);
    setCancelOpen(false);
    if (prevForm) {
      setF(prevForm);
      setPrevForm(null);
    }
    act.setError(null);
  }

  function open(r: Referral) {
    if (!current) setPrevForm(f);
    setCurrent(r);
    setCancelOpen(false);
    setMatch(null);
    setF((p) => ({ ...p, ward: r.needs.ward, equipment: r.needs.equipment, department: r.needs.department ?? '', priority: r.priority, label: r.patient.label, from: r.fromHospitalId }));
  }

  const lockedForm = !!live;
  const open_ = live && !['HANDED_OVER', 'CANCELLED'].includes(live.state);
  const excluded = live?.excluded ?? [];

  return (
    <div className="space-y-12">
      <div className="grid gap-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        {/* ---------- patient + needs */}
        <Section
          title={live ? `Referral ${live.id}` : 'New referral'}
          aside={
            live && (
              <div className="flex items-center gap-4">
                <BackBtn onClick={backFromReferral} label={match ? 'Back to ranked beds' : 'Back'} />
                <Btn variant="quiet" onClick={startNew}>Start a new referral</Btn>
              </div>
            )
          }
        >
          <form onSubmit={findBeds} className="space-y-6">
            {!live && (
              <div className="border-l-[3px] border-ink bg-sheet p-4">
                <div className="flex items-baseline justify-between">
                  <span className="label !text-ink-2">Clinical note</span>
                  <span className="text-[11px] text-ink-3">AI fills the form; you check it</span>
                </div>
                <textarea className="mt-2 w-full" rows={3} value={note} onChange={(e) => setNote(e.target.value)}
                  placeholder="Type or dictate, e.g. “4 yr old boy, sats 84% on room air, RR 48, chest indrawing, needs ventilation”" />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Btn type="button" variant="primary" busy={act.busy === 'triage'} disabled={note.trim().length < 8 || !!act.busy} onClick={fillFromNote}>
                    Fill from note
                  </Btn>
                  <Dictate onText={(t) => setNote((n) => (n ? n.trimEnd() + ' ' : '') + t)} />
                  {act.busy === 'triage' && <span className="text-xs text-ink-3">Reading the note…</span>}
                </div>
                {ai && <AiPanel r={ai} />}
              </div>
            )}
            <fieldset disabled={lockedForm} className="space-y-6 disabled:opacity-70">
              {isControl && (
                <label className="block">
                  <span className="label mb-1 block">Patient is at</span>
                  <select className="w-full" value={f.from} onChange={(e) => set('from', e.target.value)} required>
                    <option value="">Choose hospital…</option>
                    {(district.data?.hospitals ?? []).map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
                  </select>
                </label>
              )}
              <div>
                <span className="label mb-1 block">Patient</span>
                <input className="w-full" placeholder="e.g. Child, 4 y, severe wheeze" value={f.label} onChange={(e) => set('label', e.target.value)} />
                <div className="mt-2 grid grid-cols-4 gap-2">
                  <Field label="Age" suffix="y" value={f.age} onChange={(v) => set('age', v)} />
                  <Field label="SpO₂" suffix="%" value={f.spo2} onChange={(v) => set('spo2', v)} warn={f.spo2 !== '' && Number(f.spo2) < 90} />
                  <Field label="Resp. rate" suffix="/min" value={f.rr} onChange={(v) => set('rr', v)} warn={f.rr !== '' && Number(f.rr) > 40} />
                  <label>
                    <span className="label mb-1 block">Sex</span>
                    <select className="w-full" value={f.sex} onChange={(e) => set('sex', e.target.value as Form['sex'])}>
                      <option value="">–</option><option value="F">F</option><option value="M">M</option><option value="O">Other</option>
                    </select>
                  </label>
                </div>
                <textarea className="mt-2 w-full" rows={2} placeholder="Clinical notes: chest indrawing, on 6 L O₂…" value={f.notes} onChange={(e) => set('notes', e.target.value)} />
              </div>

              <div>
                <span className="label mb-1 block">Needs a bed in</span>
                <Segmented options={WARDS.map((w) => ({ value: w, label: w, title: WARD_NAMES[w] }))} value={f.ward} onChange={(v) => set('ward', v as Ward)} />
                <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px]">
                  {Object.entries(EQUIPMENT).map(([code, name]) => (
                    <label key={code} className="flex cursor-pointer items-center gap-2">
                      <input type="checkbox" className="accent-[var(--ink)]" checked={f.equipment.includes(code)}
                        onChange={(e) => set('equipment', e.target.checked ? [...f.equipment, code] : f.equipment.filter((x) => x !== code))} />
                      {name}
                    </label>
                  ))}
                  <select className="ml-auto" value={f.department} onChange={(e) => set('department', e.target.value)} aria-label="Specialist needed">
                    <option value="">No specialist needed</option>
                    {Object.entries(DEPARTMENTS).map(([code, name]) => <option key={code} value={code}>{name} on duty</option>)}
                  </select>
                </div>
              </div>

              <div>
                <span className="label mb-1 block">Priority</span>
                <Segmented options={PRIORITIES.map((p) => ({ value: p, label: p, title: PRIORITY_HELP[p] }))} value={f.priority} onChange={(v) => set('priority', v as Priority)} danger="P1" />
                <p className="mt-1 text-xs text-ink-3">{PRIORITY_HELP[f.priority]}</p>
              </div>
            </fieldset>
            {!live && <Btn type="submit" busy={act.busy === 'match'}>{match ? 'Refresh beds' : 'Find beds'}</Btn>}
          </form>
        </Section>

        {/* ---------- beds + tracking */}
        <div className="space-y-10">
          <ErrorLine>{act.error}</ErrorLine>
          {live && (
            <Section title="Transfer" aside={<span className="num">{live.id}</span>}>
              <div className="flex items-start justify-between gap-6">
                <div className="min-w-0 flex-1">
                  <p className="text-[15px]">
                    <PriorityTag p={live.priority} /> <span className="ml-1 font-semibold">{live.patient.label}</span>
                  </p>
                  <p className="mt-1 text-[13px] text-ink-2">
                    {names[live.fromHospitalId] ?? live.fromHospitalId} →{' '}
                    <b>{live.toHospitalId ? names[live.toHospitalId] ?? live.toHospitalId : live.state === 'MATCHING' ? 'finding…' : '—'}</b>
                  </p>
                </div>
                {live.state === 'SOFT_HOLD' && detail.data?.hold && <Countdown until={detail.data.hold.expiresAt} />}
              </div>
              <div className="mt-5"><StateTrack state={live.state} /></div>
              {live.ambulanceId && !['HANDED_OVER', 'CANCELLED'].includes(live.state) && <Transport r={live} now={now} />}

              {live.watch && (
                <p className={cx('mt-4 border-l-2 px-3 py-1 text-[13px]', live.watch.level === 2 ? 'border-crit text-crit' : 'border-held')}>
                  <b>Watchdog:</b> {live.watch.message}. The control room has been alerted.
                </p>
              )}
              {live.resumeState && (
                <p className="mt-4 border-l-2 border-held px-3 py-1 text-[13px]">
                  <b>Rerouting:</b> the bed was given to a walk-in. Ambulance {live.ambulanceId} keeps going while a new hospital is found.
                </p>
              )}
              {live.state === 'MATCHING' && (
                <p className="mt-5 flex items-center gap-2 text-[13px] text-ink-2">
                  <span className="pulse inline-block size-2 rounded-full bg-held" />
                  Holding the best free bed and offering it. If a hospital declines or doesn't answer in 3 minutes, the next one is offered automatically.
                </p>
              )}
              {live.state === 'SOFT_HOLD' && (
                <p className="mt-5 text-[13px] text-ink-2">
                  Bed held at {names[live.toHospitalId ?? ''] ?? 'the hospital'}. Waiting for them to accept; if they don't, the next hospital is offered automatically.
                </p>
              )}
              {live.state === 'ESCALATED' && (
                <p className="mt-5 border-l-2 border-crit px-3 py-1 text-[13px]">
                  <b className="text-crit">No hospital can take this patient right now.</b> The control room has been alerted; matching retries every minute as beds free up.
                </p>
              )}
              {excluded.length > 0 && (
                <p className="mt-3 text-xs text-ink-3">
                  Won't be offered again (declined or no answer): {excluded.map((h) => names[h] ?? h).join(', ')}
                </p>
              )}
              {live.state === 'CANCELLED' && (
                <p className="mt-5 border-l-2 border-crit bg-crit/5 px-3 py-2 text-[13px]">
                  <b className="text-crit">Cancelled</b>
                  {live.cancelReason ? `: ${live.cancelReason}` : '.'}
                  {live.cancelledBy && (
                    <span className="ml-1 text-ink-3">
                      (by {live.cancelledBy}
                      {live.cancelledAt ? ` at ${hhmm(live.cancelledAt)}` : ''})
                    </span>
                  )}
                </p>
              )}
              {open_ && (
                <div className="mt-5 space-y-3">
                  <div className="flex flex-wrap gap-2">
                    {live.state === 'SOFT_HOLD' && (
                      <Btn variant="ghost" busy={act.busy === 'skip'} disabled={!!act.busy} onClick={skip}>Try next hospital now</Btn>
                    )}
                    {!cancelOpen && (
                      <Btn variant="danger" disabled={!!act.busy} onClick={() => setCancelOpen(true)}>Cancel referral</Btn>
                    )}
                  </div>
                  {cancelOpen && (
                    <div className="border-l-[3px] border-crit bg-crit/5 p-3 text-[13px]">
                      <p className="label mb-2 !text-crit">Why are you cancelling? (shown to receiving desk &amp; crew)</p>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <select value={cancelCode} onChange={(e) => setCancelCode(e.target.value as CancelReasonCode)} aria-label="Cancel reason">
                          {CANCEL_REASONS.map((code) => (
                            <option key={code} value={code}>{CANCEL_REASON_LABELS[code]}</option>
                          ))}
                        </select>
                        <input
                          className="flex-1"
                          placeholder="Optional detail (e.g. SpO₂ improved to 96%)"
                          value={cancelNote}
                          onChange={(e) => setCancelNote(e.target.value)}
                        />
                      </div>
                      <div className="mt-2 flex items-center gap-3">
                        <Btn variant="danger" busy={act.busy === 'cancel'} disabled={!!act.busy} onClick={cancel}>Confirm cancel</Btn>
                        <BackBtn onClick={() => setCancelOpen(false)} label="Back · Keep referral" />
                      </div>
                    </div>
                  )}
                </div>
              )}
              {detail.data && (
                <IsbarEditor
                  referral={live}
                  isbar={detail.data.isbar ?? null}
                  fromName={names[live.fromHospitalId] ?? live.fromHospitalId}
                  toName={live.toHospitalId ? names[live.toHospitalId] ?? live.toHospitalId : undefined}
                  editable={!!open_}
                  onSave={async (body) => {
                    await api.saveIsbar(live.id, body);
                    await detail.refresh();
                  }}
                />
              )}
              {detail.data && <EventLog events={detail.data.events} />}
            </Section>
          )}

          {!live && (
            <Section
              title="Where can this patient go"
              aside={
                match && (
                  <div className="flex items-center gap-4">
                    <BackBtn onClick={() => setMatch(null)} label="Back to form" />
                    <span>{match.candidates.length} eligible · {match.rejected.length} ruled out</span>
                  </div>
                )
              }
            >
              {!match ? (
                <Empty>Fill in what the patient needs and press <b>Find beds</b>. Hospitals are filtered on free beds, on-duty specialists, working equipment and oxygen, then ranked.</Empty>
              ) : match.candidates.length === 0 ? (
                <Empty>No hospital in the district can take this patient right now. Call the control room.</Empty>
              ) : (
                <>
                  <ScoreKey w={match.weights ?? DEFAULT_WEIGHTS} priority={f.priority} />
                  <ol className="divide-y divide-rule border-y border-rule">
                    {match.candidates.map((c, i) => (
                      <li key={c.hospitalId} className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-4 py-4">
                        <span className="num text-2xl font-semibold text-ink-3">{i + 1}</span>
                        <div className="min-w-0">
                          <div className="flex items-baseline gap-3">
                            <span className="font-semibold">{c.name}</span>
                            <span className="num text-[13px] text-ink-2">{c.score.toFixed(2)}</span>
                            {c.etaSource && (
                              <span
                                className={cx(
                                  'px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                                  c.etaSource === 'road' ? 'bg-free/15 text-free' : 'bg-sheet text-ink-3',
                                )}
                                title={c.etaSource === 'road' ? 'Ranked using road traffic time' : 'Straight-line estimate fallback'}
                              >
                                {c.etaSource === 'road' ? 'road ETA' : 'est.'}
                              </span>
                            )}
                          </div>
                          <p className="text-[13px] text-ink-2">{c.why}</p>
                          <ScoreBar c={c} w={match.weights ?? DEFAULT_WEIGHTS} />
                        </div>
                        <Btn variant={i === 0 ? 'primary' : 'ghost'} busy={act.busy === 'refer'} disabled={!!act.busy} onClick={() => refer(c)}>
                          Refer here
                        </Btn>
                      </li>
                    ))}
                  </ol>
                  {match.rejected.length > 0 && (
                    <div className="mt-4">
                      <p className="label mb-1">Ruled out</p>
                      <ul className="text-[13px] text-ink-3">
                        {match.rejected.map((r) => (
                          <li key={r.hospitalId}><span className="text-ink-2 line-through decoration-ink-3">{r.name}</span> — {r.reason}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </Section>
          )}
        </div>
      </div>

      <Section title={isControl ? 'All referrals' : 'Referrals from and to this hospital'}>
        <ReferralTable rows={mine.data?.referrals ?? []} names={names} onOpen={open} selected={live?.id} />
      </Section>
    </div>
  );
}

/** Ambulance + ETAs under the state track (doctor and desk). */
export function Transport({ r, now }: { r: Referral; now: number }) {
  const toPickup = r.state === 'DISPATCHED';
  return (
    <div className="mt-4 grid grid-cols-[auto_1fr_1fr] items-end gap-x-6 border-t border-rule pt-3 text-[13px]">
      <div>
        <p className="label">Ambulance</p>
        <p className="num text-lg font-semibold">{r.ambulanceId}</p>
        <p className="num text-[11px] text-ink-3" title="Sign in as this crew to drive the transfer">crew.{r.ambulanceId}</p>
      </div>
      <div>
        <p className="label">{toPickup ? 'At pickup in' : 'Picked up'}</p>
        <p className="num text-lg font-semibold">{toPickup ? minsUntil(r.etaPickupAt, now) : '✓'}</p>
      </div>
      <div>
        <p className="label">Arrives</p>
        <p className="num text-lg font-semibold">
          {r.state === 'ARRIVED' ? 'arrived' : r.etaArrivalAt ? `${hhmm(r.etaArrivalAt)}` : '—'}
          {r.state !== 'ARRIVED' && r.etaArrivalAt && <span className="ml-2 text-xs font-normal text-ink-3">{minsUntil(r.etaArrivalAt, now)}</span>}
        </p>
      </div>
      <p className="col-span-3 mt-1 text-xs text-ink-3">{r.etaSource === 'road' ? 'Road route in current traffic, updated from the crew’s GPS.' : 'Straight-line estimate.'}</p>
    </div>
  );
}

/** What the AI decided, what the safety rules changed, and what the note leaves out. */
function AiPanel({ r }: { r: TriageResult }) {
  const t = r.suggestion;
  return (
    <div className="mt-4 border-t border-rule pt-3 text-[13px]">
      <p className="flex flex-wrap items-center gap-2">
        <PriorityTag p={t.priority} />
        <span className="font-semibold">{t.ward}</span>
        {t.equipment.length > 0 && <span className="text-ink-2">+ {t.equipment.map((e) => EQUIPMENT[e] ?? e).join(', ')}</span>}
        {t.department && <span className="text-ink-2">· {DEPARTMENTS[t.department] ?? t.department}</span>}
        <span className="ml-auto text-[11px] text-ink-3">Amazon Nova · {(r.latencyMs / 1000).toFixed(1)} s</span>
      </p>
      {t.reasons.length > 0 && (
        <ul className="mt-2 list-disc pl-5 text-ink-2">{t.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
      )}
      {r.adjustments.length > 0 && (
        <div className="mt-2">
          <p className="label">Safety rules changed</p>
          <ul className="mt-1 space-y-0.5">
            {r.adjustments.map((a, i) => <li key={i} className="border-l-2 border-held pl-2">{a}</li>)}
          </ul>
        </div>
      )}
      {t.missing.length > 0 && (
        <p className="mt-2 text-crit">Not in the note: {t.missing.join(', ')}. Add it below if you can.</p>
      )}
      <p className="mt-2 text-[11px] text-ink-3">Suggestion only. Check every field below before you refer; beds are allocated by rules, not by the AI.</p>
    </div>
  );
}

/** Browser speech-to-text (Chrome/Edge), Indian English. Hidden where unsupported. */
function Dictate({ onText }: { onText: (t: string) => void }) {
  const [on, setOn] = useState(false);
  const recRef = useRef<any>(null);
  const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  if (!SR) return null;
  function toggle() {
    if (on) {
      recRef.current?.stop();
      return;
    }
    const rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.continuous = true;
    rec.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) onText(e.results[i][0].transcript.trim());
    };
    rec.onend = () => setOn(false);
    rec.onerror = () => setOn(false);
    recRef.current = rec;
    rec.start();
    setOn(true);
  }
  return (
    <Btn type="button" variant={on ? 'danger' : 'ghost'} onClick={toggle}>
      {on ? <><span className="pulse inline-block size-2 rounded-full bg-crit" /> Stop dictating</> : 'Dictate'}
    </Btn>
  );
}

function Field({ label, suffix, value, onChange, warn }: { label: string; suffix: string; value: string; onChange: (v: string) => void; warn?: boolean }) {
  return (
    <label>
      <span className="label mb-1 block">{label}</span>
      <span className="relative block">
        <input className={cx('num w-full pr-9', warn && '!border-crit text-crit')} inputMode="decimal" value={value}
          onChange={(e) => onChange(e.target.value.replace(/[^\d.]/g, ''))} />
        <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-ink-3">{suffix}</span>
      </span>
    </label>
  );
}

function Segmented({ options, value, onChange, danger }: { options: { value: string; label: string; title?: string }[]; value: string; onChange: (v: string) => void; danger?: string }) {
  return (
    <div className="inline-flex" role="radiogroup">
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button key={o.value} type="button" role="radio" aria-checked={on} title={o.title} onClick={() => onChange(o.value)}
            className={cx(
              'num h-8 min-w-12 px-3 text-[13px] font-semibold',
              i > 0 && '-ml-px',
              on ? (o.value === danger ? 'relative bg-crit text-white' : 'relative bg-ink text-on-ink') : 'shadow-[inset_0_0_0_1px_var(--rule)] hover:text-ink text-ink-2',
            )}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

const SEG = ['bg-ink', 'bg-ink-2', 'bg-ink-3', 'bg-occ', 'bg-rule', 'bg-ink-2'];

/** Score as a stacked ruler: each segment is weight × part, so the full width (1.00) is a perfect hospital. */
function ScoreBar({ c, w }: { c: Candidate; w: ScoreParts }) {
  return (
    <div className="mt-2 flex h-[5px] w-full max-w-xs bg-sheet shadow-[inset_0_0_0_1px_var(--rule)]">
      {PARTS.map((p, i) => (
        <span key={p.key} className={SEG[i]} style={{ width: `${w[p.key] * c.parts[p.key] * 100}%` }} title={`${p.label}: ${Math.round(c.parts[p.key] * 100)}% × weight ${w[p.key]}`} />
      ))}
    </div>
  );
}

function ScoreKey({ w, priority }: { w: ScoreParts; priority: Priority }) {
  return (
    <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-3">
      {PARTS.map((p, i) => (
        <span key={p.key} className="flex items-center gap-1"><span className={cx('h-[5px] w-3', SEG[i])} />{p.label} {Math.round(w[p.key] * 100)}%</span>
      ))}
      {priority === 'P1' && <span className="font-semibold text-crit">P1: travel time weighted up</span>}
    </div>
  );
}

function IsbarEditor({
  referral,
  isbar,
  fromName,
  toName,
  editable,
  onSave,
}: {
  referral: Referral;
  isbar: Isbar | null;
  fromName: string;
  toName?: string;
  editable: boolean;
  onSave: (body: { situation: string; background: string; assessment: string; recommendation: string; medsGiven: Omit<MedGiven, 'by'>[] }) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [situation, setSituation] = useState('');
  const [background, setBackground] = useState('');
  const [assessment, setAssessment] = useState('');
  const [recommendation, setRecommendation] = useState('');
  const [meds, setMeds] = useState<Omit<MedGiven, 'by'>[]>([]);
  const [drug, setDrug] = useState('');
  const [dose, setDose] = useState('');
  const [route, setRoute] = useState('');
  const [saved, setSaved] = useState(false);
  const act = useAction();

  useEffect(() => {
    setSituation(isbar?.situation ?? `${referral.priority} · ${referral.patient.label}`);
    setBackground(isbar?.background ?? (referral.patient.notes ?? ''));
    setAssessment(
      isbar?.assessment ??
        [
          referral.patient.spo2 !== undefined ? `SpO₂ ${referral.patient.spo2}%` : null,
          referral.patient.rr !== undefined ? `RR ${referral.patient.rr}/min` : null,
          `needs ${referral.needs.ward}${referral.needs.equipment.length ? ' + ' + referral.needs.equipment.join(', ') : ''}`,
        ]
          .filter(Boolean)
          .join(' · '),
    );
    setRecommendation(isbar?.recommendation ?? '');
    setMeds(isbar?.medsGiven ?? []);
    setSaved(false);
  }, [referral.id, isbar?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const addMed = () => {
    if (!drug.trim() || !dose.trim()) return;
    setMeds((prev) => [...prev, { id: crypto.randomUUID(), drug: drug.trim(), dose: dose.trim(), route: route.trim() || undefined, at: new Date().toISOString() }]);
    setDrug('');
    setDose('');
    setRoute('');
    setSaved(false);
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    act.run('isbar', async () => {
      await onSave({ situation, background, assessment, recommendation, medsGiven: meds });
      setSaved(true);
    });
  };

  return (
    <div className="mt-6 border-t border-rule pt-4">
      <div className="flex items-center justify-between gap-2">
        <p className="label !text-ink-2">
          Clinical handover (ISBAR)
          {isbar && <span className="ml-2 font-normal text-ink-3">updated {hhmm(isbar.updatedAt)}</span>}
        </p>
        <Btn variant="quiet" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide' : editable ? 'Edit handover sheet' : 'View handover sheet'}
        </Btn>
      </div>
      {open && (
        <div className="mt-3 space-y-4">
          <BackBtn onClick={() => setOpen(false)} label="Back to transfer" />
          {editable ? (
            <form onSubmit={save} className="space-y-3 bg-sheet p-4 text-[13px]">
              <label className="block">
                <span className="label mb-1 block">S · Situation</span>
                <textarea className="w-full" rows={2} value={situation} onChange={(e) => { setSituation(e.target.value); setSaved(false); }} />
              </label>
              <label className="block">
                <span className="label mb-1 block">B · Background</span>
                <textarea className="w-full" rows={2} value={background} onChange={(e) => { setBackground(e.target.value); setSaved(false); }} />
              </label>
              <label className="block">
                <span className="label mb-1 block">A · Assessment (vitals / current state)</span>
                <textarea className="w-full" rows={2} value={assessment} onChange={(e) => { setAssessment(e.target.value); setSaved(false); }} />
              </label>
              <label className="block">
                <span className="label mb-1 block">R · Recommendation (what receiving team should prepare)</span>
                <textarea className="w-full" rows={2} value={recommendation} onChange={(e) => { setRecommendation(e.target.value); setSaved(false); }} />
              </label>

              <div className="border-t border-rule pt-3">
                <p className="label mb-2">Meds given at {fromName}</p>
                {meds.length > 0 && (
                  <ul className="mb-2 space-y-1">
                    {meds.map((m) => (
                      <li key={m.id} className="flex items-center justify-between gap-2 bg-paper px-2 py-1">
                        <span>
                          <b>{m.drug}</b> {m.dose}
                          {m.route ? ` (${m.route})` : ''}
                          <span className="num ml-2 text-xs text-ink-3">{hhmm(m.at)}</span>
                        </span>
                        <button type="button" className="text-xs text-crit hover:underline" onClick={() => { setMeds((p) => p.filter((x) => x.id !== m.id)); setSaved(false); }}>
                          remove
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <input className="min-w-[140px] flex-1" placeholder="Drug (e.g. Salbutamol neb)" value={drug} onChange={(e) => setDrug(e.target.value)} />
                  <input className="w-28" placeholder="Dose (2.5 mg)" value={dose} onChange={(e) => setDose(e.target.value)} />
                  <input className="w-24" placeholder="Route (IV/IM)" value={route} onChange={(e) => setRoute(e.target.value)} />
                  <Btn type="button" variant="ghost" onClick={addMed} disabled={!drug.trim() || !dose.trim()}>Add med</Btn>
                </div>
              </div>

              <ErrorLine>{act.error}</ErrorLine>
              <div className="flex items-center gap-3 pt-1">
                <Btn type="submit" variant="primary" busy={!!act.busy}>Save handover sheet</Btn>
                {saved && <span className="text-xs text-free">Saved &amp; shared with crew and receiving desk</span>}
              </div>
            </form>
          ) : null}

          <IsbarSheet referral={referral} isbar={isbar} fromName={fromName} toName={toName} printable />
        </div>
      )}
    </div>
  );
}

function EventLog({ events }: { events: { at: string; from: string | null; to: string; by: string; detail?: string }[] }) {
  return (
    <div className="mt-6">
      <p className="label mb-1">Log · every change is recorded, nothing is overwritten</p>
      <table className="w-full text-[12px]">
        <tbody>
          {events.map((e, i) => (
            <tr key={i} className="border-t border-rule align-top">
              <td className="num w-16 py-1.5 text-ink-3">{hhmm(e.at)}</td>
              <td className="num w-40 py-1.5">{e.from ? `${STATE_LABEL[e.from as keyof typeof STATE_LABEL]} → ` : ''}{STATE_LABEL[e.to as keyof typeof STATE_LABEL]}</td>
              <td className="py-1.5 text-ink-2">{e.detail}</td>
              <td className="num py-1.5 text-right text-ink-3">{e.by}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReferralTable({ rows, names, onOpen, selected }: { rows: Referral[]; names: Record<string, string>; onOpen?: (r: Referral) => void; selected?: string }) {
  const now = useNow(5000);
  if (!rows.length) return <Empty>No referrals yet.</Empty>;
  const sorted = [...rows].sort((a, b) => Number(isActive(b.state)) - Number(isActive(a.state)) || b.updatedAt.localeCompare(a.updatedAt));
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-[13px]">
        <thead>
          <tr className="text-left">
            {['', 'ID', 'Patient', 'From', 'To', 'Status', 'Updated'].map((h) => <th key={h} className="label pb-2 font-semibold">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.id} onClick={() => onOpen?.(r)}
              className={cx('border-t border-rule', onOpen && 'cursor-pointer hover:bg-sheet', selected === r.id && 'bg-sheet', !isActive(r.state) && 'text-ink-3')}>
              <td className="py-2 pr-2"><PriorityTag p={r.priority} /></td>
              <td className="num py-2 pr-3">{r.id}</td>
              <td className="py-2 pr-3">{r.patient.label}</td>
              <td className="py-2 pr-3">{names[r.fromHospitalId] ?? r.fromHospitalId}</td>
              <td className="py-2 pr-3">{r.toHospitalId ? names[r.toHospitalId] ?? r.toHospitalId : '—'}</td>
              <td className={cx('py-2 pr-3 font-semibold', r.state === 'SOFT_HOLD' && 'text-held', r.state === 'HANDED_OVER' && 'text-free', r.state === 'ESCALATED' && 'text-crit')}>
                {STATE_LABEL[r.state]}
                {r.state === 'CANCELLED' && r.cancelReason && (
                  <div className="text-[11px] font-normal text-ink-3">{r.cancelReason}</div>
                )}
                {r.watch && (
                  <span className={cx('ml-2 px-1.5 py-0.5 text-[11px] font-semibold', r.watch.level === 2 ? 'bg-crit text-white' : 'text-held shadow-[inset_0_0_0_1px_var(--held)]')}>
                    {r.watch.message}
                  </span>
                )}
              </td>
              <td className="num py-2 text-ink-3">{ago(r.updatedAt, now)} ago</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
