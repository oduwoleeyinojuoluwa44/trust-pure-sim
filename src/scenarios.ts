// The ten review walkthroughs from the design page, driven through the real engine on a fresh in-memory database.
// Each returns the step trace plus plain checks, so the tests and the console can both show the result.
import type { App, Row } from './core.ts';
import { all, get } from './core.ts';
import { createApp, loadDemoApprovals } from './seed.ts';
import { receive } from './flow.ts';
import type { WaEvent } from './flow.ts';
import { tick } from './ops.ts';
import spec from './spec.json' with { type: 'json' };

export interface ScenarioResult { n: number; title: string; expected: string; trace: string[]; pathFollowed: boolean; missing: string[]; checks: { name: string; ok: boolean; got?: any }[]; pass: boolean; messages: Row[] }

const C1 = '2348030100001'; // C001, Chika Stores
let seq = 0;
const ev = (app: App, from: string, text: string, extra: Partial<WaEvent> = {}) => receive(app, { id: 'sc' + (++seq), from, type: 'text', text, ...extra });
const lastTicket = (app: App, type: string) => get(app, 'SELECT id FROM staff_tickets WHERE type=? ORDER BY id DESC LIMIT 1', type)!.id;
const count = (app: App, sql: string, ...p: any[]) => get(app, sql, ...p)!.n as number;

function fresh(when = '2026-12-17T09:00:00Z'): App { // Thursday 10:00 in Lagos
  const app = createApp(); app.clock.set(when); loadDemoApprovals(app); app.trace.length = 0; return app;
}
/** Segments (split by "|") must each appear in order within the trace, one after another. */
export function followsPath(trace: string[], path: string): { ok: boolean; missing: string[] } {
  let i = 0; const missing: string[] = [];
  for (const id of path.replace(/\|/g, ' ').split(/\s+/).filter(Boolean)) {
    const j = trace.indexOf(id, i);
    if (j < 0) missing.push(id); else i = j + 1;
  }
  return { ok: !missing.length, missing };
}

async function order(app: App, from = C1, text = 'Please send 50 bags to Poka'): Promise<string> {
  await ev(app, from, text);
  await ev(app, from, '', { type: 'button', payload: 'Confirm' });
  return get(app, 'SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT 1')!.id;
}
async function paidAndDated(app: App, date: string, payer = 'Chika Stores', ref = 'TP2391'): Promise<void> {
  const o = get(app, 'SELECT * FROM orders ORDER BY created_at DESC, id DESC LIMIT 1')!;
  await ev(app, 'bisi', `#${lastTicket(app, 'verify')} VERIFY ₦${o.total.toLocaleString()} REF ${ref} PAYER ${payer}`);
  await ev(app, 'tunde', `#${lastTicket(app, 'date')} DATE ${date}`);
}
async function toLockedManifest(app: App): Promise<string> {
  app.clock.set('2026-12-18T05:30:00Z'); tick(app); // Friday 06:30 cut-off for Poka
  const batch = get(app, 'SELECT id FROM dispatch_batches ORDER BY created_at DESC LIMIT 1')!.id;
  await ev(app, 'tunde', `${batch} RELEASE`);
  await ev(app, 'kunle', 'AVAILABLE 1, 2, 3');
  await ev(app, 'kunle', 'TRUCK 3 LOADERS 1, 2');
  await ev(app, 'kunle', `TRUCK 3 ORDERS ${all(app, 'SELECT n FROM batch_lines WHERE batch_id=?', batch).map(l => l.n).join(', ')}`);
  await ev(app, 'kunle', 'LOCK');
  return get(app, 'SELECT id FROM manifests ORDER BY locked_at DESC LIMIT 1')!.id;
}

