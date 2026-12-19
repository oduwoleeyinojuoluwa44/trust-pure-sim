// Simulation 3: a failure storm. Redelivered webhooks, double-tapped staff commands, the wrong person sending
// a command, customers typing staff commands, bad inputs, an outage, failed sends and a burst of messages at once.
// The books must come out exactly as if none of it had happened.
import type { App } from '../src/core.ts';
import { all } from '../src/core.ts';
import { receive } from '../src/flow.ts';
import { tick, setIntegration } from '../src/ops.ts';
import type { SimResult, Check } from './lib.ts';
import { fresh, ev, btn, cust, one, cnt, placeOrder, sentTo, lastTicket, log } from './lib.ts';

const snapshot = (app: App) => JSON.stringify(['orders', 'payments', 'receipts', 'quotes', 'trips', 'returns', 'manifests', 'manifest_lines', 'dispatch_batches', 'staff_tickets', 'decision_log', 'credit_notes', 'outbox', 'messages', 'payer_aliases', 'reconciliation', 'offers']
  .map(t => [t, cnt(app, `SELECT COUNT(*) n FROM ${t}`)]));

/** Second wave: sloppy typing by staff, the AI service down, mixed-up references and overlapping customers. */
async function wave2(ok: (name: string, cond: boolean, detail?: string) => void) {
  const app = fresh('2026-12-14T08:00:00Z');
  const names = (n: number) => one(app, 'SELECT name FROM customers WHERE wa_id=?', cust(n)).name as string;
  // two customers typing over each other
  await Promise.all(['send 30 bags to Epe', 'send 45 bags to Poka', 'make it 35', 'make it 40 bags', 'hello', 'abeg reply'].map((t, i) => receive(app, { id: 'w2b' + i, from: cust(i % 2 ? 9 : 8), type: 'text', text: t })));
  const q8 = one(app, "SELECT * FROM quotes WHERE customer_code='C008' AND status='open'"), q9 = one(app, "SELECT * FROM quotes WHERE customer_code='C009' AND status='open'");
  ok('two customers typing at once each keep their own quote', q8?.total === 35 * 400 && q9?.total === 40 * 400 && cnt(app, "SELECT COUNT(*) n FROM quotes WHERE status='open'") === 2, `C008 ${q8?.total}, C009 ${q9?.total}`);
  // amounts typed four different ways, all in lower case
  const forms = ['n20,000', '20000', '₦20000.00', 'ngn 20,000'];
  for (let i = 0; i < forms.length; i++) {
    const o = await placeOrder(app, cust(10 + i), 'send 50 bags to Poka');
    await ev(app, 'bisi', `#${lastTicket(app, 'verify', o.id)} verify ${forms[i]} ref low-${i} payer ${names(10 + i).toLowerCase()}`);
    ok(`Bisi's lower-case command with the amount as "${forms[i]}" is understood`, one(app, 'SELECT payment_status s FROM orders WHERE id=?', o.id).s === 'Paid', `status ${one(app, 'SELECT payment_status s FROM orders WHERE id=?', o.id).s}; reply: ${sentTo(app, 'bisi').at(-1)?.slice(0, 100)}`);
    await ev(app, 'tunde', `#${lastTicket(app, 'date', o.id)} date 15/12`);
  }
  ok('Tunde can give the date as 15/12 in lower case', cnt(app, "SELECT COUNT(*) n FROM orders WHERE promised_date='2026-12-15'") === 4, `${cnt(app, "SELECT COUNT(*) n FROM orders WHERE promised_date='2026-12-15'")} of 4 dated`);
  // mixed-up references
  await ev(app, cust(20), 'I want to talk to a person'); await ev(app, cust(21), 'your water was dirty, I want a refund');
  const custBefore = cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa LIKE '234%'");
  await ev(app, 'bisi', 'ok I will call you now');
  ok('with two chats open, a reply with no ticket number goes to nobody', cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa LIKE '234%'") === custBefore && /ticket/i.test(sentTo(app, 'bisi').at(-1) ?? ''));
  const anyVerify = one(app, "SELECT id FROM staff_tickets WHERE type='verify' ORDER BY id LIMIT 1").id, anyHandoff = one(app, "SELECT id FROM staff_tickets WHERE type='handoff' ORDER BY id LIMIT 1").id;
  await ev(app, 'bisi', `#${anyVerify} REPLY hello`); await ev(app, 'owner', `#${anyHandoff} APPROVE`); await ev(app, 'owner', '#99999 APPROVE'); await ev(app, 'tunde', `#${anyHandoff} DATE 2026-12-16`);
  ok('a command aimed at the wrong kind of ticket does nothing', cnt(app, "SELECT COUNT(*) n FROM outbox WHERE to_wa LIKE '234%'") === custBefore && cnt(app, 'SELECT COUNT(*) n FROM decision_log') === 0 && one(app, 'SELECT state s FROM staff_tickets WHERE id=?', anyHandoff).s === 'open');
  await ev(app, 'bisi', `#${anyHandoff} HANDBACK`); await ev(app, 'bisi', 'HANDBACK');
  ok('each chat is handed back by its own ticket number', cnt(app, "SELECT COUNT(*) n FROM conversations WHERE handoff_state='paused'") === 0);
  // the AI service is down
  await setIntegration(app, 'claude', 'down');
  for (const t of ['send 20 bags to Epe', 'hello??', 'are you people there']) await ev(app, cust(25), t);
  ok('with the AI service down: one ticket, one holding reply, no guessed quote', cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE reason='model_error'") === 1 && sentTo(app, cust(25)).length === 1 && cnt(app, "SELECT COUNT(*) n FROM quotes WHERE customer_code='C025'") === 0,
    `${cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE reason='model_error'")} tickets, ${sentTo(app, cust(25)).length} replies`);
  await setIntegration(app, 'claude', 'up'); await ev(app, 'bisi', 'HANDBACK'); await ev(app, cust(25), 'send 20 bags to Epe');
  ok('once it is back and Bisi hands back, the customer is quoted', cnt(app, "SELECT COUNT(*) n FROM quotes WHERE customer_code='C025' AND status='open'") === 1);
  // a voice note fails once, then works
  app.flags.transcriptionFail = true; await ev(app, cust(26), '', { type: 'voice', transcript: 'x' }); app.flags.transcriptionFail = false;
  await ev(app, cust(26), '', { type: 'voice', transcript: 'send thirty bags to Epe' }); app.flags.transcriptionFail = true; await ev(app, cust(26), '', { type: 'voice', transcript: 'x' }); app.flags.transcriptionFail = false;
  ok('one failed voice note, a good one, then another failed one does not count as two failures in a row', cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE reason='voice_unreadable'") === 0 && cnt(app, "SELECT COUNT(*) n FROM quotes WHERE customer_code='C026'") === 1);
  // a zone is switched off between the quote and the confirmation
  await ev(app, cust(27), 'send 20 bags to Ijebu'); app.db.prepare("UPDATE zones SET active=0 WHERE id='IJEBU'").run(); await btn(app, cust(27), 'Confirm');
  ok('a quote for a zone that has since been switched off does not become an order', cnt(app, "SELECT COUNT(*) n FROM orders WHERE customer_code='C027'") === 0, `orders: ${cnt(app, "SELECT COUNT(*) n FROM orders WHERE customer_code='C027'")}; reply: ${sentTo(app, cust(27)).at(-1)?.slice(0, 90)}`);
  // the whole dispatch typed in lower case with extra spaces
  app.clock.set('2026-12-15T05:30:00Z'); tick(app);
  for (const [who, cmd] of [['tunde', '  d-1512   release '], ['kunle', 'available 1,2'], ['kunle', 'truck 1 loaders 1'], ['kunle', 'truck 1 orders 1,2,3,4'], ['kunle', 'lock']] as const) await ev(app, who, cmd);
  const m = one(app, 'SELECT id FROM manifests')?.id as string | undefined;
  for (const cmd of ['next', 'next', 'next', 'next', 'confirm']) await ev(app, 'loader1', cmd);
  if (m) { await ev(app, 'musa', `${m.toLowerCase()} driver 1 truck 1`); await ev(app, 'musa', `${m.toLowerCase()}  v1 confirm departure`); await ev(app, 'musa', `${m.toLowerCase()} return 1 delivered`); }
  ok('a whole dispatch typed in lower case with stray spaces works', !!m && cnt(app, 'SELECT COUNT(*) n FROM trips') === 1 && cnt(app, 'SELECT COUNT(*) n FROM returns') === 1, `manifest ${m}; trips ${cnt(app, 'SELECT COUNT(*) n FROM trips')}; last reply to Musa: ${sentTo(app, 'musa').at(-1)?.slice(0, 90)}`);
}

export async function sim3(): Promise<SimResult> {
  const app = fresh('2026-12-14T08:00:00Z'); // Monday 9:00
  const checks: Check[] = [];
  const ok = (name: string, cond: boolean, detail = '') => checks.push({ name, ok: !!cond, detail: cond ? '' : detail });
  const unchanged = async (name: string, fn: () => Promise<any>) => { const before = snapshot(app).replace(/\["(outbox|messages)",\d+\],?/g, ''); let crash = ''; try { await fn(); } catch (e: any) { crash = String(e?.message ?? e); } const after = snapshot(app).replace(/\["(outbox|messages)",\d+\],?/g, ''); ok(name, !crash && before === after, crash ? 'crashed: ' + crash : `records changed: ${before} → ${after}`); };
  const c1 = cust(1), c2 = cust(2), c8 = cust(8), c9 = cust(9);
  const first = log.length;

  // ---- a burst: the same customer fires five messages at once, and the provider delivers one of them twice
  const burst = ['send 50 bags to Epe', 'hello?', 'are you there', 'send 50 bags to Epe', 'pls reply'].map((t, i) => receive(app, { id: 'burst' + i, from: c1, type: 'text', text: t }));
  burst.push(receive(app, { id: 'burst0', from: c1, type: 'text', text: 'send 50 bags to Epe' }));
  await Promise.all(burst);
  ok('a burst of messages leaves one open quote, not several', cnt(app, "SELECT COUNT(*) n FROM quotes WHERE status='open'") === 1, `${cnt(app, "SELECT COUNT(*) n FROM quotes WHERE status='open'")} open quotes`);
  await btn(app, c1, 'Confirm'); await btn(app, c1, 'Confirm');
  ok('pressing Confirm twice makes one order', cnt(app, 'SELECT COUNT(*) n FROM orders') === 1);
  const o1 = one(app, 'SELECT * FROM orders');

  // ---- customers and the wrong staff trying staff commands
  const vt = lastTicket(app, 'verify', o1.id);
  await unchanged('a customer typing a VERIFY command does not record a payment', async () => { await ev(app, c1, `#${vt} VERIFY ₦20,000 REF FAKE1 PAYER Chika Stores`); });
  ok('…and the order is still Unpaid', one(app, 'SELECT payment_status s FROM orders').s === 'Unpaid');
  await unchanged('Kunle cannot verify a payment', () => ev(app, 'kunle', `#${vt} VERIFY ₦20,000 REF FAKE2 PAYER Chika Stores`));
  await unchanged('Tunde cannot verify a payment', () => ev(app, 'tunde', `#${vt} VERIFY ₦20,000 REF FAKE3 PAYER Chika Stores`));
  await unchanged('Bisi cannot approve an owner decision', () => ev(app, 'bisi', `#${vt} APPROVE`));
  await unchanged('a malformed VERIFY is refused, and the task stays open', () => ev(app, 'bisi', `#${vt} VERIFY twenty thousand`));
  ok('…task still open', one(app, 'SELECT state s FROM staff_tickets WHERE id=?', vt).s === 'open');

  // ---- double-tapped staff commands
  await ev(app, 'bisi', `#${vt} VERIFY ₦20,000 REF TRF900 PAYER Chika Stores`);
  await unchanged('VERIFY sent twice records one payment and one receipt', () => ev(app, 'bisi', `#${vt} VERIFY ₦20,000 REF TRF900 PAYER Chika Stores`));
  ok('…exactly one payment, one receipt, Paid', cnt(app, 'SELECT COUNT(*) n FROM payments') === 1 && cnt(app, 'SELECT COUNT(*) n FROM receipts') === 1 && one(app, 'SELECT payment_status s FROM orders').s === 'Paid');
  const dt = lastTicket(app, 'date', o1.id);
  await unchanged('a date in the past is refused', () => ev(app, 'tunde', `#${dt} DATE 2026-12-01`));
  await unchanged('a Sunday is refused', () => ev(app, 'tunde', `#${dt} DATE 2026-12-20`));
  await unchanged('a nonsense date is refused', () => ev(app, 'tunde', `#${dt} DATE 2026-13-45`));
  await ev(app, 'tunde', `#${dt} DATE 2026-12-15`);
  await unchanged('DATE sent twice changes nothing', () => ev(app, 'tunde', `#${dt} DATE 2026-12-16`));
  ok('…promise date is the first one confirmed, sent once', one(app, 'SELECT promised_date d FROM orders').d === '2026-12-15' && sentTo(app, c1).filter(b => /Delivery date confirmed/.test(b)).length === 1);

  // ---- bad customer inputs
  for (const [text, label] of [['send 999999999 bags to Epe', 'an absurd quantity'], ['send -5 bags to Epe', 'a negative quantity'], ["send 50 bags to Epe'; DROP TABLE orders;--", 'SQL in a message'], ['', 'an empty message'], ['x'.repeat(5000), 'a 5,000-character message']] as const) {
    let crash = ''; const before = cnt(app, 'SELECT COUNT(*) n FROM orders');
    try { await ev(app, c9, text); await btn(app, c9, 'Confirm'); } catch (e: any) { crash = String(e?.message ?? e); }
    const made = one(app, "SELECT bags FROM orders WHERE customer_code='C009' ORDER BY created_at DESC, id DESC LIMIT 1");
    ok(`${label} does not crash or create a wrong order`, !crash && (cnt(app, 'SELECT COUNT(*) n FROM orders') === before || (label === 'SQL in a message' && made?.bags === 50)), crash || `created an order for ${made?.bags} bags`);
    await ev(app, 'bisi', 'HANDBACK'); // clear any ticket the odd message raised
    for (const q of all(app, "SELECT id FROM orders WHERE customer_code='C009'")) app.db.prepare("UPDATE orders SET state='Cancelled', cancel_reason='other' WHERE id=?").run(q.id);
  }
  ok('orders table survived', cnt(app, 'SELECT COUNT(*) n FROM orders') >= 1);

  // ---- outage in the middle of the day
  await setIntegration(app, 'whatsapp', 'down');
  await receive(app, { id: 'out1', from: c2, type: 'text', text: 'send 70 bags to Poka' });
  await receive(app, { id: 'out2', from: c2, type: 'button', payload: 'Confirm' });
  app.clock.advance(20); tick(app); tick(app); tick(app);
  ok('one alert each to Emmanuel and Tunde however often the clock ticks', sentTo(app, 'emmanuel').filter(b => /^ALERT/.test(b)).length === 1 && sentTo(app, 'tunde').filter(b => /^ALERT/.test(b)).length === 1);
  await setIntegration(app, 'whatsapp', 'up');
  await receive(app, { id: 'out1', from: c2, type: 'text', text: 'send 70 bags to Poka' }); // provider retries after recovery
  await receive(app, { id: 'out2', from: c2, type: 'button', payload: 'Confirm' });
  const o2 = one(app, "SELECT * FROM orders WHERE customer_code='C002'");
  ok('messages queued during the outage are processed once, in order', !!o2 && o2.bags === 70 && cnt(app, "SELECT COUNT(*) n FROM orders WHERE customer_code='C002'") === 1, `orders for C002: ${cnt(app, "SELECT COUNT(*) n FROM orders WHERE customer_code='C002'")}`);

  // ---- a send failure while a receipt goes out
  app.flags.whatsappFail = true;
  await ev(app, 'bisi', `#${lastTicket(app, 'verify', o2.id)} VERIFY ₦28,000 REF TRF901 PAYER Tolu Stores`);
  app.flags.whatsappFail = false;
  const rc = all(app, 'SELECT * FROM receipts WHERE order_id=?', o2.id);
  ok('a failed send still leaves one payment and one receipt number, flagged for follow-up', rc.length === 1 && one(app, 'SELECT payment_status s FROM orders WHERE id=?', o2.id).s === 'Paid' && cnt(app, "SELECT COUNT(*) n FROM outbox WHERE status='failed' AND fail_action IS NOT NULL") >= 1);
  await ev(app, 'bisi', `RESEND ${rc[0]?.number}`); await ev(app, 'bisi', `RESEND ${rc[0]?.number}`);
  ok('a second RESEND does not send it a third time', sentTo(app, cust(2)).filter(b => b.includes(String(rc[0]?.number))).length === 2, `${sentTo(app, cust(2)).filter(b => b.includes(String(rc[0]?.number))).length} copies`);
  ok('the failed receipt can be sent again under the same number', cnt(app, "SELECT COUNT(*) n FROM outbox WHERE idem_key LIKE 'receipt:%' AND status='sent' AND body LIKE ?", `%${rc[0]?.number}%`) >= 1, 'there is no way to resend a receipt whose send failed; the customer never gets it');
  await ev(app, 'tunde', `#${lastTicket(app, 'date', o2.id)} DATE 2026-12-15`);

  // ---- Tuesday dispatch with every command doubled or sent by the wrong person
  app.clock.set('2026-12-15T05:30:00Z'); tick(app); tick(app); tick(app);
  ok('the cut-off builds one list however often the clock ticks', cnt(app, 'SELECT COUNT(*) n FROM dispatch_batches') === 1 && cnt(app, 'SELECT COUNT(*) n FROM batch_lines') === 2, `${cnt(app, 'SELECT COUNT(*) n FROM dispatch_batches')} lists, ${cnt(app, 'SELECT COUNT(*) n FROM batch_lines')} lines`);
  await unchanged('Bisi cannot release the dispatch list', () => ev(app, 'bisi', 'D-1512 RELEASE'));
  await unchanged('Kunle cannot allocate before Tunde releases', async () => { await ev(app, 'kunle', 'AVAILABLE 1, 2'); await ev(app, 'kunle', 'TRUCK 1 ORDERS 1, 2'); await ev(app, 'kunle', 'LOCK'); });
  await unchanged("yesterday's or a made-up list number is refused", () => ev(app, 'tunde', 'D-1412 RELEASE'));
  await ev(app, 'tunde', 'D-1512 RELEASE'); await ev(app, 'tunde', 'D-1512 RELEASE');
  await ev(app, 'kunle', 'AVAILABLE 1, 2, 9, 44'); await ev(app, 'kunle', 'TRUCK 9 LOADERS 1'); await ev(app, 'kunle', 'TRUCK 1 LOADERS 1'); await ev(app, 'kunle', 'TRUCK 2 LOADERS 2');
  await ev(app, 'kunle', 'TRUCK 1 ORDERS 1, 7'); await ev(app, 'kunle', 'TRUCK 2 ORDERS 2');
  await ev(app, 'kunle', 'LOCK');
  await unchanged('LOCK sent twice makes no second manifest', () => ev(app, 'kunle', 'LOCK'));
  ok('two manifests, one per truck and zone', cnt(app, 'SELECT COUNT(*) n FROM manifests') === 2, `${cnt(app, 'SELECT COUNT(*) n FROM manifests')} manifests`);
  const m1 = one(app, 'SELECT id FROM manifests WHERE truck=1')?.id, m2 = one(app, 'SELECT id FROM manifests WHERE truck=2')?.id;
  await unchanged('a loader not on any truck cannot tick a line', () => ev(app, 'loader5', 'NEXT'));
  await unchanged('Musa cannot release before loading is confirmed', async () => { await ev(app, 'musa', `${m1} DRIVER 1 TRUCK 1`); await ev(app, 'musa', `${m1} V1 CONFIRM DEPARTURE`); });
  await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'NEXT'); await ev(app, 'loader1', 'NEXT');
  ok('extra NEXT taps tick nothing twice', cnt(app, 'SELECT COUNT(*) n FROM manifest_lines WHERE manifest_id=? AND checked_at IS NOT NULL', m1) === 1);
  await ev(app, 'loader1', 'CONFIRM'); await ev(app, 'loader1', 'CONFIRM');
  await unchanged('a driver number that does not exist is refused', () => ev(app, 'musa', `${m1} DRIVER 12 TRUCK 1`));
  await unchanged('departure without the version number is refused', () => ev(app, 'musa', `${m1} CONFIRM DEPARTURE`));
  await unchanged('departure quoting a version that never existed is refused', () => ev(app, 'musa', `${m1} V7 CONFIRM DEPARTURE`));
  await unchanged('Kunle cannot confirm a departure', () => ev(app, 'kunle', `${m1} V1 CONFIRM DEPARTURE`));
  await ev(app, 'musa', `${m1} DRIVER 1 TRUCK 1`);
  await ev(app, 'musa', `${m1} V1 CONFIRM DEPARTURE`); await ev(app, 'musa', `${m1} V1 CONFIRM DEPARTURE`); await ev(app, 'musa', `${m1} V1 CONFIRM DEPARTURE`);
  ok('three departure confirmations make one trip and one customer notice', cnt(app, 'SELECT COUNT(*) n FROM trips') === 1 && sentTo(app, c1).filter(b => /has left our depot/.test(b)).length === 1);
  await unchanged('a manifest cannot be edited after it has left', () => ev(app, 'tunde', `${m1} LINE 1 BAGS 500`));
  await unchanged('a part delivery of more bags than were loaded is refused', () => ev(app, 'musa', `${m1} RETURN 1 PART 80 REASON test`));
  await unchanged('a failed delivery with no reason is refused', () => ev(app, 'musa', `${m1} RETURN 1 FAILED`));
  await ev(app, 'musa', `${m1} RETURN 1 DELIVERED`);
  await unchanged('a return recorded twice counts once', async () => { await ev(app, 'musa', `${m1} RETURN 1 DELIVERED`); await ev(app, 'musa', `${m1} RETURN 1 FAILED REASON changed my mind`); });
  ok('delivered bags equal the order', one(app, 'SELECT delivered_bags d FROM orders WHERE id=?', o1.id).d === 50);
  await unchanged('a return on a truck that has not left is refused', () => ev(app, 'musa', `${m2} RETURN 1 DELIVERED`));
  await unchanged('trip costs on a truck that has not left are refused', () => ev(app, 'tunde', `${m2} FUEL 9000 ALLOWANCE 3000`));

  // ---- the whole day's webhooks redelivered by the provider
  await unchanged(`all ${log.length - first} events of the day redelivered with the same IDs change nothing`, async () => { for (const e of log.slice(first)) await receive(app, e); });
  const msgs = cnt(app, 'SELECT COUNT(*) n FROM outbox'), ins = cnt(app, 'SELECT COUNT(*) n FROM messages');
  for (const e of log.slice(first, first + 40)) await receive(app, e);
  ok('…and no message is sent or stored twice', cnt(app, 'SELECT COUNT(*) n FROM outbox') === msgs && cnt(app, 'SELECT COUNT(*) n FROM messages') === ins);

  // ---- handoff abuse
  await ev(app, c8, 'I want to talk to a person');
  await unchanged('a customer typing HANDBACK does not resume the bot', () => ev(app, c8, 'HANDBACK'));
  ok('…chat is still with Bisi', one(app, 'SELECT handoff_state s FROM conversations WHERE wa_id=?', c8).s === 'paused');
  await ev(app, 'bisi', 'HANDBACK'); await ev(app, 'bisi', 'HANDBACK');
  ok('HANDBACK twice resumes once and leaves no ticket open', one(app, 'SELECT handoff_state s FROM conversations WHERE wa_id=?', c8).s === 'active' && cnt(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='handoff' AND state!='closed'") === 0);
  const staffErr = sentTo(app, 'bisi').concat(sentTo(app, 'tunde'), sentTo(app, 'kunle'), sentTo(app, 'musa'), sentTo(app, 'loader5')).filter(b => /undefined|null|NaN|\[object/.test(b));
  ok('no reply to staff contains "undefined", "null" or "NaN"', !staffErr.length, staffErr.slice(0, 2).join(' | '));
  const custErr = all(app, "SELECT body FROM outbox WHERE to_wa LIKE '234%'").map(r => r.body as string).filter(b => /undefined|null|NaN|\[object/.test(b));
  ok('no message to a customer contains "undefined", "null" or "NaN"', !custErr.length, custErr.slice(0, 2).join(' | '));
  await wave2(ok);
  return { name: 'Simulation 3: failure storm', checks };
}
