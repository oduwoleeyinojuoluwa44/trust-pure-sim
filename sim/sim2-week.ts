// Simulation 2: a full trading week. Eight orders across both cut-off groups with transfer, part payment,
// cash, approved credit, owner-approved credit, a late order, a part delivery with damage, and a failed delivery.
// At the end the books, the notices and the reports are audited.
import type { App } from '../src/core.ts';
import { all } from '../src/core.ts';
import { tick, sheet, reviewCreditNote } from '../src/ops.ts';
import { customerDebt, formOrder, providerPayment } from '../src/flow.ts';
import type { SimResult, Check } from './lib.ts';
import { fresh, ev, cust, one, cnt, placeOrder, sentTo, lastTicket } from './lib.ts';

const at = (app: App, iso: string) => { app.clock.set(iso); tick(app); };
const name = (app: App, wa: string) => one(app, 'SELECT name FROM customers WHERE wa_id=?', wa).name as string;

async function payFull(app: App, o: any, wa: string, ref: string, amount = o.total) {
  const t = lastTicket(app, 'verify', o.id);
  if (t) await ev(app, 'bisi', `#${t} VERIFY ₦${amount.toLocaleString()} REF ${ref} PAYER ${name(app, wa)}`);
  return !!t;
}
async function date(app: App, o: any, d: string) { const t = lastTicket(app, 'date', o.id); if (t) await ev(app, 'tunde', `#${t} DATE ${d}`); return !!t; }

/** Release a list, allocate, lock, load and send out. alloc maps truck number → order IDs. */
async function dispatch(app: App, batch: string, alloc: Record<number, string[]>, firstLoader: number): Promise<Record<string, string>> {
  await ev(app, 'tunde', `${batch} RELEASE`);
  await ev(app, 'kunle', 'AVAILABLE 1, 2, 3, 4, 5, 6, 7, 8');
  let l = firstLoader; const loaderOf: Record<number, number> = {};
  for (const [truck, orders] of Object.entries(alloc)) {
    loaderOf[+truck] = l; await ev(app, 'kunle', `TRUCK ${truck} LOADERS ${l++}`);
    const ns = orders.map(id => one(app, 'SELECT n FROM batch_lines WHERE batch_id=? AND order_id=?', batch, id)?.n).filter(Boolean);
    await ev(app, 'kunle', `TRUCK ${truck} ORDERS ${ns.join(', ')}`);
  }
  await ev(app, 'kunle', 'LOCK');
  const manifestOf: Record<string, string> = {};
  for (const m of all(app, "SELECT * FROM manifests WHERE batch_id=?", batch)) {
    const lines = all(app, 'SELECT * FROM manifest_lines WHERE manifest_id=? AND version=1', m.id);
    for (const _ of lines) await ev(app, `loader${loaderOf[m.truck]}`, 'NEXT');
    await ev(app, `loader${loaderOf[m.truck]}`, 'CONFIRM');
    await ev(app, 'musa', `${m.id} DRIVER ${m.truck} TRUCK ${m.truck}`);
    await ev(app, 'musa', `${m.id} V1 CONFIRM DEPARTURE`);
    for (const ln of lines) manifestOf[ln.order_id] = m.id;
  }
  return manifestOf;
}
async function ret(app: App, m: string, orderId: string, what: string) {
  const n = one(app, 'SELECT n FROM manifest_lines WHERE manifest_id=? AND order_id=? ORDER BY version DESC LIMIT 1', m, orderId).n;
  await ev(app, 'musa', `${m} RETURN ${n} ${what}`);
}

