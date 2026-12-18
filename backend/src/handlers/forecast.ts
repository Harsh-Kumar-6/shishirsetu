// λ surge forecaster: hourly (Scheduler) + on demand from the control room.
import { z } from 'zod';
import { HttpError, parseBody, router } from '../lib/http';
import { authorize } from '../lib/authz';
import { getForecast, runForecast } from '../lib/forecast';

const RunSchema = z.object({
  whatIf: z.object({ aqi: z.number().min(0).max(500), nightMinC: z.number().min(-10).max(40) }).optional(),
});

export const handler = router({
  'GET /forecast': async (_ev, auth) => {
    await authorize(auth, 'ReadCapacity');
    return { forecast: await getForecast() };
  },
  /** Body optional. { whatIf: { aqi, nightMinC } } runs a scenario without saving it. */
  'POST /forecast/run': async (ev, auth) => {
    if (!auth.roles.includes('ControlRoom')) throw new HttpError(403, 'FORBIDDEN', 'Control room only');
    const b = ev.body ? parseBody(ev, RunSchema) : {};
    return { forecast: await runForecast(b.whatIf) };
  },
});

export async function scheduled() {
  const f = await runForecast();
  console.log(JSON.stringify({ forecast: { at: f.at, aqi: f.env.aqi, nightMinC: f.env.nightMinC, multiplier: f.multiplier, fillingNext: f.fillingNext.length } }));
}
