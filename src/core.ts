// Shared plumbing: database, clock, step trace, outbox, logs and Lagos time helpers.
import { DatabaseSync } from 'node:sqlite';
import type { Interpreter } from './ai.ts';

export type Row = Record<string, any>;

export class Clock {
  private t: number | null = null;
  now(): Date { return new Date(this.t ?? Date.now()); }
  set(d: Date | string): void { this.t = new Date(d).getTime(); }
  advance(minutes: number): void { this.t = (this.t ?? Date.now()) + minutes * 60000; }
}

export interface Flags {
  aiForceInvalid: number;      // next N Claude outputs are invalid (Taofeek's failed-output case)
  aiForceError: boolean;       // Claude call throws
  transcriptionFail: boolean;  // voice notes cannot be transcribed
  pdfFail: boolean;            // PDF receipt delivery fails
  whatsappFail: boolean;       // outbound sends fail
  paymentFeed: boolean;        // optional verified payment feed connected (P2)
}

export interface App {
  db: DatabaseSync;
  clock: Clock;
  ai: Interpreter;
  flags: Flags;
  trace: string[];             // step IDs visited since the trace was last cleared
  dataDir: string | null;      // where receipts are written (null = memory only)
}

export const all = (app: App, sql: string, ...p: any[]): Row[] => app.db.prepare(sql).all(...p) as Row[];
export const get = (app: App, sql: string, ...p: any[]): Row | undefined => app.db.prepare(sql).get(...p) as Row | undefined;
export const run = (app: App, sql: string, ...p: any[]) => app.db.prepare(sql).run(...p);
export const iso = (app: App): string => app.clock.now().toISOString();
export const J = (v: any): string => JSON.stringify(v ?? null);
export const P = (s: any): any => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };
let ordN = 0;
/** Display order for chat views. Real time, so it stays monotonic even when the simulated clock is frozen. */
export const ord = (): number => Date.now() * 1000 + (ordN++ % 1000);
export const naira = (n: number): string => '₦' + Math.round(n).toLocaleString('en-NG');

/** Record that the algorithm passed through a step (same IDs as the flowchart). */
export function step(app: App, id: string, note = ''): void {
  app.trace.push(id);
  run(app, 'INSERT INTO step_log(step, note, at) VALUES (?,?,?)', id, note, iso(app));
}

export function changeLog(app: App, entity: string, entityId: string, action: string, detail: any, actor: string): void {
  run(app, 'INSERT INTO change_log(entity, entity_id, action, detail, actor, at) VALUES (?,?,?,?,?,?)',
    entity, String(entityId), action, typeof detail === 'string' ? detail : J(detail), actor, iso(app));
}

// ---------- Lagos time (UTC+1, no daylight saving) ----------
const LAGOS = 3600000;
const shifted = (d: Date) => new Date(d.getTime() + LAGOS);
export const lagosDate = (d: Date): string => shifted(d).toISOString().slice(0, 10);
export const lagosHM = (d: Date): string => shifted(d).toISOString().slice(11, 16);
export const lagosDow = (d: Date): number => shifted(d).getUTCDay(); // 0 = Sunday
export const lagosAt = (date: string, hm: string): Date => new Date(new Date(`${date}T${hm}:00Z`).getTime() - LAGOS);
export const addDays = (date: string, n: number): string => new Date(new Date(date + 'T00:00:00Z').getTime() + n * 86400000).toISOString().slice(0, 10);
export const dowOf = (date: string): number => new Date(date + 'T00:00:00Z').getUTCDay();
export const isWorkingDay = (date: string): boolean => dowOf(date) !== 0; // Monday to Saturday
export function nextWorkingDay(date: string): string { let d = addDays(date, 1); while (!isWorkingDay(d)) d = addDays(d, 1); return d; }
/** Staffed hours: 7am to 6pm, Monday to Saturday (Brief §5). */
export function staffed(d: Date): boolean { const hm = lagosHM(d); return lagosDow(d) !== 0 && hm >= '07:00' && hm < '18:00'; }
export function staffedMinutesBetween(a: Date, b: Date): number {
  let n = 0; const end = Math.min(b.getTime(), a.getTime() + 60 * 24 * 14 * 60000);
  for (let t = a.getTime(); t < end; t += 60000) if (staffed(new Date(t))) n++;
  return n;
}
export const ddmm = (date: string): string => date.slice(8, 10) + date.slice(5, 7);