/** Second wave: the awkward things that happen around a normal week. */
async function edges(ok: (name: string, cond: boolean, detail?: string) => void) {
  const app = fresh('2026-12-14T08:00:00Z');
  const c = (n: number) => cust(n);
  // three Poka orders that do not fit one truck
  const a = await placeOrder(app, c(2), 'send 150 bags to Poka'); await payFull(app, a, c(2), 'E-1'); await date(app, a, '2026-12-15'); app.clock.advance(31);
  const b = await placeOrder(app, c(9), 'send 150 bags to Poka'); await payFull(app, b, c(9), 'E-2'); await date(app, b, '2026-12-15'); app.clock.advance(31);
  const d = await placeOrder(app, c(16), 'send 100 bags to Poka'); await payFull(app, d, c(16), 'E-3'); await date(app, d, '2026-12-15');
  // a customer who already paid says so again
  const again = await ev(app, c(2), 'I have paid o');
  ok('a customer who is already fully paid is told so, with the receipt number, and no task is raised', !!again.already_paid && /R-\d{6}/.test(sentTo(app, c(2)).at(-1) ?? ''), `reply: ${sentTo(app, c(2)).at(-1)?.slice(0, 90)}; result ${JSON.stringify(again)}`);
  // a paid customer cancels before dispatch: refund goes Adaeze then owner
  const x = await placeOrder(app, c(23), 'send 30 bags to Poka'); await payFull(app, x, c(23), 'E-4'); await date(app, x, '2026-12-15');
  await ev(app, c(23), 'abeg cancel my order, I ordered by mistake');
  const refund = one(app, "SELECT * FROM credit_notes WHERE order_id=? AND kind='refund'", x.id);
  ok('cancelling a paid order raises one refund for review; nothing is paid back automatically', one(app, 'SELECT state s FROM orders WHERE id=?', x.id).s === 'Cancelled' && refund?.value === 12000 && refund?.state === 'adaeze_review', JSON.stringify(refund));
  // the customer changes from transfer to cash
  const e = await placeOrder(app, c(30), 'send 20 bags to Poka'); await ev(app, c(30), 'I go pay cash instead');
  const tasks = all(app, "SELECT * FROM staff_tickets WHERE type='verify' AND order_id=? AND state='open'", e.id);
  ok('switching an order to cash leaves one payment task, marked as cash', tasks.length === 1 && JSON.parse(tasks[0].context).cash === true && one(app, 'SELECT payment_path p FROM orders WHERE id=?', e.id).p === 'cash', `${tasks.length} task(s), cash flag ${tasks[0] && JSON.parse(tasks[0].context).cash}`);
  await date(app, e, '2026-12-15'); await ev(app, c(30), 'when una go bring am'); await date(app, one(app, 'SELECT * FROM orders WHERE id=?', e.id), '2026-12-15');
  // Bisi confirms a real second order on the form
  const dup = formOrder(app, { customer_code: 'C030', bags: 20, zone: 'POKA' });
  const dup2 = formOrder(app, { customer_code: 'C030', bags: 20, zone: 'POKA', allowDuplicate: true, path: 'cash' });
  ok('the form flags a possible duplicate, and Bisi can confirm it is a real second order', !!dup.duplicate && !!dup2.order, JSON.stringify([dup, dup2]).slice(0, 160));
  app.db.prepare("UPDATE orders SET state='Cancelled', cancel_reason='other' WHERE id=?").run(dup2.order ?? '');
  // a brand-new number
  const NEW = '2348099000777';
  await ev(app, NEW, 'I need 25 bags'); await ev(app, NEW, 'Mama Tee Kitchen, Poka'); await ev(app, NEW, '', { type: 'button', payload: 'Confirm' });
  const nc = one(app, 'SELECT * FROM customers WHERE wa_id=?', NEW);
  ok('a new number gets a provisional customer record and its order', nc?.provisional === 1 && cnt(app, 'SELECT COUNT(*) n FROM orders WHERE customer_code=?', nc?.code ?? '') === 1, JSON.stringify(nc));
  // slow reply after a payment claim: reminders and escalation start from the claim
  await ev(app, NEW, 'I don pay, ref E-9 from Mama Tee Kitchen');
  for (let i = 0; i < 11; i++) { app.clock.advance(1); tick(app); }
  ok('after a payment claim, Bisi is reminded at 2, 4, 6 and 8 minutes and the owner hears at 10', cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='bisi' AND kind='reminder'") === 4 && cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='owner' AND reason='escalation'") === 1,
    `${cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='bisi' AND kind='reminder'")} reminders, ${cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='owner' AND reason='escalation'")} escalations`);
  // Tuesday: allocation that does not fit, then a change and a cancellation after lock
  at(app, '2026-12-15T05:30:00Z');
  const list = all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-1512' ORDER BY n").map(r => r.order_id);
  ok('the list holds the three paid orders and the cash order; the cancelled and unpaid ones are not on it', JSON.stringify(list) === JSON.stringify([a.id, b.id, d.id, e.id]), list.join(', '));
  await ev(app, 'tunde', 'D-1512 RELEASE'); await ev(app, 'kunle', 'AVAILABLE 1, 2, 3'); await ev(app, 'kunle', 'TRUCK 1 LOADERS 1'); await ev(app, 'kunle', 'TRUCK 2 LOADERS 2');
  await ev(app, 'kunle', 'TRUCK 1 ORDERS 1, 2, 3, 4'); await ev(app, 'kunle', 'LOCK');
  ok('an allocation over the truck capacity will not lock', cnt(app, 'SELECT COUNT(*) n FROM manifests') === 0 && /over its 300-bag capacity/.test(sentTo(app, 'kunle').at(-1) ?? ''), sentTo(app, 'kunle').at(-1)?.slice(0, 120));
  await ev(app, 'kunle', 'TRUCK 2 ORDERS 3, 4'); await ev(app, 'kunle', 'LOCK');
  ok('the same zone can go out on two trucks', cnt(app, "SELECT COUNT(*) n FROM manifests WHERE zone_id='POKA'") === 2);
  const m2 = one(app, 'SELECT id FROM manifests WHERE truck=2').id, m1 = one(app, 'SELECT id FROM manifests WHERE truck=1').id;
  await ev(app, 'tunde', `${m1} LINE 1 BAGS 170`);
  ok('a change after lock that would overload the truck is refused', one(app, 'SELECT version v FROM manifests WHERE id=?', m1).v === 1 && one(app, 'SELECT bags b FROM orders WHERE id=?', a.id).b === 150, `version ${one(app, 'SELECT version v FROM manifests WHERE id=?', m1).v}, order now ${one(app, 'SELECT bags b FROM orders WHERE id=?', a.id).b} bags`);
  await ev(app, 'tunde', `${m2} LINE 1 BAGS 120`);
  const d2 = one(app, 'SELECT * FROM orders WHERE id=?', d.id);
  ok('adding bags to a paid order after lock makes it Part-paid, tells the customer the balance and gives Bisi a task', d2.bags === 120 && d2.payment_status === 'Part-paid' && /8,000/.test(sentTo(app, c(16)).at(-1) ?? '') && cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='verify' AND order_id=? AND state IN ('open','queued')", d.id) === 1,
    `status ${d2.payment_status}; customer last heard: ${sentTo(app, c(16)).at(-1)?.slice(0, 80)}; task ${lastTicket(app, 'verify', d.id)}`);
  const cancelTry = await ev(app, c(9), 'cancel my order, I changed my mind');
  ok('an order already on a locked truck is not cancelled by the bot; Bisi decides', one(app, 'SELECT state s FROM orders WHERE id=?', b.id).s === 'Confirmed' && cancelTry.reason === 'cancel_after_loading_list', `order is ${one(app, 'SELECT state s FROM orders WHERE id=?', b.id).s}; result ${JSON.stringify(cancelTry)}`);
  await ev(app, 'bisi', 'HANDBACK');
  for (const [m, l] of [[m1, 'loader1'], [m2, 'loader2']] as const) { await ev(app, l, 'NEXT'); await ev(app, l, 'NEXT'); await ev(app, l, 'CONFIRM'); await ev(app, 'musa', `${m} DRIVER 1 TRUCK ${m === m1 ? 1 : 2}`); await ev(app, 'musa', `${m} V${one(app, 'SELECT version v FROM manifests WHERE id=?', m).v} CONFIRM DEPARTURE`); }
  ok('both trucks left', cnt(app, 'SELECT COUNT(*) n FROM trips') === 2, `${cnt(app, 'SELECT COUNT(*) n FROM trips')} trips`);
  const before = sentTo(app, c(2)).length;
  await ev(app, c(2), 'when will my water arrive?'); await ev(app, c(2), 'pls when is it coming');
  ok('a customer who asks about the date again always gets an answer', sentTo(app, c(2)).length === before + 2, `${sentTo(app, c(2)).length - before} replies to 2 questions`);
  // Saturday afternoon order: Sunday is never offered, Monday list picks it up
  at(app, '2026-12-19T16:00:00Z');
  const s = await placeOrder(app, c(37), 'send 60 bags to Poka'); await payFull(app, s, c(37), 'E-7');
  await ev(app, 'tunde', `#${lastTicket(app, 'date', s.id)} DATE TOMORROW`);
  ok('Tunde cannot promise a Sunday', one(app, 'SELECT promised_date d FROM orders WHERE id=?', s.id).d === null);
  await date(app, s, '2026-12-21');
  at(app, '2026-12-20T05:30:00Z'); at(app, '2026-12-20T18:05:00Z');
  ok('nothing is listed or reported on a Sunday', cnt(app, "SELECT COUNT(*) n FROM dispatch_batches WHERE date='2026-12-20'") === 0 && cnt(app, "SELECT COUNT(*) n FROM reports WHERE kind='daily' AND period='2026-12-20'") === 0);
  at(app, '2026-12-21T05:30:00Z');
  ok("Saturday's order is on Monday's list", all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-2112'").some(r => r.order_id === s.id), all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-2112'").map(r => r.order_id).join(', '));
  // verified payment feed delivering the same credit twice
  app.flags.paymentFeed = true;
  const f = await placeOrder(app, c(44), 'send 10 bags to Poka');
  const credit = { signature: 'sim-secret', status: 'settled', currency: 'NGN', amount: 4000, reference: 'FEED-1', order_ref: f.id, sender: one(app, 'SELECT name FROM customers WHERE wa_id=?', c(44)).name };
  providerPayment(app, credit); const second = providerPayment(app, credit);
  ok('the payment feed sending the same credit twice records it once and raises nothing', cnt(app, 'SELECT COUNT(*) n FROM payments WHERE order_id=?', f.id) === 1 && cnt(app, 'SELECT COUNT(*) n FROM reconciliation WHERE order_id=?', f.id) === 0, `reconciliation rows: ${cnt(app, 'SELECT COUNT(*) n FROM reconciliation WHERE order_id=?', f.id)}; second result ${JSON.stringify(second).slice(0, 100)}`);
}

