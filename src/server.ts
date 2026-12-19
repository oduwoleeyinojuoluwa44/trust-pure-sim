// Local web server: the role chat console plus a small JSON API over the engine.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, Row } from './core.ts';
import { all, get, run, P, lagosDate, lagosHM, lagosAt, addDays, staffed, setSetting, changeLog } from './core.ts';
import { createApp, loadDemoApprovals, capabilityCheck } from './seed.ts';
import { receive, formOrder, providerPayment } from './flow.ts';
import { tick, sheet, importStatement, adaezeApprove, monthPack, reviewMonth, reviewCreditNote, sensitiveRequest, proposeZone, setIntegration } from './ops.ts';
import { ClaudeInterpreter, OfflineInterpreter } from './ai.ts';
import { runScenario } from './scenarios.ts';
import spec from './spec.json' with { type: 'json' };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'data');
const dbFile = path.join(dataDir, 'trustpure.db');
fs.mkdirSync(dataDir, { recursive: true });
let app: App = createApp({ dbPath: dbFile, dataDir });
if (process.env.CLAUDE === '1') app.ai = new ClaudeInterpreter();
let evSeq = 0;

function hints(a: App, wa: string): string[] {
  const s = get(a, 'SELECT * FROM staff WHERE wa_id=?', wa);
  if (!s) {
    const last = get(a, "SELECT buttons FROM outbox WHERE to_wa=? ORDER BY ord DESC LIMIT 1", wa);
    return ['Abeg send 50 bags to Poka', 'How much be your pure water?', 'when una go bring am?', 'I have paid, ref TP2391 from Chika Stores', ...(P(last?.buttons) ?? [])];
  }
  const tomorrow = addDays(lagosDate(a.clock.now()), 1);
  const t = (type: string, role: string) => all(a, "SELECT * FROM staff_tickets WHERE type=? AND assignee_role=? AND state IN ('open','answered') ORDER BY id", type, role);
  if (s.role === 'BIS') return [...t('handoff', 'BIS').flatMap(x => [`#${x.id} REPLY `, `#${x.id} OWNER `]), ...t('verify', 'BIS').map(x => `#${x.id} VERIFY ₦${(P(x.context)?.balance ?? 0).toLocaleString()} ${P(x.context)?.cash ? 'CASH' : 'REF '} PAYER `), ...all(a, "SELECT DISTINCT r.number FROM receipts r JOIN outbox o ON o.idem_key LIKE 'receipt:' || r.number || '%' WHERE o.status='failed'").map(r => `RESEND ${r.number}`), 'HANDBACK'];
  if (s.role === 'OWN') return all(a, "SELECT id FROM staff_tickets WHERE type='owner' AND state IN ('open','pending')").flatMap(x => [`#${x.id} APPROVE`, `#${x.id} REJECT`]);
  const ms = all(a, "SELECT * FROM manifests WHERE state!='departed' ORDER BY locked_at");
  if (s.role === 'TUN') return [...t('date', 'TUN').map(x => `#${x.id} DATE ${tomorrow}`), ...all(a, "SELECT id FROM dispatch_batches WHERE state='review'").flatMap(b => [`${b.id} RELEASE`, `${b.id} 2 REJECT`, `${b.id} 1 FIRST REASON `]),
    ...ms.map(m => `${m.id} LINE 1 BAGS 60`), ...all(a, 'SELECT manifest_id FROM trips WHERE closed_at IS NULL').map(x => `${x.manifest_id} FUEL 15000 ALLOWANCE 3000`)];
  if (s.role === 'KUN') return ['AVAILABLE 1, 2, 3', 'TRUCK 3 LOADERS 1, 2', 'TRUCK 3 ORDERS 1', 'LOCK'];
  if (s.role === 'LOD') return ['NEXT', 'MISMATCH 60', 'BACK', 'CONFIRM'];
  if (s.role === 'MUS') return [...ms.flatMap(m => [`${m.id} STATUS`, `${m.id} DRIVER 1 TRUCK ${m.vehicle}`, `${m.id} V${m.version} CONFIRM DEPARTURE`]),
    ...all(a, 'SELECT manifest_id FROM trips WHERE closed_at IS NULL').flatMap(x => [`${x.manifest_id} RETURN 1 DELIVERED`, `${x.manifest_id} RETURN 1 FAILED REASON shop closed`, `${x.manifest_id} RETURN 1 PART 30 REASON short of cash DAMAGED 2`])];
  return [];
}

