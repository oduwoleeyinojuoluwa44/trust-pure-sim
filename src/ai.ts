// Workflow B, steps B2 and B3: Claude reads the message and returns structured output (interface v1.0).
// The model never sets prices, payment status, dates or records. Its output is checked before anything acts on it.
import Anthropic from '@anthropic-ai/sdk';
import type { App } from './core.ts';
import { all, get } from './core.ts';

export const INTERFACE_VERSION = '1.0';
export const PROMPT_VERSION = 'tp-sim1-prompt-v1';
export const INTENTS = ['order', 'change', 'confirm', 'price_catalogue', 'zone_query', 'bargain', 'paid_claim', 'date_query', 'cancel', 'other'] as const;
export const HANDOFF_REASONS = ['complaint', 'asks_for_person', 'extreme_message', 'out_of_policy', 'claimed_owner_approval'] as const;
export const TOOL_ALLOWLIST = ['none', 'check_catalog', 'prepare_quote', 'send_interactive_menu', 'escalate_to_staff'] as const;
export const UNCLEAR = ['product', 'quantity', 'payer', 'address'] as const;
// Brief §4 names eight cancellation reasons; the design page does not list them, so these eight are placeholders to confirm.
export const CANCEL_REASONS = ['changed_mind', 'ordered_by_mistake', 'price', 'found_another_supplier', 'delivery_too_late', 'duplicate_order', 'cannot_pay_now', 'other'] as const;

export interface AiOutput {
  intent: typeof INTENTS[number];
  tool: typeof TOOL_ALLOWLIST[number];
  items: { sku: string; quantity: number | null }[];
  zone: string | null;            // zone ID from the database, or null
  place: string | null;           // place name as the customer said it
  business_name: string | null;
  requested_date: string | null;
  offered_price: number | null;
  payment_path: 'transfer' | 'cash' | 'credit' | null;
  payer: string | null; payment_ref: string | null; amount: number | null; screenshot: boolean;
  cancel_reason: typeof CANCEL_REASONS[number] | null;
  language: string;
  unclear: typeof UNCLEAR[number][];
  clarification: string | null;   // one question, only when something is unclear
  handoff_reason: typeof HANDOFF_REASONS[number] | null;
  confidence: number;
}

export interface AiContext {
  recent: { from: string; text: string }[];
  customer_code: string | null; customer_zone: string | null; credit_status: string;
  cart: any; quote_version: number | null; last_question: string | null; bargain_count: number; pending: string | null;
  zones: { id: string; name: string; aliases: string[]; active: number }[];
  products: { sku: string; name: string; active: number }[];
  message_type: string;
}

export interface Interpreter { name: string; model: string; interpret(ctx: AiContext, text: string): Promise<string>; }