// ---------- people ----------
export function staffWa(app: App, role: string): string {
  const s = get(app, 'SELECT wa_id FROM staff WHERE role=? AND active=1 ORDER BY id LIMIT 1', role);
  return s ? s.wa_id : role.toLowerCase();
}
export const staffByWa = (app: App, wa: string) => get(app, 'SELECT * FROM staff WHERE wa_id=? AND active=1', wa);
export function setting(app: App, key: string): { value: any; status: string } {
  const s = get(app, 'SELECT value, status FROM settings WHERE key=?', key);
  return s ? { value: P(s.value), status: s.status } : { value: null, status: 'missing' };
}
export function setSetting(app: App, key: string, value: any, actor: string, status = 'set'): void {
  const prev = get(app, 'SELECT approval_version FROM settings WHERE key=?', key);
  const v = (prev?.approval_version ?? 0) + 1;
  run(app, `INSERT INTO settings(key, value, status, approval_version, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, status=excluded.status, approval_version=excluded.approval_version, updated_at=excluded.updated_at`,
    key, J(value), status, v, iso(app));
  changeLog(app, 'setting', key, status === 'set' ? 'set' : 'marked ' + status, value, actor);
}

// ---------- outbox (every outbound WhatsApp message, idempotent by key) ----------
export interface SendOpts { key?: string; kind?: string; buttons?: string[]; actor?: string; critical?: boolean; doc?: string }
/** Returns true when a new message was queued, false when the key was already used (no duplicate send). */
export function send(app: App, to: string, body: string, o: SendOpts = {}): boolean {
  const key = o.key ?? `auto:${to}:${iso(app)}:${Math.random().toString(36).slice(2, 8)}`;
  if (get(app, 'SELECT 1 FROM outbox WHERE idem_key=?', key)) return false;
  // Session messages only work inside the recipient's 24-hour window; outside it an approved template is used.
  const last = get(app, 'SELECT MAX(at) at FROM messages WHERE from_wa=?', to);
  const inWindow = !!last?.at && app.clock.now().getTime() - new Date(last.at).getTime() < 24 * 3600000;
  const failed = app.flags.whatsappFail;
  const res = run(app, `INSERT INTO outbox(idem_key, to_wa, kind, body, buttons, actor, status, template, critical, doc, at, ord)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, key, to, o.kind ?? 'text', body, J(o.buttons ?? []), o.actor ?? 'SYS',
    failed ? 'failed' : 'sent', inWindow ? 0 : 1, o.critical ? 1 : 0, o.doc ?? null, iso(app), ord());
  // First automatic or human reply per conversation (Brief §6D).
  run(app, 'UPDATE conversations SET first_reply_at=? WHERE wa_id=? AND first_reply_at IS NULL', iso(app), to);
  if (failed) sendFailed(app, Number(res.lastInsertRowid));
  return true;
}

/** F6: outbound send failed. Never blind-resend; use a template outside the window; critical items go to a staff task. */
export function sendFailed(app: App, outboxId: number): void {
  step(app, 'F6');
  const m = get(app, 'SELECT * FROM outbox WHERE id=?', outboxId); if (!m) return;
  const action = m.template ? 'resend as approved template' : m.critical ? 'staff task view or phone call' : 'check provider status before resending';
  run(app, 'UPDATE outbox SET status=?, fail_action=? WHERE id=?', 'failed', action, outboxId);
  changeLog(app, 'outbox', String(outboxId), 'send failed', action, 'SYS');
}

export function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // Columns added after the first release: bring an older local database up to date.
  const has = (table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some(c => c.name === col);
  if (!has('staff_tickets', 'remind_from')) { db.exec('ALTER TABLE staff_tickets ADD COLUMN remind_from TEXT'); db.exec("UPDATE staff_tickets SET remind_from = sent_at WHERE type = 'handoff'"); }
  return db;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, status TEXT NOT NULL DEFAULT 'set', approval_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
CREATE TABLE IF NOT EXISTS staff(id INTEGER PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, wa_id TEXT NOT NULL UNIQUE, n INTEGER, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS trucks(n INTEGER PRIMARY KEY, name TEXT, capacity_bags INTEGER);
CREATE TABLE IF NOT EXISTS zones(id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0, cutoff TEXT, aliases TEXT NOT NULL DEFAULT '[]', return_km REAL);
CREATE TABLE IF NOT EXISTS products(sku TEXT PRIMARY KEY, name TEXT NOT NULL, unit TEXT, price INTEGER, active INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS customers(code TEXT PRIMARY KEY, name TEXT NOT NULL, wa_id TEXT UNIQUE, zone_id TEXT, credit_limit INTEGER NOT NULL DEFAULT 0, opening_debt INTEGER NOT NULL DEFAULT 0, provisional INTEGER NOT NULL DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS payer_aliases(id INTEGER PRIMARY KEY, customer_code TEXT NOT NULL, alias TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'flagged', decided_by TEXT, at TEXT, UNIQUE(customer_code, alias));
CREATE TABLE IF NOT EXISTS inbound_events(event_id TEXT PRIMARY KEY, received_at TEXT NOT NULL, payload TEXT);
CREATE TABLE IF NOT EXISTS inbound_queue(id INTEGER PRIMARY KEY, payload TEXT NOT NULL, queued_at TEXT);
CREATE TABLE IF NOT EXISTS conversations(id INTEGER PRIMARY KEY, wa_id TEXT NOT NULL UNIQUE, customer_code TEXT, handoff_state TEXT NOT NULL DEFAULT 'active',
  handoff_epoch INTEGER NOT NULL DEFAULT 0, first_incoming_at TEXT, first_reply_at TEXT, clarify_count INTEGER NOT NULL DEFAULT 0, last_bot_question TEXT,
  bargain_count INTEGER NOT NULL DEFAULT 0, voice_fail_count INTEGER NOT NULL DEFAULT 0, cart TEXT, pending TEXT, agreed_price INTEGER);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, event_id TEXT, conversation_id INTEGER, from_wa TEXT NOT NULL, type TEXT NOT NULL, text TEXT, transcript TEXT, ticket_id INTEGER, at TEXT NOT NULL, ord REAL);
CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, idem_key TEXT NOT NULL UNIQUE, to_wa TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, buttons TEXT, actor TEXT,
  status TEXT NOT NULL, template INTEGER NOT NULL DEFAULT 0, critical INTEGER NOT NULL DEFAULT 0, doc TEXT, fail_action TEXT, at TEXT NOT NULL, ord REAL);
CREATE TABLE IF NOT EXISTS quotes(id INTEGER PRIMARY KEY, conversation_id INTEGER, customer_code TEXT, version INTEGER NOT NULL, lines TEXT NOT NULL, charges TEXT NOT NULL DEFAULT '[]',
  total INTEGER NOT NULL, zone_id TEXT, price_version INTEGER, status TEXT NOT NULL DEFAULT 'open', source TEXT NOT NULL DEFAULT 'whatsapp', created_at TEXT);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, customer_code TEXT NOT NULL, zone_id TEXT NOT NULL, bags INTEGER NOT NULL, total INTEGER NOT NULL, state TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'Unpaid', payment_path TEXT, credit_ok INTEGER NOT NULL DEFAULT 0, credit_state TEXT, received_at TEXT NOT NULL, created_at TEXT NOT NULL,
  promised_date TEXT, promise_confirmed_by TEXT, dispatch_date TEXT, cancel_reason TEXT, hold_reason TEXT, priority_override TEXT, quote_id INTEGER, source TEXT,
  delivered_bags INTEGER NOT NULL DEFAULT 0, dispatch_count INTEGER NOT NULL DEFAULT 0, conversation_id INTEGER);
CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY, order_id TEXT NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL, price INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS offers(id INTEGER PRIMARY KEY, conversation_id INTEGER, sku TEXT, offered_price INTEGER, reply TEXT, accepted INTEGER NOT NULL DEFAULT 0, approval_version INTEGER, at TEXT);
CREATE TABLE IF NOT EXISTS zone_requests(id INTEGER PRIMARY KEY, conversation_id INTEGER, place TEXT, message TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS staff_tickets(id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, reason TEXT, conversation_id INTEGER, order_id TEXT, assignee_role TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open', idem_key TEXT UNIQUE, context TEXT, created_at TEXT, sent_at TEXT, answered_at TEXT, answered_by TEXT, answer TEXT,
  reminders TEXT NOT NULL DEFAULT '[]', escalated_at TEXT, closed_at TEXT, remind_from TEXT);
INSERT OR IGNORE INTO sqlite_sequence(name, seq) SELECT 'staff_tickets', 100 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='staff_tickets');
CREATE TABLE IF NOT EXISTS payment_claims(id INTEGER PRIMARY KEY, order_id TEXT, conversation_id INTEGER, payer TEXT, ref TEXT, amount INTEGER, screenshot INTEGER NOT NULL DEFAULT 0, at TEXT);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, order_id TEXT NOT NULL, amount INTEGER NOT NULL, reference TEXT NOT NULL UNIQUE, payer TEXT, method TEXT, confirmer TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reconciliation(id INTEGER PRIMARY KEY, order_id TEXT, reason TEXT, amount INTEGER, reference TEXT, payer TEXT, verified_by TEXT, state TEXT NOT NULL DEFAULT 'open', resolution TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS receipts(number TEXT PRIMARY KEY, payment_id INTEGER NOT NULL UNIQUE, order_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, pdf_status TEXT, text_sent INTEGER NOT NULL DEFAULT 0, at TEXT);
CREATE TABLE IF NOT EXISTS accounts_rows(order_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT);
CREATE TABLE IF NOT EXISTS decision_log(id INTEGER PRIMARY KEY, ticket_id INTEGER, kind TEXT, subject TEXT, decision TEXT, by TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS change_log(id INTEGER PRIMARY KEY, entity TEXT, entity_id TEXT, action TEXT, detail TEXT, actor TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS step_log(id INTEGER PRIMARY KEY, step TEXT NOT NULL, note TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS dispatch_batches(id TEXT PRIMARY KEY, date TEXT NOT NULL, grp TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'review', available TEXT NOT NULL DEFAULT '[]', created_at TEXT);
CREATE TABLE IF NOT EXISTS batch_lines(batch_id TEXT NOT NULL, n INTEGER NOT NULL, order_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'listed', truck INTEGER, PRIMARY KEY(batch_id, n));
CREATE TABLE IF NOT EXISTS truck_loaders(batch_id TEXT NOT NULL, truck INTEGER NOT NULL, loader INTEGER NOT NULL, PRIMARY KEY(batch_id, loader));
CREATE TABLE IF NOT EXISTS manifests(id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, truck INTEGER NOT NULL, zone_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'locked',
  driver INTEGER, vehicle INTEGER, cursor INTEGER NOT NULL DEFAULT 1, locked_at TEXT);
CREATE TABLE IF NOT EXISTS manifest_lines(manifest_id TEXT NOT NULL, version INTEGER NOT NULL, n INTEGER NOT NULL, order_id TEXT NOT NULL, sku TEXT, bags INTEGER NOT NULL,
  checked_by TEXT, checked_at TEXT, mismatch TEXT, PRIMARY KEY(manifest_id, version, n));
CREATE TABLE IF NOT EXISTS trips(manifest_id TEXT PRIMARY KEY, version INTEGER, departed_at TEXT NOT NULL, driver INTEGER, vehicle INTEGER, zone_id TEXT, returned_at TEXT, fuel INTEGER, allowance INTEGER, closed_at TEXT);
CREATE TABLE IF NOT EXISTS returns(id INTEGER PRIMARY KEY, manifest_id TEXT NOT NULL, order_id TEXT NOT NULL, outcome TEXT NOT NULL, delivered_bags INTEGER NOT NULL, returned_bags INTEGER NOT NULL,
  damaged_bags INTEGER NOT NULL DEFAULT 0, reason TEXT, at TEXT, UNIQUE(manifest_id, order_id));
CREATE TABLE IF NOT EXISTS credit_notes(id INTEGER PRIMARY KEY, order_id TEXT NOT NULL, return_id INTEGER UNIQUE, kind TEXT NOT NULL DEFAULT 'credit_note', bags INTEGER, value INTEGER, reason TEXT, state TEXT NOT NULL DEFAULT 'adaeze_review', at TEXT);
CREATE TABLE IF NOT EXISTS zone_proposals(id INTEGER PRIMARY KEY, name TEXT NOT NULL, inputs TEXT, result TEXT, state TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS zone_results(week_start TEXT NOT NULL, zone_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(week_start, zone_id));
CREATE TABLE IF NOT EXISTS month_closes(month TEXT PRIMARY KEY, state TEXT NOT NULL, pack TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS statement_rows(id INTEGER PRIMARY KEY, date TEXT, amount INTEGER, reference TEXT, payer TEXT, matched_payment INTEGER, imported_at TEXT);
CREATE TABLE IF NOT EXISTS unit_costs(month TEXT PRIMARY KEY, cost REAL NOT NULL, dated TEXT NOT NULL, carried_from TEXT);
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, period TEXT, summary TEXT NOT NULL, full TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS model_errors(id INTEGER PRIMARY KEY, conversation_id INTEGER, error TEXT, model TEXT, prompt_version TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS integrations(name TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'up', down_since TEXT, alerted INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS schedule_runs(key TEXT PRIMARY KEY, at TEXT);
`;