function state(a: App, wa: string): Row {
  const now = a.clock.now();
  const chat: Row[] = [...all(a, 'SELECT ord, at, type, text, transcript FROM messages WHERE from_wa=?', wa).map(m => ({ ...m, dir: 'in' }) as Row),
    ...all(a, 'SELECT ord, at, kind, body, buttons, actor, status, template, doc, fail_action FROM outbox WHERE to_wa=?', wa).map(m => ({ ...m, buttons: P(m.buttons), dir: 'out' }) as Row)].sort((x, y) => x.ord - y.ord).slice(-120);
  const unread = Object.fromEntries(all(a, 'SELECT to_wa, COUNT(*) n FROM outbox GROUP BY to_wa').map(r => [r.to_wa, r.n]));
  const convs = all(a, 'SELECT c.wa_id, c.handoff_state, c.customer_code, k.name FROM conversations c LEFT JOIN customers k ON k.code=c.customer_code ORDER BY c.id DESC');
  return {
    clock: { date: lagosDate(now), time: lagosHM(now), day: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(lagosDate(now) + 'T00:00:00Z').getUTCDay()], staffed: staffed(now) },
    ai: { name: a.ai.name, model: a.ai.model }, flags: a.flags, hints: hints(a, wa), chat, unread,
    staff: all(a, "SELECT role, name, wa_id FROM staff WHERE role!='DRV' ORDER BY id"), conversations: convs,
    customers: all(a, 'SELECT code, name, wa_id, zone_id, credit_limit, opening_debt, provisional FROM customers ORDER BY provisional DESC, code LIMIT 40'),
    orders: all(a, 'SELECT o.*, c.name customer FROM orders o JOIN customers c ON c.code=o.customer_code ORDER BY o.created_at DESC, o.id DESC LIMIT 60'),
    tickets: all(a, 'SELECT id, type, reason, order_id, assignee_role, state, created_at, sent_at, answered_by, answer, reminders, escalated_at FROM staff_tickets ORDER BY id DESC LIMIT 60'),
    batches: all(a, 'SELECT * FROM dispatch_batches ORDER BY created_at DESC LIMIT 10').map(b => ({ ...b, lines: all(a, 'SELECT l.*, o.bags, o.zone_id, o.customer_code FROM batch_lines l JOIN orders o ON o.id=l.order_id WHERE batch_id=? ORDER BY n', b.id) })),
    manifests: all(a, 'SELECT * FROM manifests ORDER BY locked_at DESC LIMIT 10').map(m => ({ ...m, lines: all(a, 'SELECT * FROM manifest_lines WHERE manifest_id=? AND version=? ORDER BY n', m.id, m.version), trip: get(a, 'SELECT * FROM trips WHERE manifest_id=?', m.id) ?? null })),
    sheet: sheet(a).slice(0, 60),
    reconciliation: all(a, 'SELECT * FROM reconciliation ORDER BY id DESC LIMIT 30'), aliases: all(a, 'SELECT * FROM payer_aliases ORDER BY id DESC LIMIT 30'),
    credit_notes: all(a, 'SELECT * FROM credit_notes ORDER BY id DESC LIMIT 30'), months: all(a, 'SELECT month, state FROM month_closes ORDER BY month DESC'),
    unit_costs: all(a, 'SELECT * FROM unit_costs ORDER BY month DESC LIMIT 6'), statements: get(a, 'SELECT COUNT(*) n, SUM(matched_payment IS NOT NULL) matched FROM statement_rows'),
    settings: all(a, 'SELECT key, value, status, approval_version FROM settings ORDER BY status DESC, key').map(s => ({ ...s, value: P(s.value) })),
    zones: all(a, 'SELECT * FROM zones ORDER BY cutoff, name'), zone_requests: all(a, 'SELECT * FROM zone_requests ORDER BY id DESC LIMIT 20'), zone_proposals: all(a, 'SELECT * FROM zone_proposals ORDER BY id DESC LIMIT 10').map(z => ({ ...z, result: P(z.result) })),
    trucks: all(a, 'SELECT * FROM trucks'), integrations: all(a, 'SELECT * FROM integrations'), queued_events: get(a, 'SELECT COUNT(*) n FROM inbound_queue')!.n,
    decisions: all(a, 'SELECT * FROM decision_log ORDER BY id DESC LIMIT 30'), changes: all(a, 'SELECT * FROM change_log ORDER BY id DESC LIMIT 60'),
    failed_sends: all(a, "SELECT id, to_wa, kind, body, fail_action, at FROM outbox WHERE status='failed' ORDER BY id DESC LIMIT 20"),
    offers: all(a, 'SELECT * FROM offers ORDER BY id DESC LIMIT 20'), model_errors: all(a, 'SELECT * FROM model_errors ORDER BY id DESC LIMIT 10'),
    reports: all(a, 'SELECT id, kind, period, summary, at FROM reports ORDER BY id DESC LIMIT 20'),
    steps: all(a, 'SELECT step, note, at FROM step_log ORDER BY id DESC LIMIT 150').reverse(), seen: all(a, 'SELECT DISTINCT step FROM step_log').map(r => r.step),
    metrics: { first_reply_seconds: all(a, 'SELECT wa_id, first_incoming_at, first_reply_at FROM conversations WHERE first_reply_at IS NOT NULL').map(c => ({ wa: c.wa_id, s: Math.round((new Date(c.first_reply_at).getTime() - new Date(c.first_incoming_at).getTime()) / 1000) })),
      handoffs: all(a, "SELECT id, created_at, answered_at FROM staff_tickets WHERE type='handoff'") },
  };
}

