// λ triage: POST /triage { note } -> suggestion for the doctor to review. Never creates a referral.
import { z } from 'zod';
import { authorize } from '../lib/authz';
import { HttpError, parseBody, router } from '../lib/http';
import { triage } from '../lib/triage';

const Body = z.object({ note: z.string().trim().min(8, 'Write a little more about the patient').max(2000) });

export const handler = router({
  'POST /triage': async (ev, auth) => {
    await authorize(auth, 'CreateReferral');
    const { note } = parseBody(ev, Body);
    try {
      const r = await triage(note);
      console.log(JSON.stringify({ triage: true, by: auth.username, ms: r.latencyMs, tokens: r.tokens, adjustments: r.adjustments.length }));
      return r;
    } catch (err) {
      console.error('triage failed', err);
      throw new HttpError(502, 'TRIAGE_UNAVAILABLE', 'AI triage is unavailable right now. Fill the form by hand.');
    }
  },
});