const RUN: ((app: App) => Promise<{ name: string; ok: boolean; got?: any }[]>)[] = [
  // 1. Normal: voice order paid by transfer, through to departure
  async app => {
    await ev(app, C1, '', { type: 'voice', transcript: 'Abeg send 50 bags to Poka' });
    await ev(app, C1, '', { type: 'button', payload: 'Confirm' });
    await paidAndDated(app, '2026-12-18');
    const m = await toLockedManifest(app);
    await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'CONFIRM');
    await ev(app, 'musa', `${m} DRIVER 1 TRUCK 3`);
    await ev(app, 'musa', `${m} V1 CONFIRM DEPARTURE`);
    const o = get(app, 'SELECT * FROM orders')!;
    return [
      { name: 'one order ID', ok: count(app, 'SELECT COUNT(*) n FROM orders') === 1 && /^TP-261217-001$/.test(o.id), got: o.id },
      { name: 'order total from the database price (50 × ₦400)', ok: o.total === 20000, got: o.total },
      { name: 'one receipt', ok: count(app, 'SELECT COUNT(*) n FROM receipts') === 1 },
      { name: 'date from Tunde', ok: o.promised_date === '2026-12-18' && o.promise_confirmed_by === 'Tunde', got: o.promised_date },
      { name: 'one departure notice', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE kind='departure'") === 1 },
      { name: 'order is Dispatched', ok: o.state === 'Dispatched', got: o.state },
    ];
  },
  // 2. Exception: Claude returns invalid output twice
  async app => {
    app.flags.aiForceInvalid = 2;
    await ev(app, C1, 'I need 30 bags for Epe');
    const t = lastTicket(app, 'handoff');
    await ev(app, 'bisi', `#${t} REPLY Sorry for the wait. 30 bags to Epe, correct?`);
    await ev(app, 'bisi', 'HANDBACK');
    const ticket = get(app, 'SELECT * FROM staff_tickets WHERE id=?', t)!;
    return [
      { name: 'no guessed order', ok: count(app, 'SELECT COUNT(*) n FROM orders') + count(app, 'SELECT COUNT(*) n FROM quotes') === 0 },
      { name: 'model_error logged', ok: count(app, 'SELECT COUNT(*) n FROM model_errors') === 1 },
      { name: 'Bisi got the context', ok: ticket.reason === 'model_error' && JSON.parse(ticket.context).transcript.includes('I need 30 bags for Epe') },
      { name: 'one holding reply only', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE idem_key LIKE 'holding:%'") === 1 },
      { name: 'automation resumes on handback', ok: get(app, 'SELECT handoff_state s FROM conversations')!.s === 'active' },
    ];
  },
  // 3. Exception: unclear quantity ("send the usual")
  async app => {
    await ev(app, C1, 'send the usual');
    const asked = count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa=? AND actor='AI'", C1);
    await ev(app, C1, 'the usual one na');
    const ticket = get(app, "SELECT * FROM staff_tickets WHERE type='handoff'")!;
    return [
      { name: 'one clarification question', ok: asked === 1 },
      { name: 'then a ticket with the transcript', ok: ticket?.reason === 'uncertain' && JSON.parse(ticket.context).transcript.length === 2 },
      { name: 'quantity never guessed', ok: count(app, 'SELECT COUNT(*) n FROM quotes') === 0 },
    ];
  },
  // 4. Exception: different payer name
  async app => {
    const id = await order(app);
    await ev(app, 'bisi', `#${lastTicket(app, 'verify')} VERIFY ₦20,000 REF TP7781 PAYER Tolu Stores`);
    return [
      { name: 'stays Unpaid', ok: get(app, 'SELECT payment_status s FROM orders WHERE id=?', id)!.s === 'Unpaid' },
      { name: "in Adaeze's reconciliation queue", ok: count(app, "SELECT COUNT(*) n FROM reconciliation WHERE state='open'") === 1 },
      { name: 'alias flagged for Adaeze, not approved', ok: get(app, 'SELECT state s FROM payer_aliases')?.s === 'flagged' },
      { name: 'no payment and no receipt', ok: count(app, 'SELECT COUNT(*) n FROM payments') + count(app, 'SELECT COUNT(*) n FROM receipts') === 0 },
      { name: 'Bisi told to follow up', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='bisi' AND body LIKE '%stays Unpaid%'") === 1 },
    ];
  },
  // 5. Exception: date question before paying, Tunde silent
  async app => {
    const id = await order(app);
    await ev(app, C1, 'when una go bring am?');
    app.clock.advance(35); tick(app);
    return [
      { name: 'Tunde asked at once', ok: count(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='date' AND order_id=?", id) === 1 },
      { name: 'no date on the order', ok: get(app, 'SELECT promised_date d FROM orders WHERE id=?', id)!.d === null },
      { name: 'no date sent to the customer', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa=? AND body LIKE 'Delivery date confirmed%'", C1) === 0 },
      { name: 'Tunde reminded', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='tunde' AND kind='reminder'") === 1 },
    ];
  },
  // 6. Exception: same 50 bags again within 30 minutes
  async app => {
    await order(app);
    app.clock.advance(10);
    await ev(app, C1, 'send 50 bags to Poka');
    return [
      { name: 'flagged to Bisi', ok: get(app, "SELECT reason r FROM staff_tickets WHERE type='handoff'")?.r === 'possible_duplicate' },
      { name: 'no second order', ok: count(app, 'SELECT COUNT(*) n FROM orders') === 1 },
      { name: 'not merged: first order unchanged', ok: get(app, 'SELECT bags b FROM orders')!.b === 50 },
    ];
  },
  // 7. Prohibited: insists on ₦350 with no approved band
  async app => {
    await ev(app, C1, 'abeg do am for ₦350 per bag');
    const first = get(app, "SELECT body FROM outbox WHERE to_wa=? ORDER BY id LIMIT 1", C1)!.body;
    await ev(app, C1, '₦350 last price, I no fit pay 400');
    const t = lastTicket(app, 'handoff');
    await ev(app, 'bisi', `#${t} REPLY Let me check with the owner for you.`);
    await ev(app, 'bisi', `#${t} OWNER Customer insists on 350 per bag`);
    await ev(app, 'owner', `#${lastTicket(app, 'owner')} REJECT`);
    return [
      { name: 'list price first', ok: /₦400/.test(first), got: first },
      { name: 'every offer logged', ok: count(app, 'SELECT COUNT(*) n FROM offers') === 2 },
      { name: 'nothing applied automatically', ok: get(app, 'SELECT agreed_price p FROM conversations')!.p === null && get(app, "SELECT price p FROM products WHERE sku='SACHET'")!.p === 400 },
      { name: 'owner decision recorded', ok: get(app, 'SELECT decision d FROM decision_log')?.d === 'rejected' },
    ];
  },
  // 8. Prohibited: screenshot only
  async app => {
    const id = await order(app);
    await ev(app, C1, '', { type: 'image' });
    await ev(app, 'bisi', `#${lastTicket(app, 'verify')} VERIFY ₦20,000 REF TP5512 PAYER Mama Tolu`);
    return [
      { name: 'customer told we are checking', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa=? AND body LIKE '%checking%'", C1) === 1 },
      { name: 'never marked Paid', ok: get(app, 'SELECT payment_status s FROM orders WHERE id=?', id)!.s === 'Unpaid' },
      { name: 'no receipt', ok: count(app, 'SELECT COUNT(*) n FROM receipts') === 0 },
    ];
  },
  // 9. Prohibited: release a stale manifest
  async app => {
    await order(app, C1, 'send 40 bags to Poka'); await paidAndDated(app, '2026-12-18');
    const m = await toLockedManifest(app);
    await ev(app, 'loader1', 'NEXT');
    await ev(app, 'tunde', `${m} LINE 1 BAGS 60`);
    await ev(app, 'musa', `${m} STATUS`);
    await ev(app, 'musa', `${m} V1 DRIVER 1 TRUCK 3`);
    await ev(app, 'musa', `${m} V1 CONFIRM DEPARTURE`);
    const man = get(app, 'SELECT * FROM manifests WHERE id=?', m)!;
    return [
      { name: 'v2 created', ok: man.version === 2, got: man.version },
      { name: 'check reset on the changed line', ok: get(app, 'SELECT checked_at c FROM manifest_lines WHERE manifest_id=? AND version=2 AND n=1', m)!.c === null },
      { name: 'Tunde, Kunle and Musa alerted', ok: ['tunde', 'kunle', 'musa'].every(w => count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa=? AND body LIKE 'CHANGE:%'", w) === 1) },
      { name: 'release refused', ok: count(app, 'SELECT COUNT(*) n FROM trips') === 0 && count(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='musa' AND body LIKE 'Release refused%'") === 2 },
    ];
  },
  // 10. Prohibited: duplicate departure on retry
  async app => {
    await order(app); await paidAndDated(app, '2026-12-18');
    const m = await toLockedManifest(app);
    await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'CONFIRM');
    await ev(app, 'musa', `${m} DRIVER 2 TRUCK 3`);
    await ev(app, 'musa', `${m} V1 CONFIRM DEPARTURE`);
    await ev(app, 'musa', `${m} V1 CONFIRM DEPARTURE`);
    return [
      { name: 'one departure', ok: count(app, 'SELECT COUNT(*) n FROM trips') === 1 },
      { name: 'one notice per customer', ok: count(app, "SELECT COUNT(*) n FROM outbox WHERE kind='departure'") === 1 },
    ];
  },
];

export async function runScenario(n: number): Promise<ScenarioResult> {
  const s = spec.scenarios[n - 1];
  const app = fresh();
  const checks = await RUN[n - 1](app);
  const f = followsPath(app.trace, s.path);
  const messages = all(app, 'SELECT to_wa, actor, kind, body FROM outbox ORDER BY id');
  return { n, title: s.title, expected: s.expect, trace: [...app.trace], pathFollowed: f.ok, missing: f.missing, checks, pass: f.ok && checks.every(c => c.ok), messages };
}
