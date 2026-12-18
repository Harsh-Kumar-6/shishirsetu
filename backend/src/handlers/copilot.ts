// λ copilot: POST /copilot { question, history? } -> read-only answer + map highlights + tool trace.
import { z } from 'zod';
import { HttpError, parseBody, router } from '../lib/http';
import { askCopilot } from '../lib/copilot';

const Body = z.object({
  question: z.string().trim().min(3).max(500),
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(2000) })).max(10).optional(),
});

export const handler = router({
  'POST /copilot': async (ev, auth) => {
    if (!auth.roles.includes('ControlRoom')) throw new HttpError(403, 'FORBIDDEN', 'The copilot is for the district control room');
    const b = parseBody(ev, Body);
    try {
      const r = await askCopilot(b.question, b.history ?? []);
      console.log(JSON.stringify({ copilot: true, ms: r.latencyMs, tools: r.tools.map((t) => t.name), tokens: r.tokens }));
      return r;
    } catch (err) {
      console.error('copilot failed', err);
      throw new HttpError(502, 'COPILOT_UNAVAILABLE', 'The copilot is unavailable right now. The board itself is unaffected.');
    }
  },
});
