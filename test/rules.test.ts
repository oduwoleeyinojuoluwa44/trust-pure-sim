// Rule-by-rule tests beyond the ten walkthroughs. The last test checks that, between them,
// the tests pass through every step ID on the design page.
import test from 'node:test';
import assert from 'node:assert/strict';
import spec from '../src/spec.json' with { type: 'json' };
import type { App } from '../src/core.ts';
import { all, get, run, setSetting } from '../src/core.ts';
import { createApp, loadDemoApprovals, capabilityCheck } from '../src/seed.ts';
import { receive, formOrder, providerPayment } from '../src/flow.ts';
import type { WaEvent } from '../src/flow.ts';
import { tick, sheet, importStatement, adaezeApprove, monthPack, reviewMonth, reviewCreditNote, sensitiveRequest, proposeZone, setIntegration } from '../src/ops.ts';
import { runScenario } from '../src/scenarios.ts';

const seen = new Set<string>();
const C1 = '2348030100001', C14 = '2348030100014', C20 = '2348030100020', C2 = '2348030100002';
let n = 0;
const ev = (app: App, from: string, text: string, extra: Partial<WaEvent> = {}) => receive(app, { id: 'r' + (++n), from, type: 'text', text, ...extra });
const btn = (app: App, from: string, payload: string) => ev(app, from, '', { type: 'button', payload });
const one = (app: App, sql: string, ...p: any[]) => get(app, sql, ...p) as any;
const cnt = (app: App, sql: string, ...p: any[]) => one(app, sql, ...p).n as number;
const last = (app: App, type: string) => one(app, 'SELECT id FROM staff_tickets WHERE type=? ORDER BY id DESC LIMIT 1', type).id;
const sent = (app: App, to: string) => all(app, 'SELECT body FROM outbox WHERE to_wa=? ORDER BY id', to).map(r => r.body as string);
const has = (app: App, id: string) => app.trace.includes(id);
function mk(demo = true, when = '2026-12-17T09:00:00Z'): App { // Thursday 10:00 Lagos
  const app = createApp(); app.trace.forEach(s => seen.add(s)); app.clock.set(when); if (demo) loadDemoApprovals(app); return app;
}
const keep = (app: App) => app.trace.forEach(s => seen.add(s));
async function order(app: App, from = C1, text = 'send 50 bags to Poka') { await ev(app, from, text); await btn(app, from, 'Confirm'); return one(app, 'SELECT * FROM orders ORDER BY created_at DESC, id DESC LIMIT 1'); }
async function pay(app: App, o: any, payer: string, ref: string, amount = o.total) { await ev(app, 'bisi', `#${last(app, 'verify')} VERIFY ₦${amount.toLocaleString()} REF ${ref} PAYER ${payer}`); }
async function locked(app: App, at = '2026-12-18T05:30:00Z', truck = 3) {
  app.clock.set(at); tick(app);
  const b = one(app, 'SELECT id FROM dispatch_batches ORDER BY created_at DESC LIMIT 1').id;
  await ev(app, 'tunde', `${b} RELEASE`); await ev(app, 'kunle', 'AVAILABLE 1, 2'); await ev(app, 'kunle', `TRUCK ${truck} LOADERS 1`);
  await ev(app, 'kunle', `TRUCK ${truck} ORDERS ${all(app, "SELECT n FROM batch_lines WHERE batch_id=? AND status='released'", b).map(l => l.n).join(', ')}`); await ev(app, 'kunle', 'LOCK');
  return one(app, 'SELECT id FROM manifests ORDER BY locked_at DESC, id DESC LIMIT 1')?.id as string;
}
async function departed(app: App) { const m = await locked(app); for (const _ of all(app, 'SELECT 1 FROM manifest_lines WHERE manifest_id=?', m)) await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'CONFIRM'); await ev(app, 'musa', `${m} DRIVER 1 TRUCK 3`); await ev(app, 'musa', `${m} V1 CONFIRM DEPARTURE`); return m; }

test('all ten walkthroughs pass', async () => { for (let i = 1; i <= 10; i++) { const r = await runScenario(i); r.trace.forEach(s => seen.add(s)); assert.ok(r.pass, `walkthrough ${i}`); } });

