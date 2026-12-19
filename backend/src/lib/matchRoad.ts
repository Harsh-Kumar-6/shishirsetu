// Two-stage hybrid ranking: fast straight-line shortlist via pure rankHospitals(),
// then real traffic-aware road ETAs (Amazon Location Service) for the top candidates.
import type { Hospital, MatchResult, Needs } from '../shared/types';
import { rankHospitals, type EtaOverride, type MatchOptions, type Origin } from './matcher';
import { roadEta } from './routes';

export async function rankWithRoadEtas(
  hospitals: Hospital[],
  needs: Needs,
  origin: Origin,
  opts: MatchOptions = {},
  shortlistSize = 5,
): Promise<MatchResult> {
  const limit = opts.limit ?? 3;
  const pre = rankHospitals(hospitals, needs, origin, { ...opts, limit: Math.max(limit, shortlistSize) });
  if (!pre.candidates.length) return { ...pre, candidates: [] };

  const byId = new Map(hospitals.map((h) => [h.id, h]));
  const etaOverrides: Record<string, EtaOverride> = {};
  await Promise.all(
    pre.candidates.map(async (c) => {
      const h = byId.get(c.hospitalId);
      if (!h) return;
      const e = await roadEta(origin, h);
      etaOverrides[c.hospitalId] = { etaMin: e.minutes, distanceKm: e.km, source: e.source };
    }),
  );

  // Re-score and re-sort only the shortlisted eligible hospitals using road ETAs,
  // while keeping the full rejected list from the initial pass.
  const shortlisted = pre.candidates.map((c) => byId.get(c.hospitalId)!).filter(Boolean);
  const reranked = rankHospitals(shortlisted, needs, origin, { ...opts, etaOverrides, limit });
  return { candidates: reranked.candidates, rejected: pre.rejected, weights: reranked.weights };
}