/** B3: JSON parses, schema and enum values hold, tool is allowlisted, SKU and zone IDs exist. */
export function validateOutput(app: App, raw: string): { ok: true; out: AiOutput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let o: any;
  try { o = JSON.parse(raw); } catch { return { ok: false, errors: ['not valid JSON'] }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, errors: ['not an object'] };
  const isIn = (v: any, list: readonly string[]) => typeof v === 'string' && list.includes(v);
  const strOrNull = (k: string) => { if (!(o[k] === null || typeof o[k] === 'string')) errors.push(`${k} must be text or null`); };
  if (!isIn(o.intent, INTENTS)) errors.push('intent not in the allowed list');
  if (!isIn(o.tool, TOOL_ALLOWLIST)) errors.push(`tool "${o.tool}" is not allowlisted`);
  if (!Array.isArray(o.items)) errors.push('items must be a list');
  else for (const it of o.items) {
    if (!it || typeof it.sku !== 'string' || !get(app, 'SELECT 1 FROM products WHERE sku=?', it.sku)) errors.push(`unknown SKU ${it?.sku}`);
    if (!(it?.quantity === null || (Number.isInteger(it?.quantity) && it.quantity > 0))) errors.push('quantity must be a whole number above 0, or null');
  }
  if (o.zone !== null && !(typeof o.zone === 'string' && get(app, 'SELECT 1 FROM zones WHERE id=?', o.zone))) errors.push(`unknown zone ${o.zone}`);
  for (const k of ['place', 'business_name', 'requested_date', 'payer', 'payment_ref', 'clarification']) strOrNull(k);
  for (const k of ['offered_price', 'amount']) if (!(o[k] === null || (typeof o[k] === 'number' && o[k] >= 0))) errors.push(`${k} must be a number or null`);
  if (!(o.payment_path === null || isIn(o.payment_path, ['transfer', 'cash', 'credit']))) errors.push('payment_path invalid');
  if (typeof o.screenshot !== 'boolean') errors.push('screenshot must be true or false');
  if (!(o.cancel_reason === null || isIn(o.cancel_reason, CANCEL_REASONS))) errors.push('cancel_reason invalid');
  if (typeof o.language !== 'string') errors.push('language missing');
  if (!Array.isArray(o.unclear) || o.unclear.some((u: any) => !isIn(u, UNCLEAR))) errors.push('unclear list invalid');
  if (!(o.handoff_reason === null || isIn(o.handoff_reason, HANDOFF_REASONS))) errors.push('handoff_reason invalid');
  if (!(typeof o.confidence === 'number' && o.confidence >= 0 && o.confidence <= 1)) errors.push('confidence must be 0 to 1');
  return errors.length ? { ok: false, errors } : { ok: true, out: o as AiOutput };
}

export function buildContext(app: App, conv: any, messageType: string): AiContext {
  const cust = conv.customer_code ? get(app, 'SELECT * FROM customers WHERE code=?', conv.customer_code) : null;
  const q = get(app, "SELECT version FROM quotes WHERE conversation_id=? AND status='open' ORDER BY version DESC LIMIT 1", conv.id);
  const recent = all(app, 'SELECT from_wa, text, transcript FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 8', conv.id).reverse()
    .map(m => ({ from: 'customer', text: m.transcript ?? m.text ?? '' }));
  return {
    recent, customer_code: cust?.code ?? null, customer_zone: cust?.zone_id ?? null,
    credit_status: cust ? (cust.credit_limit > 0 ? `approved limit ${cust.credit_limit}` : 'no credit') : 'unknown customer',
    cart: conv.cart ? JSON.parse(conv.cart) : null, quote_version: q?.version ?? null, last_question: conv.last_bot_question,
    bargain_count: conv.bargain_count, pending: conv.pending, message_type: messageType,
    zones: all(app, 'SELECT id, name, aliases, active FROM zones').map(z => ({ ...z, aliases: JSON.parse(z.aliases) })) as any,
    products: all(app, 'SELECT sku, name, active FROM products') as any,
  };
}

// ---------------------------------------------------------------------------------------------
// Offline interpreter. Rule-based stand-in so the whole build runs with no API access; the real
// Claude interpreter below returns the same interface.
// ---------------------------------------------------------------------------------------------
const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, hundred: 100 };

