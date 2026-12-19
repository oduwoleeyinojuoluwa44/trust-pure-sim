// Workflows A (intake), B (AI interpretation), C (quote and order), H (handoff and staff router),
// P (payment and receipt), D (date and credit), O (owner approvals) and F1/F2 (AI failure).
// Every function records the step IDs it passes through, using the same IDs as the flowchart.
import fs from 'node:fs';
import path from 'node:path';
import type { App, Row } from './core.ts';
import { ord, all, get, run, iso, J, P, naira, step, send, sendFailed, changeLog, staffWa, staffByWa, setting, setSetting, staffed, lagosDate, lagosHM, addDays, isWorkingDay } from './core.ts';
import type { AiOutput } from './ai.ts';
import { buildContext, validateOutput, PROMPT_VERSION } from './ai.ts';
import { staffOps } from './ops.ts';
import { simplePdf } from './pdf.ts';

export interface WaEvent {
  id: string; from: string; type: 'text' | 'voice' | 'image' | 'button' | 'status';
  text?: string; payload?: string; transcript?: string | null; providerId?: string; status?: string;
}

const chains = new WeakMap<App, Promise<any>>();
/** A1: every WhatsApp event enters here, one at a time. */
export function receive(app: App, ev: WaEvent): Promise<Row> {
  const next = (chains.get(app) ?? Promise.resolve()).then(() => intake(app, ev));
  chains.set(app, next.catch(() => {}));
  return next;
}

async function intake(app: App, ev: WaEvent): Promise<Row> {
  if (get(app, "SELECT 1 FROM integrations WHERE name IN ('whatsapp','database') AND state='down'")) {
    run(app, 'INSERT INTO inbound_queue(payload, queued_at) VALUES (?,?)', J(ev), iso(app));
    return { queued: true };
  }
  step(app, 'A1');
  step(app, 'A2');
  if (get(app, 'SELECT 1 FROM inbound_events WHERE event_id=?', ev.id)) { step(app, 'A3'); return { duplicate: true }; }
  step(app, 'A4');
  run(app, 'INSERT INTO inbound_events(event_id, received_at, payload) VALUES (?,?,?)', ev.id, iso(app), J(ev));
  step(app, 'A5');
  if (ev.type === 'status') {
    step(app, 'A6');
    const m = get(app, 'SELECT id FROM outbox WHERE id=?', Number(ev.providerId));
    if (m) { run(app, 'UPDATE outbox SET status=? WHERE id=?', ev.status ?? 'delivered', m.id); if (ev.status === 'failed') sendFailed(app, m.id); }
    return { status: ev.status };
  }
  const staff = staffByWa(app, ev.from);
  if (staff) {
    run(app, 'INSERT INTO messages(event_id, from_wa, type, text, at, ord) VALUES (?,?,?,?,?,?)', ev.id, ev.from, ev.type, ev.text || ev.payload || '', iso(app), ord());
    step(app, 'H10');
    return staffRouter(app, staff, (ev.text || ev.payload || '').trim());
  }
  // customer
  run(app, 'INSERT OR IGNORE INTO conversations(wa_id, first_incoming_at) VALUES (?,?)', ev.from, iso(app));
  let conv = get(app, 'SELECT * FROM conversations WHERE wa_id=?', ev.from)!;
  const msg = run(app, 'INSERT INTO messages(event_id, conversation_id, from_wa, type, text, at, ord) VALUES (?,?,?,?,?,?,?)', ev.id, conv.id, ev.from, ev.type, ev.text || ev.payload || '', iso(app), ord());
  step(app, 'A7');
  if (conv.handoff_state === 'paused') {
    step(app, 'A8');
    const t = get(app, "SELECT * FROM staff_tickets WHERE conversation_id=? AND type='handoff' AND state IN ('open','queued','answered') ORDER BY id DESC LIMIT 1", conv.id);
    if (t) {
      run(app, 'UPDATE messages SET ticket_id=? WHERE id=?', t.id, msg.lastInsertRowid);
      if (t.state === 'answered') run(app, "UPDATE staff_tickets SET state='open' WHERE id=?", t.id);
      send(app, staffWa(app, 'BIS'), `#${t.id} new message from ${custLabel(app, conv)}: "${ev.transcript ?? ev.text ?? ev.payload ?? '[' + ev.type + ']'}"\nReply: #${t.id} REPLY your wording`, { key: `a8:${ev.id}`, kind: 'ticket' });
    }
    return { paused: true };
  }
  step(app, 'A9');
  let text = ev.text ?? '';
  if (ev.type === 'voice') {
    step(app, 'A10');
    const transcript = app.flags.transcriptionFail ? null : (ev.transcript ?? null);
    run(app, 'UPDATE messages SET transcript=? WHERE id=?', transcript, msg.lastInsertRowid);
    step(app, 'A11');
    if (!transcript || !transcript.trim()) {
      step(app, 'A12');
      const fails = conv.voice_fail_count + 1;
      run(app, 'UPDATE conversations SET voice_fail_count=? WHERE id=?', fails, conv.id);
      if (fails >= 2) return handoff(app, conv, 'voice_unreadable', 'Two voice notes could not be transcribed.');
      send(app, conv.wa_id, 'Sorry, we could not hear that voice note clearly. Please type your order, for example: "50 bags to Poka".', { actor: 'AI', key: `a12:${ev.id}` });
      return { asked_to_type: true };
    }
    run(app, 'UPDATE conversations SET voice_fail_count=0 WHERE id=?', conv.id);
    text = transcript;
  }
  if (ev.type === 'button') {
    const handled = await button(app, conv, (ev.payload ?? '').toUpperCase());
    if (handled) return handled;
    text = ev.payload ?? '';
  }
  return interpret(app, conv, text, ev.type);
}

// ------------------------------------------------------------------ B: conversation and AI
async function callAi(app: App, conv: Row, text: string, type: string): Promise<string> {
  if (app.flags.aiForceError) throw new Error('Claude call failed (simulated)');
  if (app.flags.aiForceInvalid > 0) { app.flags.aiForceInvalid--; return '{"intent":"order","tool":"mark_order_paid","items":[{"sku":"SACHET","quantity":50}]'; }
  if (get(app, "SELECT 1 FROM integrations WHERE name='claude' AND state='down'")) throw new Error('Claude integration is down');
  return app.ai.interpret(buildContext(app, conv, type), text);
}

async function interpret(app: App, conv: Row, text: string, type: string): Promise<Row> {
  step(app, 'B1');
  step(app, 'B2');
  let raw = '', err = '';
  try { raw = await callAi(app, conv, text, type); } catch (e: any) { err = String(e?.message ?? e); }
  step(app, 'B3');
  let v = err ? { ok: false as const, errors: [err] } : validateOutput(app, raw);
  if (!v.ok) {
    step(app, 'B4', v.errors.join('; '));
    raw = ''; err = '';
    try { raw = await callAi(app, conv, text, type); } catch (e: any) { err = String(e?.message ?? e); }
    v = err ? { ok: false as const, errors: [err] } : validateOutput(app, raw);
    if (!v.ok) return aiFailure(app, conv, v.errors.join('; '));
  }
  const out = v.out;
  step(app, 'B5');
  if (out.handoff_reason) return handoff(app, conv, out.handoff_reason, text);

  // The system, not the model, keeps the cart. Fields the customer has not given stay empty.
  let cart = P(conv.cart);
  const ordering = ['order', 'change', 'confirm'].includes(out.intent);
  if (ordering) {
    cart = cart ?? { items: [], zone: null, place: null, payment_path: null, started_at: iso(app) };
    for (const it of out.items) { const ex = cart.items.find((i: any) => i.sku === it.sku); if (ex) { if (it.quantity) ex.quantity = it.quantity; } else cart.items.push({ ...it }); }
    if (out.items.length && out.items.every(i => i.quantity)) cart.items = cart.items.filter((i: any) => out.items.some(o => o.sku === i.sku) || i.quantity);
    cart.zone = out.zone ?? cart.zone; cart.place = out.place ?? cart.place; cart.payment_path = out.payment_path ?? cart.payment_path;
    if (out.business_name) cart.business_name = out.business_name;
    if (out.payer) cart.payer = out.payer;
    run(app, 'UPDATE conversations SET cart=? WHERE id=?', J(cart), conv.id);
    conv = get(app, 'SELECT * FROM conversations WHERE id=?', conv.id)!;
  }
  if (out.intent === 'change' && !out.items.length && !out.unclear.length && get(app, "SELECT 1 FROM quotes WHERE conversation_id=? AND status='open'", conv.id)) {
    step(app, 'C6');
    run(app, "UPDATE conversations SET pending='edit' WHERE id=?", conv.id);
    send(app, conv.wa_id, 'No problem, the quote is still open. How many bags would you like instead?', { actor: 'AI' });
    return { editing: true };
  }
  step(app, 'B6');
  const unclear = [...out.unclear];
  const offCatalogue = ordering && cart.items.some((i: any) => !get(app, 'SELECT 1 FROM products WHERE sku=? AND active=1', i.sku));
  const hasOrderOpen = !!get(app, "SELECT 1 FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state='Confirmed' AND o.payment_status!='Paid'", conv.wa_id);
  if (out.intent !== 'confirm' && ordering && !(out.payment_path && !out.items.length && hasOrderOpen) && conv.pending !== 'collect_customer'
    && !offCatalogue && !cart.items.some((i: any) => i.quantity) && !unclear.includes('quantity')) unclear.push('quantity');
  if (unclear.length || out.confidence < 0.6) {
    step(app, 'B7');
    if (conv.clarify_count >= 1) return handoff(app, conv, 'uncertain', text);
    step(app, 'B7R');
    const qn = out.clarification ?? (unclear[0] === 'quantity' ? 'How many bags would you like?' : 'Sorry, could you tell us a little more about what you need?');
    send(app, conv.wa_id, qn, { actor: 'AI' });
    run(app, 'UPDATE conversations SET clarify_count=clarify_count+1, last_bot_question=? WHERE id=?', qn, conv.id);
    return { clarification: qn };
  }
  run(app, 'UPDATE conversations SET clarify_count=0 WHERE id=?', conv.id);
  step(app, 'B8');
  switch (out.intent) {
    case 'order': case 'change': case 'confirm': return orderFlow(app, conv, out);
    case 'zone_query': return zoneQuery(app, conv, out, text);
    case 'bargain': return bargain(app, conv, out, text);
    case 'paid_claim': return paymentClaim(app, conv, out);
    case 'date_query': return dateQuestion(app, conv);
    case 'cancel': return cancel(app, conv, out);
    case 'payment_details': return paymentDetails(app, conv);
    case 'acknowledge': send(app, conv.wa_id, 'You are welcome. Message us any time you need sachet water.', { actor: 'AI' }); return { ack: true };
    default: return catalogue(app, conv);
  }
}