test('A: a duplicate webhook is ignored; delivery statuses are recorded', async () => {
  const app = mk();
  await receive(app, { id: 'dup1', from: C1, type: 'text', text: 'hello' });
  const again = await receive(app, { id: 'dup1', from: C1, type: 'text', text: 'hello' });
  assert.equal(again.duplicate, true); assert.ok(has(app, 'A3'));
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM messages'), 1); assert.equal(sent(app, C1).length, 1);
  const ob = one(app, 'SELECT id FROM outbox LIMIT 1').id;
  await ev(app, 'meta', '', { type: 'status', providerId: String(ob), status: 'failed' });
  assert.ok(has(app, 'A6') && has(app, 'F6')); assert.equal(one(app, 'SELECT status s FROM outbox WHERE id=?', ob).s, 'failed');
  keep(app);
});

test('A/H: while Bisi has the chat the bot stays silent; a second unreadable voice note goes to Bisi', async () => {
  const app = mk(); app.flags.transcriptionFail = true;
  await ev(app, C1, '', { type: 'voice', transcript: 'x' });
  assert.match(sent(app, C1)[0], /type your order/);
  await ev(app, C1, '', { type: 'voice', transcript: 'x' });
  assert.equal(one(app, "SELECT reason r FROM staff_tickets").r, 'voice_unreadable');
  const before = sent(app, C1).length;
  await ev(app, C1, 'hello? anybody there');
  assert.ok(has(app, 'A8')); assert.equal(sent(app, C1).length, before, 'no bot reply while paused');
  assert.match(sent(app, 'bisi').at(-1)!, /new message/);
  // Bisi answers, then the customer writes again: Bisi may answer again, but one message never gets two answers
  const t = last(app, 'handoff');
  await ev(app, 'bisi', `#${t} REPLY Please type it for me.`);
  await ev(app, 'bisi', `#${t} REPLY Please type it for me.`);
  assert.ok(has(app, 'H7N')); assert.equal(sent(app, C1).filter(b => b === 'Please type it for me.').length, 1);
  await ev(app, 'tunde', `#${t} REPLY not my ticket`); assert.equal(sent(app, C1).filter(b => /not my ticket/.test(b)).length, 0);
  keep(app);
});

test('B: catalogue, bottled water refused, served and unserved zones', async () => {
  const app = mk();
  await ev(app, C1, 'Good morning, how much be your pure water?');
  assert.match(sent(app, C1)[0], /₦400/); assert.ok(has(app, 'B9'));
  await ev(app, C1, 'I want 10 bottle water to Epe');
  assert.ok(has(app, 'C3N')); assert.match(sent(app, C1).at(-1)!, /only supply sachet/);
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM quotes'), 0);
  await ev(app, C2, 'do you deliver to Agbowa?'); assert.match(sent(app, C2)[0], /Yes, we deliver to Agbowa/);
  await ev(app, C2, 'do you deliver to Badagry?');
  assert.ok(has(app, 'B10N')); assert.equal(one(app, 'SELECT place p FROM zone_requests').p, 'badagry');
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM zones WHERE active=1"), 7, 'zone stays inactive');
  keep(app);
});

test('B: bargaining only inside an owner-approved band', async () => {
  const app = mk(); setSetting(app, 'negotiation_bands', { SACHET: { floor: 380 } }, 'owner');
  await ev(app, C1, 'abeg do am for ₦390 per bag');
  assert.ok(has(app, 'B13') && has(app, 'B14'));
  await ev(app, C1, '50 bags to Poka');
  assert.equal(one(app, 'SELECT total t FROM quotes ORDER BY id DESC LIMIT 1').t, 19500);
  assert.equal(one(app, 'SELECT accepted a FROM offers ORDER BY id DESC LIMIT 1').a, 1);
  await ev(app, C2, 'abeg do am for ₦300 per bag');
  assert.equal(one(app, 'SELECT reason r FROM staff_tickets ORDER BY id DESC LIMIT 1').r, 'below_floor');
  keep(app);
});

