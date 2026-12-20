import type { Isbar, Referral } from '@shared/types';
import { hhmm } from '../lib/format';
import { Btn } from './ui';

export function IsbarSheet({
  referral,
  isbar,
  fromName,
  toName,
  printable = false,
}: {
  referral: Referral;
  isbar: Isbar | null | undefined;
  fromName: string;
  toName?: string;
  printable?: boolean;
}) {
  const hasContent =
    isbar &&
    (isbar.situation || isbar.background || isbar.assessment || isbar.recommendation || isbar.medsGiven.length > 0 || isbar.enRoute.length > 0);

  return (
    <div className="border border-rule bg-paper p-4 text-[13px] print:border-0 print:p-0">
      <div className="flex items-start justify-between gap-4 border-b border-rule pb-2">
        <div>
          <p className="label !text-ink">ISBAR Clinical Handover · {referral.id}</p>
          <p className="mt-0.5 font-semibold">
            {referral.priority} · {referral.patient.label}
            {referral.patient.spo2 !== undefined && ` · SpO₂ ${referral.patient.spo2}%`}
            {referral.patient.rr !== undefined && ` · RR ${referral.patient.rr}/min`}
          </p>
          <p className="text-xs text-ink-3">
            {fromName} → {toName ?? referral.toHospitalId ?? '—'}
            {referral.ambulanceId ? ` · Unit ${referral.ambulanceId}` : ''}
          </p>
        </div>
        {printable && (
          <Btn variant="ghost" className="print:hidden" onClick={() => window.print()}>
            Print sheet
          </Btn>
        )}
      </div>

      {!hasContent ? (
        <p className="mt-3 text-ink-3">No ISBAR handover notes recorded yet.</p>
      ) : (
        <div className="mt-3 space-y-3">
          <dl className="grid gap-2 sm:grid-cols-2">
            <Row label="S · Situation" text={isbar!.situation} />
            <Row label="B · Background" text={isbar!.background} />
            <Row label="A · Assessment" text={isbar!.assessment} />
            <Row label="R · Recommendation" text={isbar!.recommendation} />
          </dl>

          {isbar!.medsGiven.length > 0 && (
            <div className="border-t border-rule pt-2">
              <p className="label mb-1">Meds given at {fromName}</p>
              <ul className="space-y-1">
                {isbar!.medsGiven.map((m) => (
                  <li key={m.id} className="flex justify-between gap-2">
                    <span>
                      <b>{m.drug}</b> {m.dose}
                      {m.route ? ` (${m.route})` : ''}
                    </span>
                    <span className="num text-xs text-ink-3">
                      {hhmm(m.at)} · {m.by}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {isbar!.enRoute.length > 0 && (
            <div className="border-t border-rule pt-2">
              <p className="label mb-1">En-route treatment &amp; vitals</p>
              <ul className="space-y-1">
                {isbar!.enRoute.map((e) => (
                  <li key={e.id} className="flex justify-between gap-2">
                    <span>
                      <span className="label mr-1.5">{e.kind}</span>
                      {e.text}
                      {e.spo2 !== undefined && <span className="num text-ink-2"> · SpO₂ {e.spo2}%</span>}
                      {e.rr !== undefined && <span className="num text-ink-2"> · RR {e.rr}</span>}
                    </span>
                    <span className="num shrink-0 text-xs text-ink-3">
                      {hhmm(e.at)} · {e.by}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="text-[11px] text-ink-3">
            Last updated {hhmm(isbar!.updatedAt)} by {isbar!.updatedBy}
          </p>
        </div>
      )}
    </div>
  );
}

function Row({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <dt className="label">{label}</dt>
      <dd className={text ? 'mt-0.5 text-ink' : 'mt-0.5 text-ink-3'}>{text || '—'}</dd>
    </div>
  );
}