const body = (req: http.IncomingMessage): Promise<Row> => new Promise(res => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch { res({}); } }); });
const json = (res: http.ServerResponse, v: any, code = 200) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };

async function api(route: string, b: Row, q: URLSearchParams): Promise<any> {
  const from = app.trace.length;
  const done = (result: any) => ({ result, trace: app.trace.slice(from), tick: tick(app) });
  switch (route) {
    case 'state': return state(app, q.get('wa') ?? 'bisi');
    case 'event': return done(await receive(app, { id: b.id ?? `ui-${Date.now()}-${++evSeq}`, from: String(b.from), type: b.type ?? 'text', text: b.text ?? '', payload: b.payload, transcript: b.transcript, providerId: b.providerId, status: b.status }));
    case 'clock': {
      if (b.set) app.clock.set(lagosAt(String(b.set).slice(0, 10), String(b.set).slice(11, 16)));
      // Step through long jumps so every timer along the way fires in order.
      else if (b.advance) { let left = Number(b.advance); const stepMin = left > 180 ? 30 : 1; while (left > 0) { const s = Math.min(stepMin, left); app.clock.advance(s); left -= s; tick(app); } }
      return done({ ok: true });
    }
    case 'flags': Object.assign(app.flags, b); return done(app.flags);
    case 'ai': app.ai = b.mode === 'claude' ? new ClaudeInterpreter() : new OfflineInterpreter(); return done({ ai: app.ai.name });
    case 'form/order': return done(formOrder(app, { ...b, bags: Number(b.bags) } as any));
    case 'provider': return done(providerPayment(app, { ...b, amount: Number(b.amount) } as any));
    case 'integration': return done(await setIntegration(app, b.name, b.state));
    case 'demo': return done(loadDemoApprovals(app));
    case 'capability': return done(capabilityCheck(app, b as any));
    case 'setting': { // an owner-approved reference value entered by hand
      let v: any = b.value; try { v = JSON.parse(b.value); } catch { /* keep as text */ }
      setSetting(app, b.key, v, b.actor ?? 'console');
      if (b.key === 'truck_capacities' && v && typeof v === 'object') for (const [n, cap] of Object.entries(v)) n === 'all' ? run(app, 'UPDATE trucks SET capacity_bags=?', Number(cap)) : run(app, 'UPDATE trucks SET capacity_bags=? WHERE n=?', Number(cap), Number(n));
      return done({ ok: true });
    }
    case 'customer/credit': run(app, 'UPDATE customers SET credit_limit=? WHERE code=?', Number(b.limit), b.code); changeLog(app, 'customer', b.code, 'credit limit set', { limit: Number(b.limit) }, 'owner (console)'); return done({ ok: true });
    case 'sheet/statement': return done(importStatement(app, String(b.csv ?? '').split(/\r?\n/).filter(l => l.trim()).map(l => { const [date, amount, reference, payer] = l.split(',').map(s => s.trim()); return { date, amount: Number(amount), reference, payer }; })));
    case 'sheet/approve': return done(adaezeApprove(app, b.kind, b));
    case 'sheet/pack': return done(monthPack(app, b.month));
    case 'sheet/month': return done(reviewMonth(app, b.month, !!b.ok));
    case 'sheet/creditnote': return done(reviewCreditNote(app, Number(b.id), !!b.recommend));
    case 'sheet/sensitive': return done(sensitiveRequest(app, b.links ?? {}, b.facts ?? {}));
    case 'zone/propose': return done(proposeZone(app, b));
    case 'scenario': return runScenario(Number(b.n));
    case 'scenarios': return Promise.all(spec.scenarios.map(s => runScenario(s.n)));
    case 'reset': {
      app.db.close();
      for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) fs.rmSync(f, { force: true });
      fs.rmSync(path.join(dataDir, 'receipts'), { recursive: true, force: true });
      const ai = app.ai; app = createApp({ dbPath: dbFile, dataDir }); app.ai = ai;
      return { ok: true };
    }
  }
  return null;
}