export async function sim2(): Promise<SimResult> {
  const app = fresh('2026-12-14T08:00:00Z'); // Monday 9:00
  const checks: Check[] = [];
  const ok = (name: string, cond: boolean, detail = '') => checks.push({ name, ok: !!cond, detail: cond ? '' : detail });
  const c1 = cust(1), c2 = cust(2), c3 = cust(3), c5 = cust(5), c6 = cust(6), c7 = cust(7), c14 = cust(14), c20 = cust(20);

  // ---- Monday: orders come in through the day
  const o1 = await placeOrder(app, c1, 'send 50 bags to Epe');                await payFull(app, o1, c1, 'W-001'); await date(app, o1, '2026-12-15');
  app.clock.advance(35);
  const o2 = await placeOrder(app, c2, 'I need 80 bags for Poka');             await payFull(app, o2, c2, 'W-002', 20000); await date(app, o2, '2026-12-15');
  app.clock.advance(35);
  const o3 = await placeOrder(app, c3, 'abeg send 40 bags to Ikosi, I go pay cash');
  ok('cash order created on the cash path', o3?.payment_path === 'cash', `path was ${o3?.payment_path}; orders for C003: ${cnt(app, "SELECT COUNT(*) n FROM orders WHERE customer_code='C003'")}`);
  app.clock.advance(35); await ev(app, c3, 'when you go bring am?'); await date(app, o3, '2026-12-15');
  const o5 = await placeOrder(app, c5, 'send 120 bags to Ikorodu');           await payFull(app, o5, c5, 'W-005'); await date(app, o5, '2026-12-15');
  app.clock.advance(35);
  const o20 = await placeOrder(app, c20, 'send 100 bags to Owutu on credit'); await date(app, o20, '2026-12-15');
  const o14 = await placeOrder(app, c14, 'send 60 bags to Mile 12 on credit');
  app.clock.advance(35);
  const o6 = await placeOrder(app, c6, 'send 200 bags to Owutu');
  for (let i = 0; i < 90; i++) { app.clock.advance(1); tick(app); } // this customer takes an hour and a half to pay
  await payFull(app, o6, c6, 'W-006'); await date(app, o6, '2026-12-15');
  at(app, '2026-12-14T17:30:00Z'); // 6:30pm, after the order cut-off and outside staffed hours
  const o7 = await placeOrder(app, c7, 'send 60 bags to Mile 12');
  ok('the bot still quotes and takes the order after hours', !!o7 && o7.id !== o6.id);
  at(app, '2026-12-14T18:05:00Z');

  // ---- Tuesday
  at(app, '2026-12-15T05:30:00Z'); // 6:30am cut-off
  const listA = all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-1512' ORDER BY n").map(r => r.order_id);
  ok('Tuesday 6:30 list is the paid and cash orders only, first come first served', JSON.stringify(listA) === JSON.stringify([o1.id, o3.id]), `list was ${listA.join(', ')}`);
  ok('part-paid order is held with a reason', one(app, 'SELECT hold_reason h FROM orders WHERE id=?', o2.id).h === 'payment not verified', String(one(app, 'SELECT hold_reason h FROM orders WHERE id=?', o2.id).h));
  const mA = await dispatch(app, 'D-1512', { 1: [o1.id], 2: [o3.id] }, 1);
  at(app, '2026-12-15T06:00:00Z'); // 7:00am cut-off
  await payFull(app, o7, c7, 'W-007'); await date(app, o7, '2026-12-15');
  const listB = all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-1512B' ORDER BY n").map(r => r.order_id);
  ok('Tuesday 7:00 list: Ikorodu and Owutu orders in received order; late order and pending credit held', JSON.stringify(listB) === JSON.stringify([o5.id, o20.id, o6.id]), `list was ${listB.join(', ')}`);
  const mB = await dispatch(app, 'D-1512B', { 3: [o5.id], 4: [o20.id, o6.id] }, 3);
  at(app, '2026-12-15T10:00:00Z');
  await ret(app, mA[o1.id], o1.id, 'DELIVERED');
  await ret(app, mA[o3.id], o3.id, 'DELIVERED');
  const cashTask = lastTicket(app, 'verify', o3.id);
  ok('Bisi has a task to record the cash received for the cash order', !!cashTask, 'no open payment task exists for the cash order, so the cash can never be recorded');
  if (cashTask) await ev(app, 'bisi', `#${cashTask} VERIFY ₦16,000 CASH PAYER ${name(app, c3)}`);
  await ret(app, mB[o5.id], o5.id, 'PART 100 REASON customer store is full DAMAGED 3');
  await ret(app, mB[o20.id], o20.id, 'DELIVERED');
  await ret(app, mB[o6.id], o6.id, 'FAILED REASON shop closed');
  for (const m of new Set([...Object.values(mA), ...Object.values(mB)])) await ev(app, 'tunde', `${m} FUEL 12000 ALLOWANCE 3000`);
  await ev(app, c2, 'I have paid the balance, ref W-002B'); await payFull(app, one(app, 'SELECT * FROM orders WHERE id=?', o2.id), c2, 'W-002B', 12000);
  ok('a held order whose promise date passed can be re-dated or is carried without a new date task', one(app, 'SELECT dispatch_date d FROM orders WHERE id=?', o2.id).d <= '2026-12-16');
  await ev(app, 'owner', `#${one(app, "SELECT id FROM staff_tickets WHERE type='owner' AND reason='credit' AND order_id=?", o14.id).id} APPROVE`);
  await date(app, one(app, 'SELECT * FROM orders WHERE id=?', o14.id), '2026-12-16');
  const cn = one(app, 'SELECT * FROM credit_notes WHERE order_id=?', o5.id);
  ok('damage on a return raised one credit-note request for Adaeze', cn?.bags === 3 && cn?.value === 1200 && cn?.state === 'adaeze_review', JSON.stringify(cn));
  if (cn) { reviewCreditNote(app, cn.id, true); await ev(app, 'owner', `#${one(app, "SELECT id FROM staff_tickets WHERE type='owner' AND reason='credit_note' ORDER BY id DESC LIMIT 1").id} APPROVE`); }
  at(app, '2026-12-15T18:05:00Z');

  // ---- Wednesday: the held, late and re-delivery orders go out
  at(app, '2026-12-16T05:30:00Z');
  const wA = all(app, "SELECT order_id FROM batch_lines WHERE batch_id='D-1612' ORDER BY n").map(r => r.order_id);
  ok('Wednesday 6:30 list carries the order held on Tuesday', JSON.stringify(wA) === JSON.stringify([o2.id]), `list was ${wA.join(', ')}`);
  const mC = wA.length ? await dispatch(app, 'D-1612', { 1: [o2.id] }, 1) : {};
  at(app, '2026-12-16T06:00:00Z');
  const wB = all(app, "SELECT l.order_id, o.bags - o.delivered_bags b FROM batch_lines l JOIN orders o ON o.id=l.order_id WHERE batch_id='D-1612B' ORDER BY n").map(r => `${r.order_id}:${r.b}`);
  ok('Wednesday 7:00 list: re-deliveries keep their order IDs and original place in the queue, then the late and credit orders',
    JSON.stringify(wB) === JSON.stringify([`${o5.id}:20`, `${o14.id}:60`, `${o6.id}:200`, `${o7.id}:60`]), `list was ${wB.join(', ')}`);
  const mD = wB.length ? await dispatch(app, 'D-1612B', { 3: [o5.id], 4: [o6.id], 5: [o14.id, o7.id] }, 3) : {};
  at(app, '2026-12-16T10:00:00Z');
  for (const [oid, m] of Object.entries({ ...mC, ...mD })) await ret(app, m, oid, 'DELIVERED');
  for (const m of new Set([...Object.values(mC), ...Object.values(mD)])) await ev(app, 'tunde', `${m} FUEL 12000 ALLOWANCE 3000`);
  for (const d of ['16', '17', '18', '19', '20']) at(app, `2026-12-${d}T18:05:00Z`); // 7pm each evening, Wednesday to Sunday
  at(app, '2026-12-21T07:05:00Z'); // Monday 8:05am: weekly reports

  // ---- audit
  const orders = all(app, 'SELECT * FROM orders ORDER BY id');
  ok('eight orders, one ID each', orders.length === 8, `${orders.length} orders`);
  ok('every order ends Delivered with all its bags', orders.every(o => o.state === 'Delivered' && o.delivered_bags === o.bags), orders.filter(o => o.state !== 'Delivered' || o.delivered_bags !== o.bags).map(o => `${o.id} ${o.state} ${o.delivered_bags}/${o.bags}`).join('; '));
  const paid = (id: string) => one(app, 'SELECT COALESCE(SUM(amount),0) s FROM payments WHERE order_id=?', id).s;
  ok('payment status matches the money recorded', orders.every(o => (o.payment_status === 'Paid') === (paid(o.id) === o.total) && paid(o.id) <= o.total), orders.map(o => `${o.id} ${o.payment_status} ${paid(o.id)}/${o.total}`).join('; '));
  ok('transfer and cash orders are Paid; credit orders are Unpaid on approved credit', [o1, o2, o3, o5, o6, o7].every(o => one(app, 'SELECT payment_status s FROM orders WHERE id=?', o.id).s === 'Paid') && [o20, o14].every(o => { const x = one(app, 'SELECT * FROM orders WHERE id=?', o.id); return x.payment_status === 'Unpaid' && x.credit_ok === 1; }),
    orders.map(o => `${o.id} ${o.payment_path} ${o.payment_status}`).join('; '));
  ok('one receipt per payment, numbers unique', cnt(app, 'SELECT COUNT(*) n FROM receipts') === cnt(app, 'SELECT COUNT(*) n FROM payments') && cnt(app, 'SELECT COUNT(DISTINCT number) n FROM receipts') === cnt(app, 'SELECT COUNT(*) n FROM receipts'));
  ok('one departure notice per order and dispatch', orders.every(o => cnt(app, "SELECT COUNT(*) n FROM outbox WHERE kind='departure' AND idem_key LIKE ?", `dispatch:${o.id}:%`) === o.dispatch_count) && one(app, 'SELECT SUM(dispatch_count) s FROM orders').s === 10,
    `dispatch counts ${orders.map(o => o.dispatch_count).join(',')}`);
  ok('a date reached a customer only after Tunde confirmed it', cnt(app, "SELECT COUNT(*) n FROM outbox WHERE body LIKE 'Delivery date confirmed%'") === cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='date' AND state='closed' AND answer LIKE '20%'"));
  const badTruck = all(app, 'SELECT m.id, SUM(l.bags) b, COUNT(DISTINCT o.zone_id) z FROM manifests m JOIN manifest_lines l ON l.manifest_id=m.id AND l.version=m.version JOIN orders o ON o.id=l.order_id GROUP BY m.id').filter(m => m.b > 300 || m.z > 1);
  ok('no truck over 300 bags or serving two zones', !badTruck.length, JSON.stringify(badTruck));
  const daily = sentTo(app, 'owner').filter(b => /daily summary/.test(b));
  ok('daily summary Monday to Saturday, not Sunday, five to seven lines each', daily.length === 6 && daily.every(d => d.split('\n').length >= 5 && d.split('\n').length <= 7), `${daily.length} summaries`);
  const zr = all(app, "SELECT data FROM zone_results WHERE week_start='2026-12-14'").map(r => JSON.parse(r.data));
  ok('weekly zone results cover every zone that had a trip, with no Incomplete', zr.length === 6 && zr.every(z => typeof z.fuel_plus_allowance_result === 'number'), zr.map(z => `${z.zone}:${z.fuel_plus_allowance_result}`).join(' '));
  ok('weekly monitoring report for the week sent on Monday', sentTo(app, 'owner').filter(b => /weekly monitoring, week of 2026-12-14/.test(b)).length === 1);
  const open = all(app, "SELECT id, type, reason, order_id FROM staff_tickets WHERE state IN ('open','queued','pending')");
  ok('no task is left open once every order is delivered and settled', !open.length, open.map(t => `#${t.id} ${t.type}/${t.reason} ${t.order_id ?? ''}`).join('; '));
  const esc = all(app, "SELECT id, context FROM staff_tickets WHERE type='owner' AND reason='escalation'");
  ok('the owner was not sent escalations in a week where staff answered everything', !esc.length, `${esc.length} escalations, e.g. ${esc[0]?.context?.slice(0, 120)}`);
  const rem = cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa='bisi' AND kind='reminder'");
  ok('Bisi was not chased about payments customers had not yet claimed', rem === 0, `${rem} reminders sent to Bisi`);
  const refused = cnt(app, "SELECT COUNT(*) n FROM step_log WHERE step='H7N'");
  ok('no staff command was refused in a normal week', refused === 0, `${refused} refusals: ${all(app, "SELECT body FROM outbox WHERE kind='system' AND (body LIKE '%not %' OR body LIKE 'Format%' OR body LIKE 'Please%') LIMIT 3").map(r => r.body.slice(0, 90)).join(' | ')}`);
  const rows = sheet(app);
  ok('accounts sheet has one row per order and none shows a passed promise', rows.length === 8 && rows.every(r => r.colour === 'green'), rows.filter(r => r.colour !== 'green').map(r => `${r.order} ${r.status_text}`).join('; '));
  ok('credit customers owe exactly what was delivered on credit', customerDebt(app, 'C020') === 40000 && customerDebt(app, 'C014') === 300000 + 24000, `C020 ${customerDebt(app, 'C020')}, C014 ${customerDebt(app, 'C014')}`);
  ok('the approved credit note shows against the damaged order in the accounts row', rows.find(r => r.order === o5.id)?.credit_notes?.[0]?.state === 'approved');
  ok('first reply time logged for every conversation', cnt(app, 'SELECT COUNT(*) n FROM conversations WHERE first_reply_at IS NULL') === 0);
  ok('customers never got two copies of the same message', cnt(app, "SELECT COUNT(*) n FROM (SELECT to_wa, body, COUNT(*) c FROM outbox WHERE to_wa LIKE '234%' GROUP BY to_wa, body HAVING c > 1)") === 0,
    all(app, "SELECT to_wa, body, COUNT(*) c FROM outbox WHERE to_wa LIKE '234%' GROUP BY to_wa, body HAVING c > 1 LIMIT 2").map(r => `${r.c}× "${r.body.slice(0, 70)}"`).join(' | '));
  await edges(ok);
  return { name: 'Simulation 2: a full trading week', checks };
}
