// Scores a file of customer messages the reader has not been tuned on.
//   node sim/measure.ts ./heldout2.json
import { loadCases, runCases } from './sim1-conversations.ts';
const file = process.argv[2] ?? './heldout2.json';
const checks = await runCases(loadCases(file));
const bad = checks.filter(c => !c.ok);
console.log(`${file}: ${checks.length - bad.length} of ${checks.length} handled as a careful person would`);
for (const c of bad) console.log(`  ✗ ${c.name}\n      ${c.detail}`);
