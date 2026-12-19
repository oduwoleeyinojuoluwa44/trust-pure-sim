// Shared helpers for the simulations.
import type { App, Row } from '../src/core.ts';
import { all, get } from '../src/core.ts';
import { createApp, loadDemoApprovals } from '../src/seed.ts';
import { receive } from '../src/flow.ts';
import type { WaEvent } from '../src/flow.ts';

export interface Check { name: string; ok: boolean; detail?: string }
export interface SimResult { name: string; checks: Check[] }

export const cust = (n: number) => '2348030' + String(100000 + n); // C001 is cust(1)
let seq = 0;
export const log: WaEvent[] = [];
export function ev(app: App, from: string, text: string, extra: Partial<WaEvent> = {}): Promise<Row> {
  const e: WaEvent = { id: 'sim' + (++seq), from, type: 'text', text, ...extra };
  log.push(e);
  return receive(app, e);
}
export const btn = (app: App, from: string, payload: string) => ev(app, from, '', { type: 'button', payload });
export const one = (app: App, sql: string, ...p: any[]) => get(app, sql, ...p) as any;
export const cnt = (app: App, sql: string, ...p: any[]) => one(app, sql, ...p).n as number;
export const lastTicket = (app: App, type: string, orderId?: string) =>
  (orderId ? one(app, "SELECT id FROM staff_tickets WHERE type=? AND order_id=? AND state='open' ORDER BY id DESC LIMIT 1", type, orderId)
    : one(app, "SELECT id FROM staff_tickets WHERE type=? AND state='open' ORDER BY id DESC LIMIT 1", type))?.id;
export const sentTo = (app: App, to: string) => all(app, 'SELECT body FROM outbox WHERE to_wa=? ORDER BY id', to).map(r => r.body as string);
export function fresh(when = '2026-12-14T08:00:00Z'): App { // Monday 9:00 in Lagos
  const app = createApp(); app.clock.set(when); loadDemoApprovals(app); app.trace.length = 0; return app;
}
/** What the system did with a message, in one word, read from the steps it passed through. */
export function outcome(r: Row, steps: string[]): string {
  const has = (id: string) => steps.includes(id);
  if (r.crash) return 'crash: ' + r.crash;
  if (r.duplicate) return 'duplicate';
  if (has('A8')) return 'paused';
  if (has('H1')) return 'handoff:' + (r.reason ?? '?');
  if (has('C8')) return 'order';
  if (has('P3')) return 'paid_check';
  if (has('C4')) return 'quote';
  if (has('C11')) return 'cancelled';
  if (r.asked_reason) return 'cancel_ask';
  if (has('B7R')) return 'clarify';
  if (has('B10N')) return 'decline_zone';
  if (has('C3N')) return 'invalid';
  if (has('D1') || has('D4')) return 'date';
  if (has('B12R')) return 'list_price';
  for (const k of ['ack', 'account_details', 'collecting_customer', 'editing', 'no_quote', 'no_order', 'nothing_to_cancel', 'accepted_price', 'asked_to_type']) if (r[k]) return k;
  if (has('B9')) return 'catalogue';
  return 'other:' + Object.keys(r).join(',');
}
export async function placeOrder(app: App, from: string, text: string): Promise<Row> {
  await ev(app, from, text); await btn(app, from, 'Confirm');
  return one(app, 'SELECT o.* FROM orders o JOIN customers c ON c.code=o.customer_code WHERE c.wa_id=? ORDER BY o.created_at DESC, o.id DESC LIMIT 1', from);
}
