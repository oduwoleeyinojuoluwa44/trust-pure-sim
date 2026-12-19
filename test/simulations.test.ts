// The three simulations run as part of the test suite, so a change that breaks one fails the build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sim1 } from '../sim/sim1-conversations.ts';
import { sim2 } from '../sim/sim2-week.ts';
import { sim3 } from '../sim/sim3-chaos.ts';

for (const sim of [sim1, sim2, sim3]) {
  test(`simulation: ${sim.name}`, async () => {
    const r = await sim();
    const bad = r.checks.filter(c => !c.ok);
    assert.deepEqual(bad.map(c => `${c.name}: ${c.detail}`), [], r.name);
  });
}