test('C: unknown number becomes a provisional customer; edit and stale quotes are re-quoted; no reply creates no order', async () => {
  const app = mk(); const NEW = '2348099000001';
  await ev(app, NEW, 'I need 20 bags');
  assert.ok(has(app, 'C2N')); assert.match(sent(app, NEW).at(-1)!, /business name/);
  await ev(app, NEW, 'Blessing Canteen, Ikosi');
  const c = one(app, 'SELECT * FROM customers WHERE wa_id=?', NEW);
  assert.equal(c.provisional, 1); assert.equal(c.code, 'C197'); assert.equal(c.zone_id, 'IKOSI');
  assert.equal(one(app, 'SELECT total t, version v FROM quotes ORDER BY id DESC LIMIT 1').t, 8000);
  await btn(app, NEW, 'Edit'); await ev(app, NEW, '30');
  const q2 = one(app, 'SELECT total t, version v FROM quotes ORDER BY id DESC LIMIT 1'); assert.deepEqual([q2.t, q2.v], [12000, 2]);
  run(app, "UPDATE products SET price=420 WHERE sku='SACHET'"); // owner changes the list price after the quote
  await btn(app, NEW, 'Confirm');
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM orders'), 0, 'stale quote is not turned into an order');
  assert.equal(one(app, 'SELECT total t FROM quotes ORDER BY id DESC LIMIT 1').t, 12600);
  app.clock.advance(61); tick(app); assert.ok(has(app, 'C6T')); assert.equal(cnt(app, 'SELECT COUNT(*) n FROM orders'), 0);
  await btn(app, NEW, 'Confirm'); assert.equal(one(app, 'SELECT total t FROM orders').t, 12600);
  keep(app);
});

test('C: cash stays Unpaid until received; credit inside the limit; over-limit credit goes to the owner and is held', async () => {
  const app = mk();
  await ev(app, C1, 'send 50 bags to Poka, I will pay cash'); await btn(app, C1, 'Confirm');
  const cash = one(app, 'SELECT * FROM orders'); assert.equal(cash.payment_path, 'cash'); assert.equal(cash.payment_status, 'Unpaid'); assert.ok(has(app, 'C9C'));
  const o20 = await order(app, C20, 'send 100 bags to Poka on credit');
  assert.ok(has(app, 'D5OK')); assert.equal(o20.credit_ok, 1);
  const o14 = await order(app, C14, 'send 60 bags to Poka on credit');
  assert.equal(o14.credit_ok, 0); assert.equal(o14.credit_state, 'pending owner');
  assert.match(sent(app, 'owner').at(-1)!, /current_debt: ₦300,000/);
  for (const o of [cash, o20, o14]) run(app, "UPDATE orders SET promised_date='2026-12-18', dispatch_date='2026-12-18' WHERE id=?", o.id);
  app.clock.advance(16); tick(app); assert.ok(has(app, 'O5'));
  app.clock.set('2026-12-18T05:30:00Z'); tick(app);
  const listed = all(app, 'SELECT order_id FROM batch_lines').map(l => l.order_id);
  assert.deepEqual(listed, [cash.id, o20.id], 'cash and approved credit qualify; pending credit is held');
  assert.equal(one(app, 'SELECT hold_reason h FROM orders WHERE id=?', o14.id).h, 'credit approval pending');
  await ev(app, 'owner', `#${last(app, 'owner')} APPROVE`);
  assert.ok(has(app, 'O3')); assert.equal(one(app, 'SELECT credit_ok c FROM orders WHERE id=?', o14.id).c, 1);
  keep(app);
});

test('C: cancelling needs a reason', async () => {
  const app = mk(); const o = await order(app);
  await ev(app, C1, 'please cancel my order');
  assert.equal(one(app, 'SELECT state s FROM orders').s, 'Confirmed');
  await ev(app, C1, 'I found another supplier');
  const after = one(app, 'SELECT * FROM orders WHERE id=?', o.id); assert.equal(after.state, 'Cancelled'); assert.equal(after.cancel_reason, 'found_another_supplier');
  assert.ok(has(app, 'C10') && has(app, 'C11'));
  keep(app);
});