const esc = (s: any) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? '/', 'http://localhost');
    if (u.pathname.startsWith('/api/')) {
      const out = await api(u.pathname.slice(5), req.method === 'POST' ? await body(req) : {}, u.searchParams);
      return out == null ? json(res, { error: 'not found' }, 404) : json(res, out);
    }
    if (u.pathname === '/spec.json') return json(res, spec);
    const rc = u.pathname.match(/^\/receipts\/(R-\d+)\.pdf$/);
    if (rc) { const f = path.join(dataDir, 'receipts', rc[1] + '.pdf'); if (fs.existsSync(f)) { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end(fs.readFileSync(f)); } }
    const rp = u.pathname.match(/^\/reports\/(\d+)$/);
    if (rp) { const r = get(app, 'SELECT * FROM reports WHERE id=?', Number(rp[1])); if (r) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(`<!doctype html><meta charset="utf-8"><title>${esc(r.summary)}</title><body style="font:15px/1.5 system-ui;max-width:860px;margin:40px auto;padding:0 20px"><h1 style="font-size:22px">${esc(r.summary)}</h1><p style="color:#666">${esc(r.kind)} · generated ${esc(r.at)}</p><pre style="background:#f5f5f2;padding:16px;border-radius:8px;white-space:pre-wrap">${esc(JSON.stringify(P(r.full), null, 2))}</pre></body>`); } }
    if (u.pathname === '/' || u.pathname === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(fs.readFileSync(path.join(root, 'public', 'index.html'))); }
    res.writeHead(404); res.end('Not found');
  } catch (e: any) { console.error(e); json(res, { error: String(e?.message ?? e) }, 500); }
}).listen(Number(process.env.PORT ?? 4310), '127.0.0.1', () => console.log(`Trust Pure Sim 1 running at http://localhost:${process.env.PORT ?? 4310}  (AI: ${app.ai.name})`));