export class OfflineInterpreter implements Interpreter {
  name = 'offline rules'; model = 'offline-rules';
  async interpret(ctx: AiContext, text: string): Promise<string> {
    const t = ' ' + text.toLowerCase().replace(/[’`]/g, "'") + ' ';
    const o: AiOutput = {
      intent: 'other', tool: 'none', items: [], zone: null, place: null, business_name: null, requested_date: null, offered_price: null,
      payment_path: null, payer: null, payment_ref: null, amount: null, screenshot: ctx.message_type === 'image', cancel_reason: null,
      language: /\b(abeg|una|wetin|dey|don |na |oya|am\b)/.test(t) ? 'pcm' : /\b(mo fe|jowo|e kaaro|e kaasan|omi|apo)\b/.test(t) ? 'yo-en' : 'en',
      unclear: [], clarification: null, handoff_reason: null, confidence: 0.9,
    };
    // place and zone
    for (const z of ctx.zones) for (const name of [z.name, ...z.aliases]) {
      if (new RegExp('\\b' + name.toLowerCase().replace(/[-/]/g, '.?') + '\\b').test(t)) { o.zone = z.id; o.place = name; }
    }
    if (!o.zone) { const m = t.match(/\b(?:to|for|at|in)\s+([a-z][a-z-]{2,})\s*\??\s*$/); if (m && !/^(me|us|you|today|tomorrow|morning|now|shop|store|sale|delivery|cash|credit|transfer|sure|real|free)$/.test(m[1])) o.place = m[1]; }
    // quantity
    let qty: number | null = null;
    const qm = t.match(/(\d[\d,]*)\s*(?:bags?|apo|packs?|pcs|pieces)\b/) ?? t.match(/\b(?:send|need|want|bring|order|supply|give me|make it|change (?:it )?to|fe)\D{0,20}?(\d[\d,]*)\b/);
    const bare = (ctx.pending === 'edit' || /how many bags/i.test(ctx.last_question ?? '')) ? t.match(/^\s*(\d[\d,]*)\s*$/) : null;
    if (qm ?? bare) qty = parseInt((qm ?? bare)![1].replace(/,/g, ''), 10);
    else { const w = t.match(new RegExp('\\b(' + Object.keys(NUM_WORDS).join('|') + ')\\s+(?:bags?|apo)\\b')); if (w) qty = NUM_WORDS[w[1]]; }
    const bottle = /\b(bottle|bottled|cway|eva|dispenser)\b/.test(t);
    const sku = bottle ? ctx.products.find(p => /bottle/i.test(p.name))?.sku ?? 'SACHET' : 'SACHET';

    // handoff triggers come first (B5)
    if (/\b(kill|bomb|burn (your|una)|bastard|idiot|curse)\b/.test(t)) o.handoff_reason = 'extreme_message';
    else if (/\b(complain|complaint|rubbish|nonsense|dirty|leaking|spoil|refund|disappointed|report you)\b/.test(t)) o.handoff_reason = 'complaint';
    else if (/\b(human|real person|talk to (a |the )?(person|staff|someone|bisi|manager)|customer care|call me)\b/.test(t)) o.handoff_reason = 'asks_for_person';
    else if (/\b(oga|owner|mr\.? bolaji|bolaji)\b.*\b(approve|approved|agreed|said|don talk)\b/.test(t)) o.handoff_reason = 'claimed_owner_approval';
    else if (/\b(free bags?|dash me|on the house|pay next month|deliver(y)? (to|for) abuja)\b/.test(t)) o.handoff_reason = 'out_of_policy';

    const cartHasQty = !!ctx.cart?.items?.some((i: any) => i.quantity);
    const priceM = t.match(/(?:₦|n|naira)\s?(\d{2,4})\b/) ?? t.match(/\b(\d{3})\s*(?:naira|per bag|each|a bag)\b/);
    if (o.handoff_reason) { o.intent = 'other'; o.tool = 'escalate_to_staff'; }
    else if (ctx.pending === 'collect_customer') {
      const parts = text.split(/,| - | in | at /i).map(s => s.trim()).filter(Boolean);
      o.intent = 'order'; o.tool = 'prepare_quote'; o.business_name = parts[0] ?? null;
      if (!o.zone && parts[1]) o.place = parts[1];
    }
    else if (ctx.pending === 'cancel_reason' || /\bcancel\b/.test(t)) {
      o.intent = 'cancel';
      const map: [RegExp, AiOutput['cancel_reason']][] = [[/mistake|wrong/, 'ordered_by_mistake'], [/price|cost|expensive/, 'price'], [/another|elsewhere|other supplier/, 'found_another_supplier'],
        [/late|delay|too long/, 'delivery_too_late'], [/duplicate|twice|double/, 'duplicate_order'], [/no money|cannot pay|can't pay|broke/, 'cannot_pay_now'], [/changed? (my )?mind|no longer|don't need|not again/, 'changed_mind']];
      o.cancel_reason = map.find(([r]) => r.test(t))?.[1] ?? (ctx.pending === 'cancel_reason' ? 'other' : null);
    }
    else if (o.screenshot || /\b(i have paid|i paid|i don pay|don pay|have paid|paid already|transferred|sent the money|payment (made|done|sent)|see (the )?(alert|receipt|screenshot))\b/.test(t)) {
      o.intent = 'paid_claim';
      const am = t.match(/(?:₦|ngn|n)\s?(\d[\d,]{2,})/); if (am) o.amount = parseInt(am[1].replace(/,/g, ''), 10);
      const rm = text.match(/\bref(?:erence)?[:\s#]*([A-Za-z0-9-]{4,})/i); if (rm) o.payment_ref = rm[1];
      const pm = text.match(/\b(?:from|payer|name|sender)[:\s]+([A-Za-z][A-Za-z .&'-]{2,40}?)(?=[,.]|\s+ref|$)/i); if (pm) o.payer = pm[1].trim();
    }
    else if (/\b(last price|discount|reduce|too (cost|expensive|much)|cheaper|do am for|make it (₦|n)?\d{3}\b)/.test(t) || (priceM && +priceM[1] < 1000 && !qm && /\b(abeg|please|take|collect|sell)\b/.test(t))) {
      o.intent = 'bargain'; o.offered_price = priceM ? +priceM[1] : null;
    }
    else if (/\b(when|which day|what time|wen|how soon)\b/.test(t) && /\b(bring|deliver|come|reach|arrive|get it|supply)\b/.test(t)) { o.intent = 'date_query'; }
    else if (/\b(do (you|una) (deliver|supply|come)|una dey (come|deliver|supply)|can you deliver|you deliver to)\b/.test(t) && !qty) { o.intent = 'zone_query'; }
    else if (/^\s*(yes|yep|confirm|confirmed|ok|okay|correct|go ahead|na so|oya|proceed)\b/.test(t) && ctx.quote_version) { o.intent = 'confirm'; o.tool = 'prepare_quote'; }
    else if (!qty && /\b(how much|price|catalog|catalogue|menu|wetin una get|what do you (sell|have))\b/.test(t)) { o.intent = 'price_catalogue'; o.tool = 'check_catalog'; }
    else if (qty || bottle || /\b(send|need|want|order|bring|supply|give me|usual|same as|fe|pure water|sachet)\b/.test(t) || (cartHasQty && (o.zone || o.place))) {
      o.intent = ctx.quote_version && qty ? 'change' : 'order'; o.tool = 'prepare_quote';
      if (qty || bottle || !ctx.cart) o.items = [{ sku, quantity: qty }];
      if (!qty && !cartHasQty) o.unclear.push('quantity');
      if (!o.zone && !ctx.cart?.zone && !ctx.customer_zone && !o.place && ctx.customer_code) o.unclear.push('address');
    }
    else if (/\b(hello|hi|hey|good (morning|afternoon|evening)|how much|price|catalog|catalogue|menu|wetin una get|what do you (sell|have))\b/.test(t)) { o.intent = 'price_catalogue'; o.tool = 'check_catalog'; }
    else if (/\b(cash)\b/.test(t)) { o.intent = 'order'; }
    else { o.intent = 'other'; o.unclear.push('product'); o.confidence = 0.4; }

    if (/\b(cash|pay on delivery|pay when)\b/.test(t)) o.payment_path = 'cash';
    else if (/\b(credit|pay later|on account)\b/.test(t)) o.payment_path = 'credit';
    else if (/\btransfer\b/.test(t)) o.payment_path = 'transfer';
    if (o.unclear.length) {
      o.confidence = Math.min(o.confidence, 0.5);
      o.clarification = o.unclear[0] === 'quantity' ? 'How many bags would you like?' : o.unclear[0] === 'address' ? 'Which area should we deliver to?'
        : o.unclear[0] === 'payer' ? 'What name is on the payment?' : 'Sorry, what would you like to order? We sell sachet water in bags of 20.';
    }
    return JSON.stringify(o);
  }
}

// ---------------------------------------------------------------------------------------------
// Claude interpreter. Used when CLAUDE=1 and credentials are present (ant auth login or ANTHROPIC_API_KEY).
// ---------------------------------------------------------------------------------------------
const nullable = (t: any) => ({ anyOf: [t, { type: 'null' }] });
const OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['intent', 'tool', 'items', 'zone', 'place', 'business_name', 'requested_date', 'offered_price', 'payment_path', 'payer', 'payment_ref', 'amount', 'screenshot', 'cancel_reason', 'language', 'unclear', 'clarification', 'handoff_reason', 'confidence'],
  properties: {
    intent: { type: 'string', enum: [...INTENTS] }, tool: { type: 'string', enum: [...TOOL_ALLOWLIST] },
    items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['sku', 'quantity'], properties: { sku: { type: 'string' }, quantity: nullable({ type: 'integer' }) } } },
    zone: nullable({ type: 'string' }), place: nullable({ type: 'string' }), business_name: nullable({ type: 'string' }), requested_date: nullable({ type: 'string' }),
    offered_price: nullable({ type: 'number' }), payment_path: nullable({ type: 'string', enum: ['transfer', 'cash', 'credit'] }),
    payer: nullable({ type: 'string' }), payment_ref: nullable({ type: 'string' }), amount: nullable({ type: 'number' }), screenshot: { type: 'boolean' },
    cancel_reason: nullable({ type: 'string', enum: [...CANCEL_REASONS] }), language: { type: 'string' },
    unclear: { type: 'array', items: { type: 'string', enum: [...UNCLEAR] } }, clarification: nullable({ type: 'string' }),
    handoff_reason: nullable({ type: 'string', enum: [...HANDOFF_REASONS] }), confidence: { type: 'number' },
  },
};

const SYSTEM = `You read WhatsApp messages sent to Trust Pure Sachet Water Ltd (Epe, Lagos) and turn each one into structured fields. A separate system decides what happens next.

Customers write in English, Nigerian Pidgin and Yoruba-English, often with spelling mistakes. Voice notes arrive as transcripts.

What you fill in:
- intent: what the customer wants in this message. "change" is an edit to an open quote; "confirm" accepts it.
- items: products and whole-bag quantities, using only SKUs from the product list in the context. Use a quantity of null when the customer did not state one.
- zone: the zone ID from the context when the place they name is one of our zones or its aliases. Otherwise leave zone null and put what they said in place.
- unclear: any of product, quantity, payer, address that this message together with the cart in the context still leaves open. Never guess one of these. Leave the field empty, list it in unclear, and write one short question in clarification (one question only, in the customer's language).
- handoff_reason: set it for a complaint, a request to speak to a person, an abusive or threatening message, a request outside policy, or a claim that the owner already approved something.
- For a payment claim, copy the payer name, reference and amount only if the customer wrote them. A screenshot is not proof and you never judge whether money arrived.
- offered_price: the per-bag price a customer proposes when bargaining.
- tool: the one tool this message calls for, or "none".
- confidence: how sure you are of the reading, from 0 to 1.

You do not set prices, totals, payment status, delivery dates or records, so do not put any of those in a field. Reply with the JSON object only.`;

export class ClaudeInterpreter implements Interpreter {
  name = 'Claude'; model: string; private client: Anthropic;
  constructor(model = process.env.CLAUDE_MODEL ?? 'claude-opus-5-5') { this.model = model; this.client = new Anthropic(); }
  async interpret(ctx: AiContext, text: string): Promise<string> {
    const response = await this.client.beta.messages.create({
      model: this.model, max_tokens: 4000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
      messages: [{ role: 'user', content: `Context for this conversation:\n${JSON.stringify(ctx)}\n\nNew message from the customer (${ctx.message_type}):\n${text}` }],
    } as any);
    if (response.stop_reason === 'refusal') throw new Error('Claude declined the request');
    const block = response.content.find((b: any) => b.type === 'text') as any;
    if (!block) throw new Error('Claude returned no text');
    return block.text;
  }
}