test('P: part payment, text receipt when the PDF fails, one receipt number per payment, reused reference refused', async () => {
  const app = mk(); const o = await order(app); app.flags.pdfFail = true;
  await pay(app, o, 'Chika Stores', 'REF001', 5000);
  assert.equal(one(app, 'SELECT payment_status s FROM orders').s, 'Part-paid');
  const r1 = one(app, 'SELECT * FROM receipts'); assert.equal(r1.kind, 'partial'); assert.match(r1.body, /Balance: NGN 15,000/); assert.ok(has(app, 'P9T'));
  assert.equal(sent(app, C1).filter(b => b.includes(r1.number)).length, 1, 'same receipt number, sent once');
  app.flags.pdfFail = false;
  await ev(app, C1, 'I have paid the balance, ref REF001 from Chika Stores');
  await pay(app, o, 'Chika Stores', 'REF001', 15000);
  assert.ok(has(app, 'P6X')); assert.equal(one(app, 'SELECT payment_status s FROM orders').s, 'Part-paid', 'reference already used');
  await ev(app, C1, 'I have paid, ref REF002 from Chika Stores');
  await pay(app, o, 'Chika Stores', 'REF002', 15000);
  assert.equal(one(app, 'SELECT payment_status s FROM orders').s, 'Paid'); assert.equal(cnt(app, 'SELECT COUNT(*) n FROM receipts'), 2);
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='date'"), 1, 'one date task, opened after the first receipt');
  keep(app);
});

test('P: no approved account details means none are sent; the optional feed matches settled credits; receipt does not wait for a date', async () => {
  const bare = mk(false); await order(bare);
  assert.ok(!sent(bare, C1).some(b => /transfer to/.test(b))); assert.match(sent(bare, 'bisi').at(-1)!, /no owner-approved account details/);
  keep(bare);
  const app = mk(); app.flags.paymentFeed = true; const o = await order(app);
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='verify'"), 0);
  await ev(app, C1, 'when will you deliver?'); await ev(app, 'tunde', `#${last(app, 'date')} DATE 2026-12-19`);
  assert.equal(providerPayment(app, { signature: 'wrong', status: 'settled', currency: 'NGN', amount: 20000, reference: 'F1', order_ref: o.id, sender: 'Chika Stores' }).error, 'bad signature');
  const r = providerPayment(app, { signature: 'sim-secret', status: 'settled', currency: 'NGN', amount: 20000, reference: 'F1', order_ref: o.id, sender: 'Chika Stores' });
  assert.equal(r.payment_status, 'Paid'); assert.ok(has(app, 'P2F') && has(app, 'P11E'));
  keep(app);
});

test('H: tickets queue outside staffed hours, reminders at 2/4/6/8 minutes, owner at 10; out-of-scope requests refused', async () => {
  const app = mk(true, '2026-12-17T19:00:00Z'); // 8pm Lagos
  await ev(app, C1, 'I want to talk to a person');
  assert.ok(has(app, 'H4Q')); assert.match(sent(app, C1).at(-1)!, /7am to 6pm/); assert.equal(sent(app, 'bisi').length, 0);
  app.clock.set('2026-12-18T06:00:00Z'); tick(app); // 7am
  assert.equal(sent(app, 'bisi').length, 1);
  for (let i = 0; i < 10; i++) { app.clock.advance(1); tick(app); }
  assert.equal(sent(app, 'bisi').filter(b => /^Reminder/.test(b)).length, 4); assert.ok(has(app, 'H6R'));
  assert.equal(one(app, "SELECT reason r FROM staff_tickets WHERE type='owner'").r, 'escalation');
  await ev(app, 'bisi', 'please start a promo campaign for old customers');
  assert.ok(has(app, 'O6')); assert.match(sent(app, 'bisi').at(-1)!, /not automated/);
  keep(app);
});

