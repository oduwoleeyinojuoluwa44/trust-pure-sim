// Runs the three simulations and prints what held and what did not.
//   npm run simulate            all three
//   npm run simulate -- 2       one of them
import { sim1 } from './sim1-conversations.ts';
import { sim2 } from './sim2-week.ts';
import { sim3 } from './sim3-chaos.ts';

const which = process.argv[2];
const sims = [sim1, sim2, sim3].filter((_, i) => !which || String(i + 1) === which);
let failed = 0, total = 0;
for (const s of sims) {
  let r; try { r = await s(); } catch (e: any) { console.log(`\n${s.name}: CRASHED\n  ${e?.stack ?? e}`); failed++; total++; continue; }
  const bad = r.checks.filter(c => !c.ok);
  failed += bad.length; total += r.checks.length;
  console.log(`\n${r.name}: ${r.checks.length - bad.length} of ${r.checks.length} held`);
  for (const c of bad) console.log(`  ✗ ${c.name}\n      ${c.detail ?? ''}`);
}
console.log(`\n${total - failed} of ${total} checks held.`);
process.exitCode = failed ? 1 : 0;
