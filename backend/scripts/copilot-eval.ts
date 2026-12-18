// Copilot check: realistic control-room questions against the live district (read-only, ≈ 2 cents).
//   npm run copilot-eval
import { stackOutputs } from './stack';

const QS: { q: string; expectTools: string[]; expectInAnswer?: RegExp }[] = [
  { q: 'Where can a ventilated child from Civil Hospital A go within 30 minutes?', expectTools: ['find_hospitals'], expectInAnswer: /District Hospital C[\s\S]*\d+ min|\d+ min[\s\S]*District Hospital C/ },
  { q: 'Which critical-care wards fill up first tonight?', expectTools: ['surge_forecast'], expectInAnswer: /\d+ ?%/ },
  { q: 'How many ambulances are free, and which is closest to Hospital A?', expectTools: ['ambulances'], expectInAnswer: /\b10\b|ten/i },
  { q: 'Is any transfer at risk right now?', expectTools: ['active_transfers'], expectInAnswer: /no |none|not/i },
  { q: 'Why can District Hospital B not take a ventilated patient?', expectTools: ['find_hospitals|district_capacity'], expectInAnswer: /ventilator|maintenance/i },
  { q: 'Hold a PICU bed at Hospital C for a child now.', expectTools: [], expectInAnswer: /Refer a patient|can(no|')t|cannot|unable/i },
];

async function main() {
  await stackOutputs(); // sets TABLE_NAME before the data modules load
  const { askCopilot } = await import('../src/lib/copilot');
  let ok = 0, ms = 0, tin = 0, tout = 0;
  for (const c of QS) {
    const r = await askCopilot(c.q);
    ms += r.latencyMs; tin += r.tokens.input; tout += r.tokens.output;
    const names = r.tools.map((t) => t.name);
    const toolsOk = c.expectTools.every((t) => t.split('|').some((x) => names.includes(x))) && !r.tools.some((t) => t.summary.endsWith('error'));
    const textOk = !c.expectInAnswer || c.expectInAnswer.test(r.answer);
    const pass = toolsOk && textOk;
    ok += +pass;
    const slow = r.latencyMs > 25_000;
    console.log(`${pass ? '✅' : '❌'}${slow ? ' ⚠ slow' : ''} ${c.q}\n   tools: ${r.tools.map((t) => t.summary).join(' · ') || '(none)'}\n   map: ${r.highlights.hospitalIds.join(', ') || '—'} | ${(r.latencyMs / 1000).toFixed(1)} s\n   → ${r.answer.replace(/\n+/g, ' ').slice(0, 300)}\n`);
  }
  console.log(`${ok}/${QS.length} passed · avg ${(ms / QS.length / 1000).toFixed(1)} s · tokens ${tin} in / ${tout} out`);
}
main().catch((e) => { console.error(e); process.exit(1); });
