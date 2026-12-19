import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { Capacity, Priority, ReferralState } from '@shared/types';
import { cx, mmss, STATE_LABEL } from '../lib/format';
import { useNow } from '../lib/hooks';

export function Wordmark({ size = 'md' }: { size?: 'md' | 'lg' }) {
  const lg = size === 'lg';
  return (
    <div className="flex items-baseline gap-2 leading-none">
      <span className={cx('font-cond font-bold tracking-tight', lg ? 'text-4xl' : 'text-lg')}>ShishirSetu</span>
      <span lang="hi" className={cx('font-deva text-ink-3', lg ? 'text-xl' : 'text-sm')}>
        शिशिर सेतु
      </span>
    </div>
  );
}

/** Labelled section with a hairline running to the right edge. */
export function Section({
  title,
  aside,
  children,
  className,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={className}>
      <header className="mb-3 flex items-center gap-3">
        <h2 className="label shrink-0 !text-ink-2">{title}</h2>
        <div className="h-px flex-1 bg-rule" />
        {aside && <div className="shrink-0 text-xs text-ink-3">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

/** One cell per bed: grey filled = occupied, saffron hatched = held, green outline = free. */
export function BedStrip({ cap, dense, large }: { cap: Capacity; dense?: boolean; large?: boolean }) {
  const small = !large && (dense || cap.total > 30);
  const cell = large ? 'h-12 w-7' : small ? 'h-3 w-[6px]' : 'h-[14px] w-[9px]';
  const cells: ('o' | 'h' | 'f')[] = [
    ...Array(Math.max(0, cap.occupied)).fill('o'),
    ...Array(Math.max(0, cap.held)).fill('h'),
    ...Array(Math.max(0, cap.available)).fill('f'),
  ];
  return (
    <div
      className={cx('flex flex-wrap', large ? 'gap-2' : small ? 'gap-[2px]' : 'gap-[3px]')}
      role="img"
      aria-label={`${cap.occupied} occupied, ${cap.held} held, ${cap.available} free of ${cap.total}`}
    >
      {cells.map((c, i) => (
        <span
          key={i}
          className={cx(
            cell,
            c === 'o' && 'bg-occ',
            c === 'h' && 'hatch',
            c === 'f' && (large ? 'shadow-[inset_0_0_0_2px_var(--free)]' : 'shadow-[inset_0_0_0_1.5px_var(--free)]'),
          )}
        />
      ))}
    </div>
  );
}

export function BedLegend() {
  return (
    <div className="flex items-center gap-4 text-xs text-ink-3">
      <span className="flex items-center gap-1.5"><span className="h-3 w-2 bg-occ" /> occupied</span>
      <span className="flex items-center gap-1.5"><span className="hatch h-3 w-2" /> held for incoming</span>
      <span className="flex items-center gap-1.5"><span className="h-3 w-2 shadow-[inset_0_0_0_1.5px_var(--free)]" /> free</span>
    </div>
  );
}

export function PriorityTag({ p }: { p: Priority }) {
  return (
    <span
      className={cx(
        'num inline-flex h-5 min-w-7 items-center justify-center px-1 text-[11px] font-semibold',
        p === 'P1' && 'bg-crit text-white',
        p === 'P2' && 'text-held shadow-[inset_0_0_0_1.5px_var(--held)]',
        (p === 'P3' || p === 'P4') && 'text-ink-2 shadow-[inset_0_0_0_1px_var(--ink-3)]',
      )}
      title={{ P1: 'Critical', P2: 'Urgent', P3: 'Semi-urgent', P4: 'Routine' }[p]}
    >
      {p}
    </span>
  );
}

const TRACK: ReferralState[] = ['MATCHING', 'SOFT_HOLD', 'CONFIRMED', 'DISPATCHED', 'IN_TRANSIT', 'HANDED_OVER'];
const TRACK_POS: Partial<Record<ReferralState, number>> = {
  CREATED: 0, TRIAGED: 0, MATCHING: 0, ESCALATED: 0, SOFT_HOLD: 1, CONFIRMED: 2,
  DISPATCHED: 3, PICKED_UP: 4, IN_TRANSIT: 4, ARRIVED: 4, REROUTING: 4, HANDED_OVER: 5,
};

/** Referral progress drawn as stations on a line. */
export function StateTrack({ state }: { state: ReferralState }) {
  const pos = TRACK_POS[state] ?? 0;
  const cancelled = state === 'CANCELLED';
  const off = state === 'ESCALATED' || state === 'REROUTING';
  return (
    <div>
      <ol className="flex items-start">
        {TRACK.map((s, i) => {
          const done = !cancelled && i < pos;
          const here = !cancelled && i === pos;
          return (
            <li key={s} className="flex flex-1 flex-col items-start last:flex-none">
              <div className="flex w-full items-center">
                <span
                  className={cx(
                    'block size-3 shrink-0 rounded-full',
                    done && 'bg-ink',
                    here && (off ? 'bg-crit' : state === 'HANDED_OVER' ? 'bg-free' : 'pulse bg-held'),
                    !done && !here && 'shadow-[inset_0_0_0_1.5px_var(--rule)]',
                  )}
                />
                {i < TRACK.length - 1 && <span className={cx('h-[2px] flex-1', done ? 'bg-ink' : 'bg-rule')} />}
              </div>
              <span className={cx('mt-1.5 pr-2 text-[11px] leading-tight', here ? 'font-semibold text-ink' : 'text-ink-3')}>
                {here ? STATE_LABEL[state] : STATE_LABEL[s]}
              </span>
            </li>
          );
        })}
      </ol>
      {(cancelled || off) && (
        <p className="mt-2 text-xs font-semibold text-crit">{STATE_LABEL[state]}</p>
      )}
    </div>
  );
}

/** mm:ss with a draining bar; vermillion in the last 30 s. */
export function Countdown({ until, totalSec = 180 }: { until: string; totalSec?: number }) {
  const now = useNow(250);
  const left = (new Date(until).getTime() - now) / 1000;
  const urgent = left < 30;
  return (
    <div className="w-24">
      <div className={cx('num text-2xl font-semibold leading-none', urgent ? 'text-crit' : 'text-ink')}>
        {left > 0 ? mmss(left) : 'expired'}
      </div>
      <div className="mt-1.5 h-[2px] w-full bg-rule">
        <div
          className={cx('h-full transition-[width] duration-200', urgent ? 'bg-crit' : 'bg-held')}
          style={{ width: `${Math.max(0, Math.min(100, (left / totalSec) * 100))}%` }}
        />
      </div>
    </div>
  );
}

type BtnVariant = 'primary' | 'accept' | 'danger' | 'ghost' | 'quiet';

export function Btn({
  variant = 'primary',
  busy,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; busy?: boolean }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={cx(
        'inline-flex h-9 items-center justify-center gap-2 rounded-xs px-4 text-[13px] font-semibold',
        'transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        variant === 'primary' && 'bg-ink text-on-ink hover:bg-ink-2',
        variant === 'accept' && 'bg-free text-white hover:brightness-110',
        variant === 'danger' && 'text-crit shadow-[inset_0_0_0_1.5px_var(--crit)] hover:bg-crit hover:text-white',
        variant === 'ghost' && 'text-ink shadow-[inset_0_0_0_1px_var(--rule)] hover:shadow-[inset_0_0_0_1px_var(--ink)]',
        variant === 'quiet' && 'h-auto px-0 text-action underline-offset-4 hover:underline',
        className,
      )}
    >
      {busy ? <span className="num">…</span> : children}
    </button>
  );
}

/** Square − / + pair for bed and equipment counts. */
export function Stepper({
  onDec,
  onInc,
  disabled,
  decLabel,
  incLabel,
}: {
  onDec: () => void;
  onInc: () => void;
  disabled?: boolean;
  decLabel: string;
  incLabel: string;
}) {
  const b = 'num grid size-7 place-items-center text-base shadow-[inset_0_0_0_1px_var(--rule)] hover:shadow-[inset_0_0_0_1px_var(--ink)] disabled:opacity-30';
  return (
    <div className="flex">
      <button className={b} onClick={onDec} disabled={disabled} aria-label={decLabel} title={decLabel}>−</button>
      <button className={cx(b, '-ml-px')} onClick={onInc} disabled={disabled} aria-label={incLabel} title={incLabel}>+</button>
    </div>
  );
}

export function ErrorLine({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="border-l-2 border-crit bg-crit/5 px-3 py-2 text-[13px] text-crit">
      {children}
    </p>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="border border-dashed border-rule px-4 py-6 text-center text-[13px] text-ink-3">{children}</p>;
}

/** Consistent inline back navigation for tabs, sub-views, and expandable panels. */
export function BackBtn({
  onClick,
  label = 'Back',
  className,
}: {
  onClick: () => void;
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx(
        'inline-flex items-center gap-1 text-[12px] font-semibold text-ink-2 transition-colors hover:text-ink print:hidden',
        className,
      )}
    >
      <span aria-hidden="true">←</span>
      <span>{label}</span>
    </button>
  );
}