function catalogue(app: App, conv: Row, lead = ''): Row {
  step(app, 'B9');
  const items = all(app, 'SELECT * FROM products WHERE active=1 AND available=1');
  const body = (lead ? lead + '\n' : 'Welcome to Trust Pure Sachet Water.\n') +
    items.map(p => `• ${p.name}: ${p.unit} at ${naira(p.price)}`).join('\n') + '\nTell us how many bags and where to deliver, or send a voice note.';
  send(app, conv.wa_id, body, { actor: 'AI', kind: 'menu', buttons: ['Order sachet bags', 'Talk to staff'] });
  return { catalogue: items.length };
}

function zoneQuery(app: App, conv: Row, out: AiOutput, text: string): Row {
  step(app, 'B10');
  const z = out.zone ? get(app, 'SELECT * FROM zones WHERE id=?', out.zone) : null;
  if (z?.active) return catalogue(app, conv, `Yes, we deliver to ${out.place ?? z.name}.`);
  return declineZone(app, conv, out.place ?? z?.name ?? 'that area', text);
}
function declineZone(app: App, conv: Row, place: string, text: string): Row {
  step(app, 'B10N');
  run(app, 'INSERT INTO zone_requests(conversation_id, place, message, at) VALUES (?,?,?,?)', conv.id, place, text, iso(app));
  send(app, conv.wa_id, `Thank you for asking. We do not deliver to ${place} yet, so we cannot promise a delivery there. We have noted your request for the owner.`, { actor: 'AI' });
  return { zone_declined: place };
}

function bargain(app: App, conv: Row, out: AiOutput, text: string): Row {
  step(app, 'B11');
  const sku = out.items[0]?.sku ?? 'SACHET';
  const prod = get(app, 'SELECT * FROM products WHERE sku=?', sku)!;
  const bands = setting(app, 'negotiation_bands');
  const band = bands.status === 'set' ? bands.value?.[sku] : null;
  const logOffer = (reply: string, accepted = 0) => run(app, 'INSERT INTO offers(conversation_id, sku, offered_price, reply, accepted, approval_version, at) VALUES (?,?,?,?,?,?,?)',
    conv.id, sku, out.offered_price, reply, accepted, get(app, "SELECT approval_version v FROM settings WHERE key='negotiation_bands'")?.v ?? null, iso(app));
  if (!band || out.offered_price == null) {
    step(app, 'B12');
    if (conv.bargain_count >= 1) { logOffer('handed to Bisi'); return handoff(app, conv, band ? 'insists_on_discount' : 'insists_below_list_price', text, { offered_price: out.offered_price, list_price: prod.price }); }
    step(app, 'B12R');
    const reply = `Our price is ${naira(prod.price)} per ${prod.unit}.`;
    send(app, conv.wa_id, reply + ' How many bags would you like?', { actor: 'AI' });
    logOffer(reply);
    run(app, 'UPDATE conversations SET bargain_count=bargain_count+1 WHERE id=?', conv.id);
    return { list_price: prod.price };
  }
  step(app, 'B13');
  if (out.offered_price < band.floor) { logOffer('below floor: handed to Bisi'); return handoff(app, conv, 'below_floor', text, { offered_price: out.offered_price, floor: band.floor }); }
  step(app, 'B14');
  const price = Math.min(out.offered_price, prod.price);
  logOffer(`accepted at ${price}`, 1);
  run(app, 'UPDATE conversations SET agreed_price=? WHERE id=?', price, conv.id);
  conv = get(app, 'SELECT * FROM conversations WHERE id=?', conv.id)!;
  const cart = P(conv.cart);
  if (cart?.items?.some((i: any) => i.quantity)) return orderFlow(app, conv, { ...out, intent: 'change' });
  send(app, conv.wa_id, `${naira(price)} per bag is fine. How many bags would you like, and where should we deliver?`, { actor: 'AI' });
  return { accepted_price: price };
}

// ------------------------------------------------------------------ C: quote, order and duplicates
export function orderFlow(app: App, conv: Row, out: AiOutput): Row {
  const cart = P(conv.cart) ?? { items: [] };
  step(app, 'C1');
  step(app, 'C2');
  let cust = get(app, 'SELECT * FROM customers WHERE wa_id=?', conv.wa_id);
  if (!cust) {
    step(app, 'C2N');
    const name = out.business_name ?? cart.business_name;
    if (!name) {
      run(app, "UPDATE conversations SET pending='collect_customer' WHERE id=?", conv.id);
      send(app, conv.wa_id, 'Welcome. Before we quote, please send your business name and delivery area, for example: "Chika Stores, Poka".', { actor: 'AI' });
      return { collecting_customer: true };
    }
    const n = (get(app, "SELECT MAX(CAST(SUBSTR(code,2) AS INTEGER)) m FROM customers")?.m ?? 0) + 1;
    const code = 'C' + String(n).padStart(3, '0');
    run(app, 'INSERT INTO customers(code, name, wa_id, zone_id, provisional, created_at) VALUES (?,?,?,?,1,?)', code, name, conv.wa_id, cart.zone ?? out.zone ?? null, iso(app));
    changeLog(app, 'customer', code, 'provisional customer created, flagged for Adaeze review', { name, wa_id: conv.wa_id }, 'SYS');
    cust = get(app, 'SELECT * FROM customers WHERE code=?', code)!;
  }
  if (conv.customer_code !== cust.code || conv.pending === 'collect_customer') run(app, 'UPDATE conversations SET customer_code=?, pending=NULL WHERE id=?', cust.code, conv.id);
  conv = get(app, 'SELECT * FROM conversations WHERE id=?', conv.id)!;
  // A payment-path choice on an order that already exists (C9)
  const openOrder = get(app, "SELECT * FROM orders WHERE customer_code=? AND state='Confirmed' AND payment_status!='Paid' ORDER BY created_at DESC LIMIT 1", cust.code);
  if (out.payment_path && !out.items.length && !cart.items.some((i: any) => i.quantity) && openOrder) return choosePath(app, openOrder, out.payment_path);
  if (out.intent === 'confirm' && !out.items.length) return confirmQuote(app, conv);
  return quoteFlow(app, conv, cust, cart, {});
}

function quoteFlow(app: App, conv: Row, cust: Row, cart: any, o: { requote?: boolean; allowDuplicate?: boolean }): Row {
  step(app, 'C3');
  const problems: string[] = [];
  const items = (cart.items ?? []).filter((i: any) => i.sku);
  if (!items.length || items.some((i: any) => !Number.isInteger(i.quantity) || i.quantity <= 0)) problems.push('Please tell us a whole number of bags, for example 50.');
  for (const it of items) {
    const p = get(app, 'SELECT * FROM products WHERE sku=?', it.sku);
    if (!p || !p.active) problems.push('We only supply sachet water in bags of 20 for now.');
    else if (!p.available) problems.push(`${p.name} is not available right now.`);
  }
  const zoneId = cart.zone ?? (cart.place ? null : cust.zone_id);
  const zone = zoneId ? get(app, 'SELECT * FROM zones WHERE id=?', zoneId) : null;
  if (!zone && cart.place) { step(app, 'C3N'); const place = cart.place; cart.place = null; run(app, 'UPDATE conversations SET cart=? WHERE id=?', J(cart), conv.id); return declineZone(app, conv, place, 'order for ' + place); }
  if (!zone) problems.push('Which area should we deliver to?');
  else if (!zone.active) { step(app, 'C3N'); return declineZone(app, conv, zone.name, 'order for ' + zone.name); }
  if (problems.length) {
    step(app, 'C3N');
    const body = [...new Set(problems)].join(' ');
    send(app, conv.wa_id, body, { actor: 'AI' });
    if (items.some((i: any) => !get(app, 'SELECT 1 FROM products WHERE sku=? AND active=1', i.sku))) { cart.items = items.filter((i: any) => get(app, 'SELECT 1 FROM products WHERE sku=? AND active=1', i.sku)); run(app, 'UPDATE conversations SET cart=? WHERE id=?', J(cart), conv.id); }
    return { invalid: body };
  }
  const bags = items.reduce((s: number, i: any) => s + i.quantity, 0);
  const biggest = get(app, 'SELECT MAX(capacity_bags) c FROM trucks')?.c;
  if (biggest != null && bags > biggest) return handoff(app, conv, 'exceeds_truck_capacity', `${bags} bags is more than one truck carries (${biggest}).`, { bags, truck_capacity: biggest });
  if (!o.requote) {
    step(app, 'C3D');
    const since = new Date(app.clock.now().getTime() - 30 * 60000).toISOString();
    const dup = get(app, "SELECT id FROM orders WHERE customer_code=? AND bags=? AND received_at>=? AND state!='Cancelled'", cust.code, bags, since);
    if (dup && !o.allowDuplicate) return handoff(app, conv, 'possible_duplicate', `Same ${bags} bags as ${dup.id} within 30 minutes.`, { existing_order: dup.id });
  }
  const q = createQuote(app, conv, cust, items, zone!.id, 'whatsapp');
  sendQuote(app, conv, q);
  return { quote: q.id, version: q.version, total: q.total };
}