test('Q/L: reject moves an order to the next day with its priority; overrides need a reason; capacity and zone are checked; loader mismatch makes a new version', async () => {
  const app = mk();
  const a = await order(app, C1, 'send 50 bags to Poka'); app.clock.advance(40);
  const b = await order(app, C2, 'send 280 bags to Poka'); app.clock.advance(40);
  const c = await order(app, C20, 'send 30 bags to Epe on credit');
  for (const o of [a, b]) { run(app, "UPDATE orders SET payment_status='Paid' WHERE id=?", o.id); }
  for (const o of [a, b, c]) run(app, "UPDATE orders SET promised_date='2026-12-18', dispatch_date='2026-12-18' WHERE id=?", o.id);
  app.clock.set('2026-12-18T05:30:00Z'); tick(app);
  assert.deepEqual(all(app, 'SELECT order_id FROM batch_lines ORDER BY n').map(l => l.order_id), [a.id, b.id, c.id], 'first come, first served');
  await ev(app, 'kunle', 'D-1812 RELEASE'); assert.equal(one(app, 'SELECT state s FROM dispatch_batches').s, 'review', 'only Tunde releases');
  await ev(app, 'tunde', 'D-1812 3 FIRST'); assert.equal(one(app, 'SELECT priority_override p FROM orders WHERE id=?', c.id).p, null);
  await ev(app, 'tunde', 'D-1812 3 FIRST REASON clinic needs water'); assert.ok(has(app, 'Q6'));
  await ev(app, 'tunde', 'D-1812 2 REJECT');
  const moved = one(app, 'SELECT * FROM orders WHERE id=?', b.id);
  assert.equal(moved.dispatch_date, '2026-12-19'); assert.equal(moved.received_at, b.received_at); assert.equal(moved.promised_date, '2026-12-18');
  await ev(app, 'tunde', 'D-1812 RELEASE');
  await ev(app, 'kunle', 'AVAILABLE 1, 2'); await ev(app, 'kunle', 'TRUCK 3 LOADERS 1, 2'); await ev(app, 'kunle', 'TRUCK 3 ORDERS 1, 3'); await ev(app, 'kunle', 'LOCK');
  assert.match(sent(app, 'kunle').at(-1)!, /one trip serves one zone/); assert.equal(cnt(app, 'SELECT COUNT(*) n FROM manifests'), 0);
  await ev(app, 'kunle', 'TRUCK 2 LOADERS 2'); await ev(app, 'kunle', 'TRUCK 2 ORDERS 3'); await ev(app, 'kunle', 'LOCK');
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM manifests'), 2);
  await ev(app, 'loader1', 'MISMATCH 45');
  const m = one(app, "SELECT * FROM manifests WHERE truck=3"); assert.equal(m.version, 2); assert.ok(has(app, 'L9'));
  await ev(app, 'loader1', 'BACK'); await ev(app, 'loader1', 'CONFIRM'); assert.match(sent(app, 'loader1').at(-1)!, /still to check/);
  // next day: the rejected order is back on the list with its original received time
  app.clock.set('2026-12-19T05:30:00Z'); tick(app);
  assert.equal(one(app, "SELECT order_id o FROM batch_lines WHERE batch_id='D-1912'").o, b.id);
  keep(app);
});

test('L: without a truck capacity the allocation cannot lock (never assumed)', async () => {
  const app = mk(); const o = await order(app); run(app, "UPDATE orders SET payment_status='Paid', promised_date='2026-12-18', dispatch_date='2026-12-18' WHERE id=?", o.id);
  run(app, 'UPDATE trucks SET capacity_bags=NULL');
  await locked(app); assert.equal(cnt(app, 'SELECT COUNT(*) n FROM manifests'), 0); assert.match(sent(app, 'kunle').at(-1)!, /capacity is not set/);
  keep(app);
});

