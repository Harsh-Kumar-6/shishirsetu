// Pure decision rules for the watchdog and the over-commit protocol (unit-tested, no I/O).
import type { Referral, ReferralState } from '../shared/types';

// ---------------------------------------------------------------- over-commit
/** How far along a transfer is: the further along, the less we want to take its bed away. */
const PROGRESS: Partial<Record<ReferralState, number>> = {
  SOFT_HOLD: 0, // offered, nobody has committed yet
  CONFIRMED: 1, // accepted, no ambulance yet
  DISPATCHED: 2, // ambulance going to pickup, patient not on board
  PICKED_UP: 3,
  IN_TRANSIT: 3,
  ARRIVED: 4, // at the door: never bumped
};

/**
 * A walk-in needs a bed but every free bed is held. Keep the holds closest to arrival; bump the one
 * furthest from arriving (least progress, then latest ETA). Patients already at the door are never bumped.
 */
export function pickBumpVictim(holders: Referral[]): Referral | null {
  const eligible = holders.filter((r) => (PROGRESS[r.state] ?? 99) < 4);
  if (!eligible.length) return null;
  const eta = (r: Referral) => (r.etaArrivalAt ? new Date(r.etaArrivalAt).getTime() : Number.MAX_SAFE_INTEGER);
  return [...eligible].sort((a, b) => PROGRESS[a.state]! - PROGRESS[b.state]! || eta(b) - eta(a))[0];
}

/** Where the transfer resumes once a new bed is accepted (the ambulance keeps going). */
export function resumeStateAfterReroute(r: Referral): ReferralState | undefined {
  if (!r.ambulanceId) return undefined; // no ambulance yet: normal dispatch after accept
  return r.state === 'DISPATCHED' ? 'DISPATCHED' : 'IN_TRANSIT';
}

// ---------------------------------------------------------------- watchdog
export interface WatchIssue {
  code: 'OFFER_STUCK' | 'NO_AMBULANCE' | 'PICKUP_LATE' | 'ARRIVAL_OVERDUE' | 'HANDOVER_PENDING';
  minutesLate: number;
  message: string;
}

const min = (ms: number) => Math.floor(ms / 60_000);

/** Is this referral silent for longer than its state allows? (null = fine) */
export function watchIssue(r: Referral, now: number, offerSeconds = 180): WatchIssue | null {
  const since = (iso?: string) => (iso ? now - new Date(iso).getTime() : 0);
  switch (r.state) {
    case 'SOFT_HOLD': {
      const late = since(r.updatedAt) - (offerSeconds + 90) * 1000;
      return late > 0 ? { code: 'OFFER_STUCK', minutesLate: min(late), message: 'offer unanswered past its window' } : null;
    }
    case 'CONFIRMED': {
      const late = since(r.updatedAt) - 5 * 60_000;
      return late > 0 ? { code: 'NO_AMBULANCE', minutesLate: min(late) + 5, message: 'accepted but no ambulance dispatched' } : null;
    }
    case 'DISPATCHED': {
      const late = since(r.etaPickupAt) - 10 * 60_000;
      return late > 0 ? { code: 'PICKUP_LATE', minutesLate: min(late) + 10, message: 'ambulance late for pickup' } : null;
    }
    case 'PICKED_UP':
    case 'IN_TRANSIT': {
      const late = since(r.etaArrivalAt) - 10 * 60_000;
      return late > 0 ? { code: 'ARRIVAL_OVERDUE', minutesLate: min(late) + 10, message: 'transfer overdue' } : null;
    }
    case 'ARRIVED': {
      const late = since(r.updatedAt) - 15 * 60_000;
      return late > 0 ? { code: 'HANDOVER_PENDING', minutesLate: min(late) + 15, message: 'arrived but not handed over' } : null;
    }
    default:
      return null;
  }
}

/** Amber first; red if the problem is still there 5 minutes later. */
export function watchLevel(firstSeenAt: string | undefined, now: number): 1 | 2 {
  return firstSeenAt && now - new Date(firstSeenAt).getTime() >= 5 * 60_000 ? 2 : 1;
}