function createQuote(app: App, conv: Row | null, cust: Row, items: any[], zoneId: string, source: string): Row {
  step(app, 'C4');
  // Amounts come from the database. The model never writes a price or a total.
  const lines = items.map((i: any) => { const p = get(app, 'SELECT * FROM products WHERE sku=?', i.sku)!; const price = conv?.agreed_price ?? p.price; return { sku: i.sku, name: p.name, qty: i.quantity, price, amount: price * i.quantity }; });
  const charges: { name: string; amount: number }[] = setting(app, 'authorised_charges').value ?? [];
  const total = lines.reduce((s, l) => s + l.amount, 0) + charges.reduce((s, c) => s + c.amount, 0);
  const version = (get(app, 'SELECT MAX(version) v FROM quotes WHERE conversation_id IS ? AND customer_code=?', conv?.id ?? null, cust.code)?.v ?? 0) + 1;
  if (conv) run(app, "UPDATE quotes SET status='superseded' WHERE conversation_id=? AND status='open'", conv.id);
  const pv = get(app, "SELECT approval_version v FROM settings WHERE key='list_price'")?.v ?? 1;
  const r = run(app, 'INSERT INTO quotes(conversation_id, customer_code, version, lines, charges, total, zone_id, price_version, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    conv?.id ?? null, cust.code, version, J(lines), J(charges), total, zoneId, pv, source, iso(app));
  return get(app, 'SELECT * FROM quotes WHERE id=?', Number(r.lastInsertRowid))!;
}

function quoteText(app: App, q: Row): string {
  const zone = get(app, 'SELECT name FROM zones WHERE id=?', q.zone_id)?.name;
  const lines = P(q.lines).map((l: any) => `${l.qty} × ${l.name} at ${naira(l.price)} = ${naira(l.amount)}`);
  const charges = P(q.charges).map((c: any) => `${c.name}: ${naira(c.amount)}`);
  return [`Quote (version ${q.version}) for delivery to ${zone}:`, ...lines, ...charges, `Total: ${naira(q.total)}`].join('\n');
}
function sendQuote(app: App, conv: Row, q: Row): void {
  step(app, 'C5');
  send(app, conv.wa_id, quoteText(app, q) + '\nPlease confirm, edit the quantity, or ask for our staff.', { actor: 'AI', kind: 'quote', buttons: ['Confirm', 'Edit', 'Talk to staff'], key: `quote:${q.id}` });
}

async function button(app: App, conv: Row, payload: string): Promise<Row | null> {
  if (['CONFIRM', 'EDIT', 'TALK TO STAFF', 'STAFF'].includes(payload)) {
    if (payload === 'CONFIRM') return confirmQuote(app, conv);
    step(app, 'C6');
    if (payload === 'EDIT') {
      run(app, "UPDATE conversations SET pending='edit' WHERE id=?", conv.id);
      send(app, conv.wa_id, 'No problem. How many bags would you like instead?', { actor: 'AI' });
      return { editing: true };
    }
    return handoff(app, conv, 'asks_for_person', 'Customer pressed Talk to staff.');
  }
  const pay: Record<string, string> = { 'PAY BY TRANSFER': 'transfer', 'PAY CASH': 'cash', 'USE CREDIT': 'credit' };
  if (pay[payload]) {
    const order = get(app, "SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state='Confirmed' AND o.payment_status!='Paid' ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
    if (order) return choosePath(app, order, pay[payload]);
  }
  return null; // any other button text goes through the normal reading path
}

function confirmQuote(app: App, conv: Row): Row {
  step(app, 'C6');
  step(app, 'C7');
  const q = get(app, 'SELECT * FROM quotes WHERE conversation_id=? ORDER BY version DESC LIMIT 1', conv.id);
  if (!q || q.status !== 'open') { send(app, conv.wa_id, 'There is no open quote to confirm. Tell us how many bags you need and where to deliver.', { actor: 'AI' }); return { no_quote: true }; }
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', q.customer_code)!;
  const qz = get(app, 'SELECT * FROM zones WHERE id=?', q.zone_id);
  if (!qz?.active) { run(app, "UPDATE quotes SET status='superseded' WHERE id=?", q.id); run(app, 'UPDATE conversations SET cart=NULL WHERE id=?', conv.id); return declineZone(app, conv, qz?.name ?? 'that area', 'confirming a quote for a zone that is no longer served'); }
  const lines = P(q.lines);
  const stale = lines.some((l: any) => { const p = get(app, 'SELECT * FROM products WHERE sku=?', l.sku)!; return !p.active || !p.available || (conv.agreed_price ?? p.price) !== l.price; });
  if (stale) {
    const nq = createQuote(app, conv, cust, lines.map((l: any) => ({ sku: l.sku, quantity: l.qty })), q.zone_id, 'whatsapp');
    send(app, conv.wa_id, 'Our price list changed since your quote, so here is the updated one.', { actor: 'AI' });
    sendQuote(app, conv, nq);
    return { requoted: nq.version };
  }
  const cart = P(conv.cart);
  const order = createOrder(app, q, cust, cart?.started_at ?? q.created_at, conv, 'whatsapp');
  if (cart?.payer) changeLog(app, 'order', order.id, 'customer said someone else will pay', { expected_payer: cart.payer }, 'SYS');
  run(app, 'UPDATE conversations SET cart=NULL, agreed_price=NULL, pending=NULL, bargain_count=0, clarify_count=0 WHERE id=?', conv.id);
  return choosePath(app, order, cart?.payment_path ?? 'transfer');
}

function createOrder(app: App, q: Row, cust: Row, receivedAt: string, conv: Row | null, source: string): Row {
  step(app, 'C8');
  const day = lagosDate(app.clock.now());
  const prefix = `TP-${day.slice(2, 4)}${day.slice(5, 7)}${day.slice(8, 10)}-`;
  const n = (get(app, 'SELECT COUNT(*) c FROM orders WHERE id LIKE ?', prefix + '%')?.c ?? 0) + 1;
  const id = prefix + String(n).padStart(3, '0');
  const lines = P(q.lines);
  const bags = lines.reduce((s: number, l: any) => s + l.qty, 0);
  app.db.exec('BEGIN');
  try {
    run(app, "INSERT INTO orders(id, customer_code, zone_id, bags, total, state, received_at, created_at, quote_id, source, conversation_id) VALUES (?,?,?,?,?,'Confirmed',?,?,?,?,?)",
      id, cust.code, q.zone_id, bags, q.total, receivedAt, iso(app), q.id, source, conv?.id ?? null);
    for (const l of lines) run(app, 'INSERT INTO order_items(order_id, sku, qty, price) VALUES (?,?,?,?)', id, l.sku, l.qty, l.price);
    run(app, "UPDATE quotes SET status='confirmed' WHERE id=?", q.id);
    changeLog(app, 'order', id, 'created', { quote: q.id, version: q.version, total: q.total, received_at: receivedAt }, source === 'form' ? 'BIS' : 'SYS');
    app.db.exec('COMMIT');
  } catch (e) { app.db.exec('ROLLBACK'); throw e; }
  upsertAccounts(app, id);
  return get(app, 'SELECT * FROM orders WHERE id=?', id)!;
}

export function choosePath(app: App, order: Row, pathName: string): Row {
  step(app, 'C9');
  const was = order.payment_path;
  run(app, 'UPDATE orders SET payment_path=? WHERE id=?', pathName, order.id);
  order = get(app, 'SELECT * FROM orders WHERE id=?', order.id)!;
  if (pathName === 'cash') {
    step(app, 'C9C');
    tell(app, order, `Order ${order.id} is confirmed for ${order.bags} bags, ${naira(order.total)}, cash. It stays unpaid on our record until the cash is received.`);
    return { path: 'cash', ...openVerify(app, order, null, true) };
  }
  if (pathName === 'credit') return credit(app, order);
  if (was === 'cash') openVerify(app, order, null); // back from cash to transfer: relabel the task
  return startTransfer(app, order);
}

/** C12: Bisi's under-30-second form for calls and walk-ins. Same validation as WhatsApp orders. */
export function formOrder(app: App, f: { customer_code?: string; name?: string; phone?: string; bags: number; zone: string; path?: string; allowDuplicate?: boolean }): Row {
  step(app, 'C12');
  let cust = f.customer_code ? get(app, 'SELECT * FROM customers WHERE code=?', f.customer_code.toUpperCase()) : f.phone ? get(app, 'SELECT * FROM customers WHERE wa_id=?', f.phone) : null;
  if (!cust) {
    if (!f.name) return { error: 'Customer not found. Give a C-code, or a name for a new customer.' };
    const n = (get(app, "SELECT MAX(CAST(SUBSTR(code,2) AS INTEGER)) m FROM customers")?.m ?? 0) + 1;
    const code = 'C' + String(n).padStart(3, '0');
    run(app, 'INSERT INTO customers(code, name, wa_id, zone_id, provisional, created_at) VALUES (?,?,?,?,1,?)', code, f.name, f.phone ?? null, f.zone, iso(app));
    cust = get(app, 'SELECT * FROM customers WHERE code=?', code)!;
  }
  step(app, 'C3');
  const p = get(app, "SELECT * FROM products WHERE sku='SACHET'")!;
  const zone = get(app, 'SELECT * FROM zones WHERE id=? OR LOWER(name)=LOWER(?)', f.zone, f.zone);
  const big = get(app, 'SELECT MAX(capacity_bags) c FROM trucks')?.c;
  const bad = !Number.isInteger(f.bags) || f.bags <= 0 ? 'Bags must be a whole number above 0.' : big != null && f.bags > big ? `${f.bags} bags is more than one truck carries (${big}). Split it into separate orders.` : !p.active || !p.available ? 'Sachet bags are not available.' : !zone?.active ? 'That zone is not served.' : '';
  if (bad || !zone) { step(app, 'C3N'); return { error: bad }; }
  step(app, 'C3D');
  const since = new Date(app.clock.now().getTime() - 30 * 60000).toISOString();
  const dup = get(app, "SELECT id FROM orders WHERE customer_code=? AND bags=? AND received_at>=? AND state!='Cancelled'", cust.code, f.bags, since);
  if (dup && !f.allowDuplicate) return { error: `Possible duplicate of ${dup.id} (same bags within 30 minutes). Tick "not a duplicate" to go ahead.`, duplicate: dup.id };
  const q = createQuote(app, null, cust, [{ sku: 'SACHET', quantity: f.bags }], zone.id, 'form');
  step(app, 'C5'); step(app, 'C6'); step(app, 'C7');
  const order = createOrder(app, q, cust, iso(app), null, 'form');
  const r = choosePath(app, order, f.path ?? 'transfer');
  return { ...r, order: order.id, total: order.total, quote: quoteText(app, q) };
}

function cancel(app: App, conv: Row, out: AiOutput): Row {
  step(app, 'C10');
  const order = get(app, "SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state='Confirmed' ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
  if (!order) { run(app, 'UPDATE conversations SET pending=NULL, cart=NULL WHERE id=?', conv.id); send(app, conv.wa_id, 'You have no open order to cancel. Any quote you had is now closed.', { actor: 'AI' }); run(app, "UPDATE quotes SET status='superseded' WHERE conversation_id=? AND status='open'", conv.id); return { nothing_to_cancel: true }; }
  const loading = get(app, "SELECT 1 FROM manifest_lines ml JOIN manifests m ON m.id=ml.manifest_id AND m.version=ml.version WHERE ml.order_id=? AND m.state IN ('locked','complete')", order.id)
    ?? get(app, "SELECT 1 FROM batch_lines l JOIN dispatch_batches b ON b.id=l.batch_id WHERE l.order_id=? AND l.status IN ('listed','released') AND b.date=?", order.id, lagosDate(app.clock.now()));
  if (loading) return handoff(app, conv, 'cancel_after_loading_list', `Wants to cancel ${order.id}, which is already on today's dispatch list or a locked truck.`, { order: order.id, cancel_reason: out.cancel_reason });
  if (!out.cancel_reason) {
    step(app, 'B7R');
    run(app, "UPDATE conversations SET pending='cancel_reason' WHERE id=?", conv.id);
    send(app, conv.wa_id, `We can cancel order ${order.id}. Please tell us why you are cancelling.`, { actor: 'AI' });
    return { asked_reason: true };
  }
  step(app, 'C11');
  run(app, "UPDATE orders SET state='Cancelled', cancel_reason=? WHERE id=?", out.cancel_reason, order.id);
  run(app, "UPDATE staff_tickets SET state='closed', closed_at=?, answer='order cancelled' WHERE order_id=? AND state IN ('open','queued')", iso(app), order.id);
  run(app, 'UPDATE conversations SET pending=NULL WHERE id=?', conv.id);
  changeLog(app, 'order', order.id, 'cancelled', { reason: out.cancel_reason }, 'SYS');
  const paid = get(app, 'SELECT COALESCE(SUM(amount),0) s FROM payments WHERE order_id=?', order.id)!.s;
  if (paid > 0) run(app, "INSERT INTO credit_notes(order_id, kind, value, reason, at) VALUES (?, 'refund', ?, ?, ?)", order.id, paid, 'order cancelled after payment', iso(app));
  upsertAccounts(app, order.id);
  send(app, conv.wa_id, `Order ${order.id} is cancelled.` + (paid > 0 ? ` Your payment of ${naira(paid)} goes to accounts for a refund review.` : ''), { actor: 'AI' });
  return { cancelled: order.id };
}

// ------------------------------------------------------------------ H: handoff and staff router
const custLabel = (app: App, conv: Row) => { const c = conv.customer_code ? get(app, 'SELECT * FROM customers WHERE code=?', conv.customer_code) : null; return c ? `${c.name} (${c.code})` : conv.wa_id; };

export function handoff(app: App, conv: Row, reason: string, message: string, extra: Row = {}): Row {
  step(app, 'H1');
  conv = get(app, 'SELECT * FROM conversations WHERE id=?', conv.id)!;
  const transcript = all(app, 'SELECT text, transcript FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 6', conv.id).reverse().map(m => m.transcript ?? m.text);
  const order = get(app, "SELECT o.id, o.payment_status, o.total FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state NOT IN ('Cancelled','Delivered') ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
  const suggested: Record<string, string> = {
    uncertain: 'Please tell us the number of bags and the delivery area.', possible_duplicate: 'We already have this order from you today. Is this a second order?',
    model_error: 'Sorry for the wait. How many bags do you need, and where?', complaint: 'We are sorry about this. Please tell us what happened and we will put it right.',
  };
  const context = { reason, message, transcript, cart: P(conv.cart), payment_state: order ?? null, suggested_reply: suggested[reason] ?? 'Thank you for your message. I am looking into this now.', ...extra };
  const key = `handoff:${conv.id}:${reason}:${conv.handoff_epoch}`;
  const t = createTicket(app, { type: 'handoff', reason, conversation_id: conv.id, order_id: order?.id ?? null, role: 'BIS', context, key });
  step(app, 'H2');
  run(app, "UPDATE conversations SET handoff_state='paused' WHERE id=?", conv.id);
  step(app, 'H3');
  send(app, conv.wa_id, 'Thank you. Bisi from our sales desk will reply shortly.' + (staffed(app.clock.now()) ? '' : ' Our staff are in from 7am to 6pm, Monday to Saturday.'), { actor: 'AI', key: `holding:${conv.id}:${conv.handoff_epoch}` });
  if (t.isNew) { step(app, 'H4'); deliverTicket(app, t.row, true); }
  return { ticket: t.row.id, reason };
}

export function createTicket(app: App, t: { type: string; reason: string; conversation_id?: number | null; order_id?: string | null; role: string; context: any; key: string }): { row: Row; isNew: boolean } {
  const ex = get(app, 'SELECT * FROM staff_tickets WHERE idem_key=?', t.key);
  if (ex) return { row: ex, isNew: false };
  const r = run(app, 'INSERT INTO staff_tickets(type, reason, conversation_id, order_id, assignee_role, context, idem_key, created_at) VALUES (?,?,?,?,?,?,?,?)',
    t.type, t.reason, t.conversation_id ?? null, t.order_id ?? null, t.role, J(t.context), t.key, iso(app));
  return { row: get(app, 'SELECT * FROM staff_tickets WHERE id=?', Number(r.lastInsertRowid))!, isNew: true };
}

export function ticketText(app: App, t: Row): string {
  const c = P(t.context) ?? {};
  const conv = t.conversation_id ? get(app, 'SELECT * FROM conversations WHERE id=?', t.conversation_id) : null;
  const who = conv ? custLabel(app, conv) : c.customer ?? '';
  if (t.type === 'handoff') return [`#${t.id} HANDOFF (${t.reason}) ${who}`, ...(c.transcript ?? []).map((x: string) => '  “' + x + '”'),
    c.cart ? 'Cart: ' + J(c.cart.items) : '', c.payment_state ? `Order ${c.payment_state.id}: ${c.payment_state.payment_status}` : '', c.existing_order ? `Existing order: ${c.existing_order}` : '',
    c.offered_price != null ? `Offer: ${naira(c.offered_price)}` : '', `Suggested: ${c.suggested_reply}`, `Reply: #${t.id} REPLY your wording. Then HANDBACK, or #${t.id} OWNER for an exception.`].filter(Boolean).join('\n');
  if (t.type === 'verify' && c.cash && !c.claim) return [`#${t.id} CASH ORDER ${t.order_id} ${c.customer}`, `Due: ${naira(c.balance)}. It stays Unpaid until the cash is in.`, `When you have the cash, reply: #${t.id} VERIFY ₦${c.balance.toLocaleString()} CASH PAYER ${String(c.customer).replace(/ \(C\d+\)$/, '')}`].join('\n');
  if (t.type === 'verify') return [`#${t.id} VERIFY PAYMENT ${t.order_id} ${who || c.customer}`, `Balance due: ${naira(c.balance)}`, c.claim ? `Customer says: payer ${c.claim.payer ?? '?'}, ref ${c.claim.ref ?? '?'}, amount ${c.claim.amount != null ? naira(c.claim.amount) : '?'}${c.claim.screenshot ? ' (screenshot only)' : ''}` : 'No claim from the customer yet.',
    `Check the actual bank or cash record, then reply: #${t.id} VERIFY ₦amount REF reference PAYER name  (or CASH in place of REF reference)`].join('\n');
  if (t.type === 'date') return [`#${t.id} PROMISE DATE ${t.order_id} ${c.customer}`, `${c.bags} bags to ${c.zone}` + (c.requested_date ? `, asked for ${c.requested_date}` : ''), `Reply: #${t.id} DATE YYYY-MM-DD`].join('\n');
  return [`#${t.id} OWNER DECISION (${t.reason})`, ...Object.entries(c.facts ?? {}).map(([k, v]) => `  ${k}: ${typeof v === 'object' ? J(v) : v}`), `Reply: #${t.id} APPROVE or #${t.id} REJECT`].join('\n');
}

/** H4 / H4Q / H5: send now inside staffed hours, otherwise show as queued until 7am. Owner tasks go at once. */
export function deliverTicket(app: App, t: Row, traceH = false): void {
  if (t.assignee_role !== 'OWN' && !staffed(app.clock.now())) {
    if (traceH) step(app, 'H4Q');
    run(app, "UPDATE staff_tickets SET state='queued' WHERE id=?", t.id);
    return;
  }
  if (traceH) step(app, 'H5');
  run(app, "UPDATE staff_tickets SET state='open', sent_at=?, remind_from=CASE WHEN type='verify' THEN remind_from ELSE ? END WHERE id=?", iso(app), iso(app), t.id);
  if (t.type === 'verify' && P(t.context)?.claim) run(app, 'UPDATE staff_tickets SET remind_from=? WHERE id=?', iso(app), t.id);
  send(app, staffWa(app, t.assignee_role), ticketText(app, t), { key: `ticket:${t.id}`, kind: 'ticket', critical: true });
}

const OUT_OF_SCOPE = /\b(campaign|promo|promotion|re-?engage|debt reminder|price announcement|gps|route optimi[sz]|payroll|film reorder|social (media )?auto)/i;

async function staffRouter(app: App, staff: Row, text: string): Promise<Row> {
  const me = staff.wa_id;
  const refuse = (why: string) => { step(app, 'H7N'); send(app, me, why, { kind: 'system' }); return { refused: why }; };
  if (OUT_OF_SCOPE.test(text)) {
    step(app, 'O6');
    send(app, me, 'That is not automated in this system (Brief §14). Promotions and price announcements need Mr Bolaji\'s approval; staff cuts, payroll, film reorder alerts, social auto-replies, re-engagement or debt campaigns, GPS and route optimisation are not built.', { kind: 'system' });
    return { out_of_scope: true };
  }
  const m = text.match(/^#(\d+)\s+(\w+)\s*([\s\S]*)$/);
  const id = m ? Number(m[1]) : null, verb = m ? m[2].toUpperCase() : '', rest = m ? m[3].trim() : '';
  if (staff.role === 'BIS') {
    if (/^(#\d+\s+)?HANDBACK\b/i.test(text)) return handback(app, staff, text.startsWith('#') ? Number(text.match(/^#(\d+)/)![1]) : null);
    if (id && verb === 'REPLY') return staffReply(app, staff, id, rest);
    if (id && verb === 'VERIFY') return verifyPayment(app, staff, id, rest);
    if (id && verb === 'OWNER') return needsOwner(app, staff, id, rest);
    const rs = text.match(/^RESEND\s+(R-\d+)$/i);
    if (rs) return resendReceipt(app, staff, rs[1].toUpperCase());
    if (!m && text) {
      const openT = all(app, "SELECT id FROM staff_tickets WHERE type='handoff' AND assignee_role='BIS' AND state='open'");
      if (openT.length === 1) return staffReply(app, staff, openT[0].id, text);
    }
    return refuse('Please quote the ticket, for example: #104 REPLY your wording, #105 VERIFY ₦24,000 REF TP2391 PAYER Chika Stores, or HANDBACK.');
  }
  if (staff.role === 'OWN') {
    if (id && (verb === 'APPROVE' || verb === 'REJECT')) return ownerDecide(app, staff, id, verb === 'APPROVE', rest);
    return refuse('Please reply with the request number, for example: #107 APPROVE or #107 REJECT.');
  }
  if (staff.role === 'TUN' && id && verb === 'DATE') return setDate(app, staff, id, rest);
  const r = staffOps(app, staff, text);
  return r ?? refuse('I could not match that to an open ticket, batch or manifest. Please include the reference.');
}

function staffReply(app: App, staff: Row, id: number, wording: string): Row {
  step(app, 'H6');
  step(app, 'H7');
  const t = get(app, 'SELECT * FROM staff_tickets WHERE id=?', id);
  const refuse = (why: string) => { step(app, 'H7N'); send(app, staff.wa_id, why, { kind: 'system' }); return { refused: why }; };
  if (!t || t.type !== 'handoff') return refuse(`#${id} is not a handoff ticket.`);
  if (t.assignee_role !== staff.role) return refuse(`#${id} is not assigned to you.`);
  if (!wording) return refuse('Add your wording after REPLY.');
  // Atomic open → answered, so a retry or a second sender can never send a second answer.
  const done = run(app, "UPDATE staff_tickets SET state='answered', answered_at=?, answered_by=?, answer=? WHERE id=? AND state='open'", iso(app), staff.name, wording, id);
  if (Number(done.changes) !== 1) return refuse(`#${id} is already ${t.state}${t.answer ? ': "' + t.answer + '"' : ''}. No second answer was sent.`);
  step(app, 'H8');
  const conv = get(app, 'SELECT * FROM conversations WHERE id=?', t.conversation_id)!;
  send(app, conv.wa_id, wording, { actor: 'BIS', key: `answer:${id}:${iso(app)}` });
  send(app, staff.wa_id, `Sent to ${custLabel(app, conv)}. The chat stays with you until you reply HANDBACK.`, { kind: 'system' });
  return { answered: id };
}

function findHandoff(app: App, id: number | null): Row | undefined {
  if (id) return get(app, "SELECT * FROM staff_tickets WHERE id=? AND type='handoff'", id);
  const paused = all(app, "SELECT t.* FROM staff_tickets t JOIN conversations c ON c.id=t.conversation_id WHERE t.type='handoff' AND t.state IN ('open','answered','queued') AND c.handoff_state='paused' ORDER BY t.id");
  const convs = new Set(paused.map(p => p.conversation_id));
  return convs.size === 1 ? paused[paused.length - 1] : undefined;
}

function handback(app: App, staff: Row, id: number | null): Row {
  step(app, 'H9');
  const t = findHandoff(app, id);
  if (!t) { step(app, 'H7N'); send(app, staff.wa_id, 'More than one chat is with you (or none). Please say which: #104 HANDBACK.', { kind: 'system' }); return { refused: true }; }
  step(app, 'H9Y');
  run(app, "UPDATE staff_tickets SET state='closed', closed_at=? WHERE conversation_id=? AND type='handoff' AND state!='closed'", iso(app), t.conversation_id);
  run(app, "UPDATE conversations SET handoff_state='active', handoff_epoch=handoff_epoch+1, clarify_count=0, bargain_count=0, voice_fail_count=0 WHERE id=?", t.conversation_id);
  send(app, staff.wa_id, `#${t.id} handed back. Automation has resumed on that chat.`, { kind: 'system' });
  return { resumed: t.conversation_id };
}

function needsOwner(app: App, staff: Row, id: number, note: string): Row {
  step(app, 'H9');
  const t = get(app, "SELECT * FROM staff_tickets WHERE id=? AND type='handoff'", id);
  if (!t) { step(app, 'H7N'); send(app, staff.wa_id, `#${id} is not a handoff ticket.`, { kind: 'system' }); return { refused: true }; }
  const c = P(t.context) ?? {};
  const conv = get(app, 'SELECT * FROM conversations WHERE id=?', t.conversation_id)!;
  const price = c.offered_price != null;
  const prod = get(app, "SELECT price FROM products WHERE sku='SACHET'")!;
  const r = ownerRequest(app, price ? 'price' : 'exception', { customer: custLabel(app, conv), request: note || c.message, ...(price ? { offer: naira(c.offered_price), list_price: naira(prod.price), floor: c.floor != null ? naira(c.floor) : 'none approved' } : {}), raised_by: staff.name },
    { conversation_id: conv.id, offered_price: c.offered_price ?? null, ticket_id: id }, `handoff:${id}`);
  send(app, staff.wa_id, `Sent to Mr Bolaji as #${r.ticket}. Nothing changes until he decides.`, { kind: 'system' });
  return r;
}

// ------------------------------------------------------------------ O: owner approvals
export function ownerRequest(app: App, kind: string, facts: Row, links: Row, ref: string): Row {
  step(app, 'O1');
  const t = createTicket(app, { type: 'owner', reason: kind, conversation_id: links.conversation_id ?? null, order_id: links.order_id ?? null, role: 'OWN', context: { facts, links }, key: `owner:${kind}:${ref}` });
  if (t.isNew) deliverTicket(app, t.row);
  return { ticket: t.row.id, kind };
}

function ownerDecide(app: App, staff: Row, id: number, approve: boolean, note: string): Row {
  step(app, 'O2');
  const t = get(app, "SELECT * FROM staff_tickets WHERE id=? AND type='owner'", id);
  if (!t) { step(app, 'H7N'); send(app, staff.wa_id, `#${id} is not an open decision.`, { kind: 'system' }); return { refused: true }; }
  const done = run(app, "UPDATE staff_tickets SET state='closed', answered_at=?, closed_at=?, answered_by=?, answer=? WHERE id=? AND state IN ('open','pending')", iso(app), iso(app), staff.name, (approve ? 'APPROVE ' : 'REJECT ') + note, id);
  if (Number(done.changes) !== 1) { step(app, 'H7N'); send(app, staff.wa_id, `#${id} was already decided: ${t.answer}.`, { kind: 'system' }); return { refused: true }; }
  const { facts, links } = P(t.context);
  step(app, approve ? 'O3' : 'O4');
  run(app, 'INSERT INTO decision_log(ticket_id, kind, subject, decision, by, at) VALUES (?,?,?,?,?,?)', id, t.reason, J({ facts, links }), (approve ? 'approved' : 'rejected') + (note ? ': ' + note : ''), staff.name, iso(app));
  const bisi = staffWa(app, 'BIS');
  let applied = 'recorded';
  if (t.reason === 'credit') {
    const order = get(app, 'SELECT * FROM orders WHERE id=?', links.order_id)!;
    if (approve) { run(app, "UPDATE orders SET credit_ok=1, credit_state='approved', payment_path='credit', hold_reason=NULL WHERE id=?", order.id); tell(app, order, `Your credit request for order ${order.id} is approved.`); applied = 'credit approved for this order'; upsertAccounts(app, order.id); if (!order.promised_date) requestDate(app, order); }
    else { run(app, "UPDATE orders SET credit_state='rejected', payment_path='transfer' WHERE id=?", order.id); applied = 'credit refused'; }
  } else if (t.reason === 'price' && approve && links.conversation_id && links.offered_price != null) {
    run(app, 'UPDATE conversations SET agreed_price=? WHERE id=?', links.offered_price, links.conversation_id);
    run(app, 'INSERT INTO offers(conversation_id, sku, offered_price, reply, accepted, at) VALUES (?,?,?,?,1,?)', links.conversation_id, 'SACHET', links.offered_price, `owner approved (#${id})`, iso(app));
    applied = `one-off price ${naira(links.offered_price)} for this customer's next quote`;
  } else if (t.reason === 'zone' && approve) {
    run(app, `INSERT INTO zones(id, name, active, cutoff, aliases) VALUES (?,?,1,?,'[]') ON CONFLICT(id) DO UPDATE SET active=1`, links.zone_id, links.name, links.cutoff ?? '06:30');
    run(app, "UPDATE zone_proposals SET state='approved' WHERE id=?", links.proposal_id);
    changeLog(app, 'zone', links.zone_id, 'activated by owner decision', { ticket: id }, staff.name); applied = `zone ${links.name} is now live`;
  } else if (t.reason === 'zone' && !approve) { run(app, "UPDATE zone_proposals SET state='rejected' WHERE id=?", links.proposal_id); }
  else if (t.reason === 'credit_note' || t.reason === 'refund') {
    run(app, 'UPDATE credit_notes SET state=? WHERE id=?', approve ? 'approved' : 'rejected', links.credit_note_id);
    if (links.order_id) upsertAccounts(app, links.order_id); applied = approve ? 'credit note approved and deducted once' : 'credit note refused';
  } else if (t.reason === 'sensitive' && approve) {
    if (links.action === 'reopen_month') { run(app, "UPDATE month_closes SET state='reopened' WHERE month=?", links.month); applied = `month ${links.month} reopened`; }
    else if (links.action === 'bank_change') { setSetting(app, 'bank_details', links.value, staff.name); applied = 'bank details changed'; }
    else if (links.action === 'removal') { changeLog(app, links.entity, links.entity_id, 'marked removed (kept in the record)', { ticket: id }, staff.name); if (links.entity === 'customer') run(app, "UPDATE customers SET name=name||' (removed)' WHERE code=? AND name NOT LIKE '%(removed)'", links.entity_id); applied = 'marked removed; audit trail kept'; }
  }
  changeLog(app, 'decision', String(id), approve ? 'approved' : 'rejected', { kind: t.reason, applied }, staff.name);
  send(app, staff.wa_id, `#${id} ${approve ? 'approved' : 'rejected'}: ${applied}.`, { kind: 'system' });
  if (t.reason !== 'zone_options') send(app, bisi, `Mr Bolaji ${approve ? 'approved' : 'rejected'} #${id} (${t.reason}): ${applied}.` + (approve ? '' : ' Please inform the customer.'), { kind: 'system', key: `decision:${id}` });
  return { decided: id, approve, applied };
}

// ------------------------------------------------------------------ P: payment and receipt
function tell(app: App, order: Row, body: string, o: Row = {}): void {
  const c = get(app, 'SELECT wa_id FROM customers WHERE code=?', order.customer_code);
  if (c?.wa_id) send(app, c.wa_id, body, { actor: 'AI', ...o });
}
const paidSoFar = (app: App, orderId: string): number => get(app, 'SELECT COALESCE(SUM(amount),0) s FROM payments WHERE order_id=?', orderId)!.s;

function startTransfer(app: App, order: Row): Row {
  step(app, 'P1');
  const bank = setting(app, 'bank_details');
  if (bank.status !== 'set') {
    // No owner-approved account details: stop and tell Bisi. Nothing is invented.
    tell(app, order, `Order ${order.id} is confirmed: ${order.bags} bags, ${naira(order.total)}. Our sales desk will send you the payment details.`);
    send(app, staffWa(app, 'BIS'), `Order ${order.id}: no owner-approved account details are saved, so none were sent. Please give the customer the payment details yourself.`, { key: `nobank:${order.id}`, kind: 'ticket', critical: true });
    return { order: order.id, path: 'transfer', stopped: 'no approved account details' };
  }
  tell(app, order, `Order ${order.id} is confirmed: ${order.bags} bags, ${naira(order.total)}.\nPlease pay by transfer to ${bank.value.bank}, ${bank.value.account_number}, ${bank.value.account_name}.\nUse ${order.id} as the reference, then send us the name on the payment. Reply "cash" if you prefer to pay cash.`,
    { kind: 'payment_details', buttons: ['Pay cash', 'Use credit'], key: `p1:${order.id}` });
  step(app, 'P2');
  if (app.flags.paymentFeed) return { order: order.id, path: 'transfer', waiting: 'verified payment feed' };
  return openVerify(app, order, null);
}

function openVerify(app: App, order: Row, claim: Row | null, cash = false): Row {
  if (!cash) step(app, 'P4');
  const closed = get(app, "SELECT COUNT(*) c FROM staff_tickets WHERE type='verify' AND order_id=? AND state='closed'", order.id)!.c;
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', order.customer_code)!;
  const ctx = { customer: `${cust.name} (${cust.code})`, balance: order.total - paidSoFar(app, order.id), claim, cash: cash || order.payment_path === 'cash' };
  const t = createTicket(app, { type: 'verify', reason: 'payment', conversation_id: order.conversation_id, order_id: order.id, role: 'BIS', context: ctx, key: `verify:${order.id}:${closed}` });
  if (t.isNew) deliverTicket(app, t.row);
  if (claim) run(app, "UPDATE staff_tickets SET remind_from=?, reminders='[]' WHERE id=? AND state IN ('open','queued')", iso(app), t.row.id);
  if (!t.isNew && !claim && ctx.cash !== !!P(t.row.context)?.cash) {
    run(app, 'UPDATE staff_tickets SET context=? WHERE id=?', J({ ...P(t.row.context), ...ctx, claim: P(t.row.context)?.claim ?? null }), t.row.id);
    if (t.row.state === 'open') send(app, staffWa(app, 'BIS'), ticketText(app, get(app, 'SELECT * FROM staff_tickets WHERE id=?', t.row.id)!), { key: `ticket:${t.row.id}:path:${iso(app)}`, kind: 'ticket' });
  }
  if (!t.isNew && claim) {
    run(app, 'UPDATE staff_tickets SET context=? WHERE id=?', J(ctx), t.row.id);
    if (t.row.state === 'open') send(app, staffWa(app, 'BIS'), ticketText(app, get(app, 'SELECT * FROM staff_tickets WHERE id=?', t.row.id)!), { key: `claim:${claim.id}`, kind: 'ticket' });
  }
  return { order: order.id, verify_ticket: t.row.id };
}

function paymentClaim(app: App, conv: Row, out: AiOutput): Row {
  step(app, 'P3');
  const order = get(app, "SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state='Confirmed' AND o.payment_status!='Paid' ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
  if (!order) {
    const done = get(app, "SELECT o.id, (SELECT number FROM receipts r WHERE r.order_id=o.id ORDER BY r.at DESC, r.number DESC LIMIT 1) receipt FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.payment_status='Paid' AND o.state!='Cancelled' ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
    if (done) { send(app, conv.wa_id, `Order ${done.id} is already fully paid on our record${done.receipt ? ' (receipt ' + done.receipt + ')' : ''}. Thank you.`, { actor: 'AI' }); return { already_paid: done.id }; }
    return handoff(app, conv, 'uncertain', 'Customer says they paid, but there is no unpaid order on record.');
  }
  const r = run(app, 'INSERT INTO payment_claims(order_id, conversation_id, payer, ref, amount, screenshot, at) VALUES (?,?,?,?,?,?,?)', order.id, conv.id, out.payer, out.payment_ref, out.amount, out.screenshot ? 1 : 0, iso(app));
  // A claim or a screenshot never marks an order Paid. Bisi checks the actual record.
  send(app, conv.wa_id, `Thank you. We are checking this against our bank record for order ${order.id} and will send your receipt once it is confirmed.`, { actor: 'AI' });
  return openVerify(app, order, { id: Number(r.lastInsertRowid), payer: out.payer, ref: out.payment_ref, amount: out.amount, screenshot: out.screenshot });
}

function verifyPayment(app: App, staff: Row, id: number, rest: string): Row {
  step(app, 'P5');
  const refuse = (why: string) => { step(app, 'H7N'); send(app, staff.wa_id, why, { kind: 'system' }); return { refused: why }; };
  const t = get(app, "SELECT * FROM staff_tickets WHERE id=? AND type='verify'", id);
  if (!t) return refuse(`#${id} is not a payment check.`);
  const am = rest.match(/(?:₦|NGN|N)?\s*([\d,]+(?:\.\d+)?)/i);
  const cash = /\bCASH\b/i.test(rest);
  const rm = rest.match(/\bREF\s+(\S+)/i);
  const pm = rest.match(/\bPAYER\s+(.+)$/i);
  if (!am || (!rm && !cash) || !pm) return refuse(`Format: #${id} VERIFY ₦24,000 REF TP2391 PAYER Chika Stores (or CASH in place of REF …).`);
  const done = run(app, "UPDATE staff_tickets SET state='closed', answered_at=?, closed_at=?, answered_by=?, answer=? WHERE id=? AND state='open'", iso(app), iso(app), staff.name, rest, id);
  if (Number(done.changes) !== 1) return refuse(`#${id} is already ${t.state}. Nothing was recorded twice.`);
  const order = get(app, 'SELECT * FROM orders WHERE id=?', t.order_id)!;
  const n = get(app, 'SELECT COUNT(*) c FROM payments WHERE order_id=?', order.id)!.c;
  return matchPayment(app, order, { amount: Math.round(parseFloat(am[1].replace(/,/g, ''))), reference: cash ? `CASH-${order.id}-${n + 1}` : rm![1].toUpperCase(), payer: pm[1].trim(), method: cash ? 'cash' : 'transfer', confirmer: staff.name });
}

/** P2F: optional verified provider feed. Signed, settled, in naira, and tied to an order reference. */
export function providerPayment(app: App, e: { signature: string; status: string; currency: string; amount: number; reference: string; order_ref: string; sender: string }): Row {
  step(app, 'P2F');
  if (!app.flags.paymentFeed) return { error: 'no payment feed is connected' };
  if (e.signature !== (setting(app, 'provider_secret').value ?? 'sim-secret')) return { error: 'bad signature' };
  if (e.currency !== 'NGN' || e.status !== 'settled') return { error: 'not a settled naira credit' };
  const order = get(app, "SELECT * FROM orders WHERE id=? AND state='Confirmed'", e.order_ref);
  const same = get(app, 'SELECT id FROM payments WHERE reference=? AND order_id=? AND amount=?', e.reference.toUpperCase(), e.order_ref, e.amount);
  if (same) return { duplicate: true, payment: same.id };
  if (!order) return { error: 'no such open order' };
  return matchPayment(app, order, { amount: e.amount, reference: e.reference.toUpperCase(), payer: e.sender, method: 'feed', confirmer: 'verified provider feed' });
}

function matchPayment(app: App, order: Row, p: { amount: number; reference: string; payer: string; method: string; confirmer: string }): Row {
  step(app, 'P6');
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', order.customer_code)!;
  const balance = order.total - paidSoFar(app, order.id);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const alias = get(app, "SELECT 1 FROM payer_aliases WHERE customer_code=? AND state='approved' AND LOWER(alias)=LOWER(?)", cust.code, p.payer);
  const reasons: string[] = [];
  if (!(p.amount > 0)) reasons.push('no amount');
  else if (p.amount > balance) reasons.push(`amount ${naira(p.amount)} is more than the balance ${naira(balance)}`);
  if (get(app, 'SELECT 1 FROM payments WHERE reference=?', p.reference)) reasons.push(`reference ${p.reference} was already used`);
  if (norm(p.payer) !== norm(cust.name) && !alias) reasons.push(`payer "${p.payer}" is not ${cust.name} or an approved alias`);
  if (reasons.length) {
    step(app, 'P6X');
    run(app, 'INSERT INTO reconciliation(order_id, reason, amount, reference, payer, verified_by, at) VALUES (?,?,?,?,?,?,?)', order.id, reasons.join('; '), p.amount, p.reference, p.payer, p.confirmer, iso(app));
    if (norm(p.payer) !== norm(cust.name) && !alias) run(app, "INSERT OR IGNORE INTO payer_aliases(customer_code, alias, at) VALUES (?,?,?)", cust.code, p.payer, iso(app));
    send(app, staffWa(app, 'BIS'), `${order.id} stays Unpaid: ${reasons.join('; ')}. It is in Adaeze's reconciliation queue. Please follow up with the customer.`, { kind: 'system' });
    upsertAccounts(app, order.id);
    return { order: order.id, payment_status: order.payment_status, mismatch: reasons };
  }
  return recordPayment(app, order, p, balance);
}

export function recordPayment(app: App, order: Row, p: { amount: number; reference: string; payer: string; method: string; confirmer: string }, balance: number): Row {
  step(app, 'P7');
  const status = p.amount === balance ? 'Paid' : 'Part-paid';
  app.db.exec('BEGIN');
  let payId: number;
  try {
    payId = Number(run(app, 'INSERT INTO payments(order_id, amount, reference, payer, method, confirmer, at) VALUES (?,?,?,?,?,?,?)', order.id, p.amount, p.reference, p.payer, p.method, p.confirmer, iso(app)).lastInsertRowid);
    run(app, 'UPDATE orders SET payment_status=?, hold_reason=NULL WHERE id=?', status, order.id);
    changeLog(app, 'order', order.id, 'payment recorded', { amount: p.amount, reference: p.reference, confirmer: p.confirmer, status }, p.confirmer);
    app.db.exec('COMMIT');
  } catch (e) { app.db.exec('ROLLBACK'); throw e; }
  // Bisi handles the immediate confirmation; the numbered receipt follows.
  tell(app, order, `Payment of ${naira(p.amount)} for order ${order.id} is confirmed. Your receipt follows.`, { actor: p.method === 'feed' ? 'SYS' : 'BIS' });
  order = get(app, 'SELECT * FROM orders WHERE id=?', order.id)!;
  const receipt = issueReceipt(app, order, payId, balance - p.amount);
  step(app, 'P10');
  upsertAccounts(app, order.id);
  step(app, 'P11');
  if (order.promised_date) { step(app, 'P11E'); return { order: order.id, payment_status: status, receipt }; }
  const d = requestDate(app, order);
  return { order: order.id, payment_status: status, receipt, ...d };
}

function issueReceipt(app: App, order: Row, paymentId: number, balance: number): string {
  step(app, 'P8');
  const pay = get(app, 'SELECT * FROM payments WHERE id=?', paymentId)!;
  const number = 'R-' + String((get(app, 'SELECT COUNT(*) c FROM receipts')!.c) + 1).padStart(6, '0');
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', order.customer_code)!;
  const items = all(app, 'SELECT i.*, p.name FROM order_items i JOIN products p ON p.sku=i.sku WHERE order_id=?', order.id);
  const charges = P(get(app, 'SELECT charges FROM quotes WHERE id=?', order.quote_id)?.charges) ?? [];
  const kind = balance > 0 ? 'partial' : 'full';
  const lines = [
    `TRUST PURE SACHET WATER LTD, Epe, Lagos`, `${kind === 'partial' ? 'PART-PAYMENT RECEIPT' : 'RECEIPT'} ${number}`, `Date: ${lagosDate(app.clock.now())} ${lagosHM(app.clock.now())}`,
    `Customer: ${cust.name} (${cust.code})`, `Order: ${order.id}`,
    ...items.map(i => `${i.qty} x ${i.name} at NGN ${i.price.toLocaleString()} = NGN ${(i.qty * i.price).toLocaleString()}`),
    ...charges.map((c: any) => `${c.name}: NGN ${c.amount.toLocaleString()}`),
    `Order total: NGN ${order.total.toLocaleString()}`, `Amount paid: NGN ${pay.amount.toLocaleString()}`, `Balance: NGN ${balance.toLocaleString()}`, `Payment reference: ${pay.reference}`, `Confirmed by: ${pay.confirmer}`,
  ];
  run(app, 'INSERT INTO receipts(number, payment_id, order_id, kind, body, at) VALUES (?,?,?,?,?,?)', number, paymentId, order.id, kind, lines.join('\n'), iso(app));
  let file: string | null = null;
  if (app.dataDir) { const dir = path.join(app.dataDir, 'receipts'); fs.mkdirSync(dir, { recursive: true }); file = path.join(dir, number + '.pdf'); fs.writeFileSync(file, simplePdf(lines)); }
  step(app, 'P9');
  const pdfDown = app.flags.pdfFail || !!get(app, "SELECT 1 FROM integrations WHERE name='pdf' AND state='down'");
  if (pdfDown) {
    step(app, 'P9T');
    run(app, "UPDATE receipts SET pdf_status='failed', text_sent=1 WHERE number=?", number);
    tell(app, order, lines.join('\n'), { kind: 'receipt_text', key: `receipt:${number}`, actor: 'SYS' });
  } else {
    run(app, "UPDATE receipts SET pdf_status='delivered' WHERE number=?", number);
    tell(app, order, `Receipt ${number} for order ${order.id} (PDF attached).`, { kind: 'receipt_pdf', key: `receipt:${number}`, doc: `/receipts/${number}.pdf`, actor: 'SYS' });
  }
  return number;
}

/** F6 for receipts: checked against the provider status first, then sent again as text under the same number. */
function resendReceipt(app: App, staff: Row, number: string): Row {
  const r = get(app, 'SELECT * FROM receipts WHERE number=?', number);
  const say = (b: string) => { send(app, staff.wa_id, b, { kind: 'system' }); return { reply: b }; };
  if (!r) return say(`There is no receipt ${number}.`);
  const lastSend = get(app, "SELECT status FROM outbox WHERE idem_key LIKE ? ORDER BY id DESC LIMIT 1", `receipt:${number}%`);
  if (lastSend && lastSend.status !== 'failed') return say(`${number} was already ${lastSend.status}. It was not sent again.`);
  const tries = get(app, 'SELECT COUNT(*) n FROM outbox WHERE idem_key LIKE ?', `receipt:${number}%`)!.n;
  tell(app, get(app, 'SELECT * FROM orders WHERE id=?', r.order_id)!, r.body, { kind: 'receipt_text', key: `receipt:${number}:resend${tries}`, actor: 'SYS' });
  run(app, 'UPDATE receipts SET text_sent=1 WHERE number=?', number);
  return say(`${number} sent again as text. No new receipt number was used.`);
}

/** The customer asks how to pay. Only owner-approved details are ever sent. */
function paymentDetails(app: App, conv: Row): Row {
  const order = get(app, "SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state='Confirmed' AND o.payment_status!='Paid' ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
  if (!order) { send(app, conv.wa_id, 'We send our payment details with your order. How many bags would you like, and where should we deliver?', { actor: 'AI' }); return { account_details: true }; }
  step(app, 'P1');
  const bank = setting(app, 'bank_details');
  if (bank.status !== 'set') {
    send(app, conv.wa_id, `Our sales desk will send you the payment details for order ${order.id}.`, { actor: 'AI' });
    send(app, staffWa(app, 'BIS'), `Order ${order.id}: the customer asked for account details, but none are owner-approved. Please give them yourself.`, { key: `nobank:${order.id}:${iso(app)}`, kind: 'ticket', critical: true });
  } else send(app, conv.wa_id, `For order ${order.id}, balance ${naira(order.total - paidSoFar(app, order.id))}: pay by transfer to ${bank.value.bank}, ${bank.value.account_number}, ${bank.value.account_name}. Use ${order.id} as the reference, then send us the name on the payment.`, { actor: 'AI', kind: 'payment_details' });
  return { account_details: true };
}

/** An order's total went up after payment (bags added after lock): tell the customer and give Bisi a task. */
export function balanceDue(app: App, orderId: string, why: string): void {
  const order = get(app, 'SELECT * FROM orders WHERE id=?', orderId)!;
  const due = order.total - paidSoFar(app, orderId);
  if (due <= 0 || order.credit_ok) return;
  tell(app, order, `Order ${order.id} is now ${order.bags} bags, ${naira(order.total)} (${why}). Balance to pay: ${naira(due)}.`, { actor: 'SYS' });
  openVerify(app, order, null, order.payment_path === 'cash');
}

/** P10 and M3: the accounts row Adaeze sees. One row per order, upserted, never duplicated. */
export function upsertAccounts(app: App, orderId: string): void {
  const o = get(app, 'SELECT * FROM orders WHERE id=?', orderId); if (!o) return;
  const c = get(app, 'SELECT * FROM customers WHERE code=?', o.customer_code)!;
  const paid = paidSoFar(app, orderId);
  const data = { order: o.id, customer: `${c.name} (${c.code})`, zone: o.zone_id, bags: o.bags, total: o.total, paid, balance: o.total - paid, payment_status: o.payment_status, path: o.payment_path,
    receipts: all(app, 'SELECT number FROM receipts WHERE order_id=?', orderId).map(r => r.number), promised_date: o.promised_date, state: o.state,
    credit_notes: all(app, "SELECT id, value, state FROM credit_notes WHERE order_id=?", orderId) };
  run(app, 'INSERT INTO accounts_rows(order_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(order_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at', orderId, J(data), iso(app));
}

// ------------------------------------------------------------------ D: delivery date and credit
export function requestDate(app: App, order: Row): Row {
  step(app, 'D1');
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', order.customer_code)!;
  const zone = get(app, 'SELECT name FROM zones WHERE id=?', order.zone_id)!.name;
  const t = createTicket(app, { type: 'date', reason: 'promise_date', conversation_id: order.conversation_id, order_id: order.id, role: 'TUN', context: { customer: `${cust.name} (${cust.code})`, bags: order.bags, zone }, key: `date:${order.id}` });
  if (t.isNew) deliverTicket(app, t.row);
  return { date_ticket: t.row.id };
}

function dateQuestion(app: App, conv: Row): Row {
  const order = get(app, "SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? AND o.state IN ('Confirmed','Dispatched') ORDER BY o.created_at DESC LIMIT 1", conv.wa_id);
  if (!order) { send(app, conv.wa_id, 'We confirm a delivery date with our operations lead once you place an order. How many bags would you like, and where?', { actor: 'AI' }); return { no_order: true }; }
  if (order.promised_date) return sendDate(app, order, true);
  const r = requestDate(app, order);
  send(app, conv.wa_id, `We have asked our operations lead for the delivery date for order ${order.id}. We will send it as soon as he confirms.`, { actor: 'AI' });
  return r;
}

function parseDate(app: App, s: string): string | null {
  const today = lagosDate(app.clock.now());
  const t = s.trim().toUpperCase();
  if (t === 'TODAY') return today;
  if (t === 'TOMORROW') return addDays(today, 1);
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/); if (m) return t;
  m = t.match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{4}))?$/);
  if (m) { const y = m[3] ?? today.slice(0, 4); const d = `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; return d < today && !m[3] ? `${+y + 1}${d.slice(4)}` : d; }
  return null;
}

function setDate(app: App, staff: Row, id: number, rest: string): Row {
  step(app, 'D2');
  const refuse = (why: string) => { step(app, 'H7N'); send(app, staff.wa_id, why, { kind: 'system' }); return { refused: why }; };
  const t = get(app, "SELECT * FROM staff_tickets WHERE id=? AND type='date'", id);
  if (!t) return refuse(`#${id} is not a date request.`);
  const date = parseDate(app, rest);
  if (!date || isNaN(new Date(date + 'T00:00:00Z').getTime())) return refuse(`Format: #${id} DATE 2026-12-21`);
  if (date < lagosDate(app.clock.now())) return refuse('That date has passed.');
  if (!isWorkingDay(date)) return refuse('That is a Sunday. Deliveries run Monday to Saturday.');
  const done = run(app, "UPDATE staff_tickets SET state='closed', answered_at=?, closed_at=?, answered_by=?, answer=? WHERE id=? AND state='open'", iso(app), iso(app), staff.name, date, id);
  if (Number(done.changes) !== 1) return refuse(`#${id} is already ${t.state}.`);
  step(app, 'D3');
  run(app, 'UPDATE orders SET promised_date=?, dispatch_date=?, promise_confirmed_by=? WHERE id=?', date, date, staff.name, t.order_id);
  changeLog(app, 'order', t.order_id, 'promise date confirmed', { date }, staff.name);
  upsertAccounts(app, t.order_id);
  return sendDate(app, get(app, 'SELECT * FROM orders WHERE id=?', t.order_id)!);
}

function sendDate(app: App, order: Row, asked = false): Row {
  step(app, 'D4');
  // The date comes only from the record Tunde confirmed.
  const zone = get(app, 'SELECT name FROM zones WHERE id=?', order.zone_id)!.name;
  tell(app, order, `Delivery date confirmed for order ${order.id}: ${order.promised_date}.\n${order.bags} bags to ${zone}, ${naira(order.total)}, ${order.payment_status}.` + (order.state === 'Dispatched' ? ' It has left our depot.' : ''), asked ? {} : { key: `date:${order.id}:${order.promised_date}` });
  return { order: order.id, promised_date: order.promised_date };
}

export function customerDebt(app: App, code: string): number {
  const c = get(app, 'SELECT opening_debt FROM customers WHERE code=?', code)!;
  const owed = get(app, "SELECT COALESCE(SUM(o.total - (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.order_id=o.id)),0) s FROM orders o WHERE o.customer_code=? AND o.credit_ok=1 AND o.state!='Cancelled'", code)!.s;
  return c.opening_debt + owed;
}

function credit(app: App, order: Row): Row {
  step(app, 'D5');
  const cust = get(app, 'SELECT * FROM customers WHERE code=?', order.customer_code)!;
  const debt = customerDebt(app, cust.code);
  if (cust.credit_limit > 0 && debt + order.total <= cust.credit_limit) {
    step(app, 'D5OK');
    run(app, "UPDATE orders SET credit_ok=1, credit_state='within limit' WHERE id=?", order.id);
    tell(app, order, `Order ${order.id} is confirmed on your approved credit: ${order.bags} bags, ${naira(order.total)}.`);
    upsertAccounts(app, order.id);
    if (!order.promised_date) requestDate(app, order);
    return { order: order.id, path: 'credit', credit: 'within limit' };
  }
  run(app, "UPDATE orders SET credit_state='pending owner' WHERE id=?", order.id);
  tell(app, order, `Order ${order.id} is confirmed. Your credit request has gone to the owner; we will let you know his decision. You can also pay by transfer or cash.`);
  const overdue = cust.opening_debt > 0 ? Math.max(0, Math.round((app.clock.now().getTime() - new Date('2026-08-31T00:00:00Z').getTime()) / 86400000)) : 0;
  return { order: order.id, path: 'credit', ...ownerRequest(app, 'credit', { customer: `${cust.name} (${cust.code})`, bags: order.bags, value: naira(order.total), current_debt: naira(debt), credit_limit: cust.credit_limit ? naira(cust.credit_limit) : 'none', oldest_debt_days: overdue }, { order_id: order.id, conversation_id: order.conversation_id }, order.id) };
}

// ------------------------------------------------------------------ F1, F2: AI failure
function aiFailure(app: App, conv: Row, error: string): Row {
  step(app, 'F1');
  run(app, 'INSERT INTO model_errors(conversation_id, error, model, prompt_version, at) VALUES (?,?,?,?,?)', conv.id, error, app.ai.model, PROMPT_VERSION, iso(app));
  step(app, 'F2');
  // One holding reply only: H3 uses the same key, so the customer is never told twice.
  send(app, conv.wa_id, 'Thank you. Bisi from our sales desk will reply shortly.' + (staffed(app.clock.now()) ? '' : ' Our staff are in from 7am to 6pm, Monday to Saturday.'), { actor: 'AI', key: `holding:${conv.id}:${conv.handoff_epoch}` });
  return handoff(app, conv, 'model_error', error);
}