test('G/M/Z: returns, failed delivery is not a sale, re-delivery on the same order, credit note through Adaeze then owner, trip inputs, weekly zone results', async () => {
  const app = mk();
  const a = await order(app, C1, 'send 50 bags to Poka'); await pay(app, a, 'Chika Stores', 'G1'); await ev(app, 'tunde', `#${last(app, 'date')} DATE 2026-12-18`);
  const b = await order(app, C2, 'send 40 bags to Poka'); await pay(app, b, 'Tolu Stores', 'G2'); await ev(app, 'tunde', `#${last(app, 'date')} DATE 2026-12-18`);
  const m = await departed(app);
  await ev(app, 'musa', `${m} RETURN 1 PART 30 REASON short of cash DAMAGED 2`);
  await ev(app, 'musa', `${m} RETURN 2 FAILED REASON shop closed`);
  await ev(app, 'musa', `${m} RETURN 2 DELIVERED`);
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM returns'), 2, 'each line recorded once');
  const A = one(app, 'SELECT * FROM orders WHERE id=?', a.id), B = one(app, 'SELECT * FROM orders WHERE id=?', b.id);
  assert.deepEqual([A.delivered_bags, A.state, B.delivered_bags, B.state], [30, 'Confirmed', 0, 'Confirmed']);
  const cn = one(app, 'SELECT * FROM credit_notes'); assert.deepEqual([cn.bags, cn.value, cn.state], [2, 800, 'adaeze_review']);
  reviewCreditNote(app, cn.id, true); assert.ok(has(app, 'M9'));
  await ev(app, 'owner', `#${last(app, 'owner')} APPROVE`); assert.equal(one(app, 'SELECT state s FROM credit_notes').s, 'approved');
  assert.equal(reviewCreditNote(app, cn.id, true).error, 'not waiting for review', 'a return is deducted only once');
  await ev(app, 'tunde', `${m} FUEL 40000 ALLOWANCE 3000`); assert.ok(has(app, 'G12'));
  // re-delivery: same order IDs on tomorrow's list, only the bags still owed
  const m2 = await locked(app, '2026-12-19T05:30:00Z');
  assert.deepEqual(all(app, 'SELECT order_id, bags FROM manifest_lines WHERE manifest_id=? ORDER BY n', m2).map(l => [l.order_id, l.bags]), [[a.id, 20], [b.id, 40]]);
  await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'CONFIRM');
  await ev(app, 'musa', `${m2} DRIVER 1 TRUCK 4`); await ev(app, 'musa', `${m2} V1 CONFIRM DEPARTURE`);
  assert.equal(one(app, 'SELECT zone_id z FROM trips WHERE manifest_id=?', m2).z, 'POKA', 'swapping the vehicle keeps the trip zone');
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM outbox WHERE kind='departure' AND to_wa=?", C1), 2, 'one notice per order and dispatch');
  await ev(app, 'musa', `${m2} RETURN 1 DELIVERED`); await ev(app, 'musa', `${m2} RETURN 2 DELIVERED`);
  assert.equal(one(app, 'SELECT state s FROM orders WHERE id=?', a.id).s, 'Delivered');
  // Monday: weekly results for the previous Monday to Sunday. The second trip has no fuel receipt yet.
  run(app, "INSERT INTO zone_results(week_start, zone_id, data) VALUES ('2026-12-07', 'POKA', '{\"fuel_plus_allowance_result\":-5000}')");
  app.clock.set('2026-12-21T06:30:00Z'); tick(app);
  const res = JSON.parse(one(app, "SELECT data d FROM zone_results WHERE week_start='2026-12-14'").d);
  assert.equal(res.fuel_plus_allowance_result, 'Incomplete'); assert.ok(res.flags.includes('fuel receipt or allowance voucher missing')); assert.ok(has(app, 'Z6'));
  await ev(app, 'tunde', `${m2} FUEL 40000 ALLOWANCE 3000`);
  run(app, "DELETE FROM schedule_runs WHERE key LIKE 'zones:%'"); tick(app);
  const res2 = JSON.parse(one(app, "SELECT data d FROM zone_results WHERE week_start='2026-12-14'").d);
  assert.equal(res2.fuel_plus_allowance_result, 90 * 150 - 86000); // 90 bags delivered × (400 − 250), less two trips' fuel and allowance
  assert.equal(res2.salary_inclusive_result, 90 * 150 - 86000 - 18000);
  assert.equal(one(app, "SELECT reason r FROM staff_tickets WHERE type='owner' ORDER BY id DESC LIMIT 1").r, 'zone_options', 'two negative weeks in a row go to the owner with options');
  keep(app);
});

