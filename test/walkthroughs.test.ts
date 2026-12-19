import test from 'node:test';
import assert from 'node:assert/strict';
import spec from '../src/spec.json' with { type: 'json' };
import { runScenario } from '../src/scenarios.ts';

for (const s of spec.scenarios) {
  test(`walkthrough ${s.n}: ${s.title}`, async () => {
    const r = await runScenario(s.n);
    assert.deepEqual(r.missing, [], `steps missing from the trace, in order. Trace was: ${r.trace.join(' ')}`);
    for (const c of r.checks) assert.ok(c.ok, `${c.name}${c.got !== undefined ? ' (got ' + JSON.stringify(c.got) + ')' : ''}`);
  });
}