test('M: statement import, alias approval writes back once, unit cost, month close and reopen', async () => {
  const app = mk(); const o = await order(app);
  await pay(app, o, 'Tolu Stores', 'M77');
  assert.equal(one(app, 'SELECT payment_status s FROM orders').s, 'Unpaid');
  const alias = one(app, 'SELECT * FROM payer_aliases');
  const r = adaezeApprove(app, 'alias', { id: alias.id, approve: true });
  assert.equal(r.payment.payment_status, 'Paid'); assert.equal(one(app, 'SELECT state s FROM reconciliation').s, 'resolved');
  assert.equal(adaezeApprove(app, 'alias', { id: alias.id, approve: true }).error, 'already approved');
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM payments'), 1);
  assert.deepEqual(importStatement(app, [{ date: '2026-12-17', amount: 20000, reference: 'm77', payer: 'Tolu Stores' }, { date: '2026-12-17', amount: 900, reference: 'ZZ', payer: 'Unknown' }]), { imported: 2, matched: 1, unmatched: 1 });
  adaezeApprove(app, 'unit_cost', { month: '2026-12', cost: 260 }); assert.equal(one(app, "SELECT cost c FROM unit_costs WHERE month='2026-12'").c, 260);
  assert.ok(['M1', 'M2', 'M2S', 'M3'].every(s => has(app, s)));
  assert.equal(sheet(app)[0].status_text, 'Waiting');
  run(app, "UPDATE orders SET promised_date='2026-12-10'"); await ev(app, C1, 'when will it come?'); assert.equal(sheet(app)[0].colour, 'red');
  app.clock.set('2027-01-01T07:30:00Z'); tick(app); // Friday 1 January, working day 1, 8:30am
  assert.ok(has(app, 'M4')); assert.equal(one(app, "SELECT state s FROM month_closes WHERE month='2026-12'").s, 'review');
  assert.ok(reviewMonth(app, '2026-12', false).regenerated);
  assert.equal(reviewMonth(app, '2026-12', true).locked, '2026-12');
  assert.ok(['M5', 'M6', 'M7'].every(s => has(app, s))); assert.equal(one(app, "SELECT state s FROM month_closes WHERE month='2027-01'").s, 'open');
  assert.match(reviewMonth(app, '2026-12', true).error, /locked/);
  sensitiveRequest(app, { action: 'reopen_month', month: '2026-12' }, { request: 'Reopen December' });
  assert.equal(one(app, "SELECT state s FROM month_closes WHERE month='2026-12'").s, 'locked', 'nothing changes until the owner decides');
  await ev(app, 'owner', `#${last(app, 'owner')} APPROVE`); assert.equal(one(app, "SELECT state s FROM month_closes WHERE month='2026-12'").s, 'reopened');
  // credit note rejected at Adaeze's review
  run(app, "INSERT INTO credit_notes(order_id, kind, value, reason, at) VALUES (?, 'refund', 500, 'test', '2026-12-17')", o.id);
  reviewCreditNote(app, one(app, 'SELECT id FROM credit_notes').id, false); assert.ok(has(app, 'O4') && has(app, 'M8'));
  keep(app);
});

test('M: unit cost not updated by working day 3 is carried forward with its date', () => {
  const app = mk(true, '2026-12-02T09:00:00Z'); run(app, "DELETE FROM unit_costs"); run(app, "INSERT INTO unit_costs(month, cost, dated) VALUES ('2026-11', 245, '2026-11-03')");
  app.clock.set('2026-12-03T18:00:00Z'); tick(app);
  const u = one(app, "SELECT * FROM unit_costs WHERE month='2026-12'"); assert.deepEqual([u.cost, u.dated, u.carried_from], [245, '2026-11-03', '2026-11']);
  keep(app);
});

test('Z: a new zone with a missing input is Incomplete; a complete check goes to the owner and only he makes it live', async () => {
  const bare = mk(false);
  const inc = proposeZone(bare, { name: 'Lekki', return_km: 90, order_size: 50 });
  assert.equal(inc.result, 'Incomplete'); assert.ok(inc.missing.includes('fuel price') && inc.missing.includes('unit cost')); keep(bare);
  const app = mk();
  const r = proposeZone(app, { name: 'Lekki', return_km: 90, order_size: 50 });
  assert.equal(r.result.trip_cost_with_salary, 90 / 6 * 1100 + 3000 + 9000);
  assert.equal(r.result.break_even.bags, Math.ceil(28500 / 150)); assert.equal(r.result.twenty_percent.attainable, false, '407 bags will not fit a 300-bag trip');
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM zones WHERE id='LEKKI'"), 0);
  await ev(app, C1, 'send 20 bags to Lekki'); assert.equal(cnt(app, 'SELECT COUNT(*) n FROM quotes'), 0, 'no promise for an inactive zone');
  await ev(app, 'owner', `#${last(app, 'owner')} APPROVE`);
  assert.equal(one(app, "SELECT active a FROM zones WHERE id='LEKKI'").a, 1);
  keep(app);
});

test('Z: daily summary at 7pm is five to seven lines with a link; weekly monitoring on Monday at 8am', async () => {
  const app = mk(); await order(app);
  app.clock.set('2026-12-17T18:00:00Z'); tick(app);
  const daily = sent(app, 'owner').find(b => /daily summary/.test(b))!;
  assert.ok(daily.split('\n').length <= 7 && daily.split('\n').length >= 5); assert.match(daily, /Orders: 1 \(50 bags\)/); assert.match(daily, /\/reports\/\d+/);
  app.clock.set('2026-12-20T18:00:00Z'); tick(app);
  assert.equal(sent(app, 'owner').filter(b => /daily summary/.test(b)).length, 3, 'Thursday, Friday, Saturday; not Sunday');
  app.clock.set('2026-12-21T07:00:00Z'); tick(app);
  assert.equal(sent(app, 'owner').filter(b => /weekly monitoring/.test(b)).length, 1); assert.ok(has(app, 'Z7') && has(app, 'Z4'));
  keep(app);
});

test('F: an outage retries, alerts after 15 staffed minutes, and replays queued events once on recovery', async () => {
  const app = mk();
  await setIntegration(app, 'whatsapp', 'down');
  assert.equal((await receive(app, { id: 'q1', from: C1, type: 'text', text: 'send 50 bags to Poka' })).queued, true);
  app.clock.advance(5); tick(app); assert.ok(has(app, 'F3R')); assert.equal(sent(app, 'emmanuel').length, 0);
  app.clock.advance(11); tick(app); tick(app);
  assert.equal(sent(app, 'emmanuel').length, 1); assert.equal(sent(app, 'tunde').length, 1); assert.match(sent(app, 'tunde')[0], /Manual fallback/);
  const r = formOrder(app, { customer_code: 'C014', bags: 20, zone: 'EPE', path: 'cash' }); assert.ok(r.order, 'Bisi keeps taking orders on the form');
  await setIntegration(app, 'whatsapp', 'up');
  await receive(app, { id: 'q1', from: C1, type: 'text', text: 'send 50 bags to Poka' }); // provider retries the same event
  assert.equal(cnt(app, "SELECT COUNT(*) n FROM quotes WHERE source='whatsapp'"), 1, 'no missing or duplicated records');
  assert.ok(['F3', 'F4', 'F5', 'F7', 'C12'].every(s => has(app, s)));
  keep(app);
});

test('F: a failed send is never blindly resent', async () => {
  const app = mk(); app.flags.whatsappFail = true;
  await ev(app, C1, 'hello');
  const m = one(app, 'SELECT * FROM outbox'); assert.equal(m.status, 'failed'); assert.match(m.fail_action, /check provider status before resending/); assert.ok(has(app, 'F6'));
  keep(app);
});

test('S: setup loads 196 customers and the opening invoices; missing values stay missing; capability check records the fallback', () => {
  const app = mk(false);
  assert.equal(cnt(app, 'SELECT COUNT(*) n FROM customers'), 196);
  assert.equal(one(app, 'SELECT SUM(opening_debt) s FROM customers').s, 1800000);
  assert.equal(one(app, "SELECT opening_debt d FROM customers WHERE code='C118'").d, 450000);
  for (const k of ['negotiation_bands', 'bank_details', 'truck_capacities', 'driver_pay']) assert.equal(one(app, 'SELECT status s FROM settings WHERE key=?', k).s, 'missing');
  assert.equal(capabilityCheck(app, { multi_item: false, voice: true, takeover: true, staff_access: true }).ready, false);
  assert.equal(capabilityCheck(app, { multi_item: true, voice: true, takeover: true, staff_access: true }).ready, true);
  keep(app);
});

test('every step ID on the design page is exercised by these tests', () => {
  const missing = spec.steps.map(s => s.id).filter(id => !seen.has(id));
  assert.deepEqual(missing, [], `steps never reached: ${missing.join(' ')}`);
});
