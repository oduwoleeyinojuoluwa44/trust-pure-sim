// Workflows Q (dispatch queue), L (loading checklist), G (gate, departure, returns), M (accounts and month close),
// Z (zones and reports), F3 to F7 (integration failure and recovery) and the scheduler that fires timed steps.
import type { App, Row } from './core.ts';
import { all, get, run, iso, J, P, naira, step, send, changeLog, staffWa, setting, staffed, staffedMinutesBetween, lagosDate, lagosHM, lagosAt, addDays, dowOf, isWorkingDay, nextWorkingDay, ddmm } from './core.ts';
import { receive, ownerRequest, deliverTicket, upsertAccounts, recordPayment, customerDebt, balanceDue } from './flow.ts';

const nums = (s: string): number[] => (s.match(/\d+/g) ?? []).map(Number);
const custName = (app: App, code: string) => get(app, 'SELECT name FROM customers WHERE code=?', code)?.name ?? code;
const zoneName = (app: App, id: string) => get(app, 'SELECT name FROM zones WHERE id=?', id)?.name ?? id;
const openBags = (o: Row) => o.bags - o.delivered_bags;

/** H10 hands these roles here: Tunde, Kunle, loaders and Musa. Returns null when nothing matched. */
export function staffOps(app: App, staff: Row, text: string): Row | null {
  const say = (body: string) => { send(app, staff.wa_id, body, { kind: 'system' }); return { reply: body }; };
  const T = text.trim(), U = T.toUpperCase();
  const mm = U.match(/^(M-\d{4}-T\d+(?:-\d+)?)\s+(.*)$/);
  if (staff.role === 'TUN') {
    const b = U.match(/^(D-\d{4}B?)\s+(.*)$/);
    if (b) return tundeBatch(app, staff, b[1], b[2], T, say);
    if (mm && /\bFUEL\b/.test(mm[2])) return tripInputs(app, staff, mm[1], mm[2], say);
    if (mm && /^(LINE|REMOVE)\b/.test(mm[2])) return editManifest(app, staff, mm[1], mm[2], say);
    return null;
  }
  if (staff.role === 'KUN') {
    if (mm && /^(LINE|REMOVE)\b/.test(mm[2])) return editManifest(app, staff, mm[1], mm[2], say);
    return kunle(app, staff, U, say);
  }
  if (staff.role === 'LOD') return loader(app, staff, U, say);
  if (staff.role === 'MUS' && mm) return musa(app, staff, mm[1], mm[2], T, say);
  return null;
}

// ------------------------------------------------------------------ Q: dispatch queue
export function cutoff(app: App, date: string, hm: string): Row {
  step(app, 'Q1', `${date} ${hm}`);
  const zones = all(app, 'SELECT id FROM zones WHERE active=1 AND cutoff=?', hm).map(z => z.id);
  if (!zones.length) return { none: true };
  step(app, 'Q2');
  const due = all(app, `SELECT * FROM orders o WHERE state='Confirmed' AND zone_id IN (${zones.map(() => '?').join(',')}) AND dispatch_date IS NOT NULL AND dispatch_date<=?
    AND NOT EXISTS (SELECT 1 FROM batch_lines l JOIN dispatch_batches b ON b.id=l.batch_id WHERE l.order_id=o.id AND b.date=? AND l.status IN ('listed','released'))
    AND NOT EXISTS (SELECT 1 FROM manifest_lines ml JOIN manifests m ON m.id=ml.manifest_id AND m.version=ml.version WHERE ml.order_id=o.id AND m.state IN ('locked','complete'))`, ...zones, date, date);
  const priorSix = lagosAt(addDays(date, -1), '18:00').toISOString();
  const eligible: Row[] = [];
  for (const o of due) {
    const why = o.created_at > priorSix ? 'received after the 6pm cut-off' : o.credit_state === 'pending owner' && o.payment_status !== 'Paid' && o.payment_path === 'credit' ? 'credit approval pending'
      : !(o.payment_status === 'Paid' || o.payment_path === 'cash' || o.credit_ok) ? 'payment not verified' : '';
    if (!why) { eligible.push(o); if (o.hold_reason) run(app, 'UPDATE orders SET hold_reason=NULL WHERE id=?', o.id); continue; }
    // A hold never blocks the rest. The order keeps its ID, received time and promise, and is carried forward.
    if (o.hold_reason !== why) { run(app, 'UPDATE orders SET hold_reason=? WHERE id=?', why, o.id); changeLog(app, 'order', o.id, 'held at cut-off', { date, why }, 'SYS'); }
  }
  step(app, 'Q3');
  eligible.sort((a, b) => a.received_at.localeCompare(b.received_at) || a.id.localeCompare(b.id));
  const id = `D-${ddmm(date)}${hm === '06:30' ? '' : 'B'}`;
  if (!eligible.length || get(app, 'SELECT 1 FROM dispatch_batches WHERE id=?', id)) return { batch: null, held: due.length - eligible.length };
  run(app, 'INSERT INTO dispatch_batches(id, date, grp, created_at) VALUES (?,?,?,?)', id, date, hm, iso(app));
  eligible.forEach((o, i) => run(app, 'INSERT INTO batch_lines(batch_id, n, order_id) VALUES (?,?,?)', id, i + 1, o.id));
  send(app, staffWa(app, 'TUN'), batchText(app, id) + `\nReply: ${id} 2, 4 REJECT to move orders to the next day, ${id} 3 FIRST REASON why to put one first, then ${id} RELEASE.`, { key: `batch:${id}`, kind: 'batch', critical: true });
  return { batch: id, listed: eligible.length, held: due.length - eligible.length };
}

function batchText(app: App, id: string): string {
  const b = get(app, 'SELECT * FROM dispatch_batches WHERE id=?', id)!;
  const lines = all(app, 'SELECT l.*, o.customer_code, o.zone_id, o.bags, o.delivered_bags, o.received_at, o.priority_override FROM batch_lines l JOIN orders o ON o.id=l.order_id WHERE batch_id=? ORDER BY n', id);
  return [`${id} v${b.version} dispatch list for ${b.date} (first come, first served):`,
    ...lines.map(l => `${l.n}. ${l.order_id} ${custName(app, l.customer_code)}, ${zoneName(app, l.zone_id)}, ${openBags(l)} bags, received ${lagosDate(new Date(l.received_at))} ${lagosHM(new Date(l.received_at))}` +
      (l.status === 'rejected' ? ' [moved to next day]' : '') + (l.priority_override ? ` [first: ${l.priority_override}]` : '') + (l.truck ? ` [truck ${l.truck}]` : ''))].join('\n');
}

function tundeBatch(app: App, staff: Row, id: string, cmd: string, raw: string, say: (b: string) => Row): Row {
  step(app, 'Q4');
  const b = get(app, 'SELECT * FROM dispatch_batches WHERE id=?', id);
  if (!b || b.date !== lagosDate(app.clock.now())) return say(`${id} is not today's list.`);
  if (b.state !== 'review') return say(`${id} was already released.`);
  if (/\bREJECT\b/.test(cmd)) {
    step(app, 'Q5');
    const next = nextWorkingDay(b.date);
    for (const n of nums(cmd)) {
      const l = get(app, "SELECT * FROM batch_lines WHERE batch_id=? AND n=? AND status='listed'", id, n); if (!l) continue;
      run(app, "UPDATE batch_lines SET status='rejected' WHERE batch_id=? AND n=?", id, n);
      run(app, 'UPDATE orders SET dispatch_date=?, hold_reason=? WHERE id=?', next, 'moved to next day by Tunde', l.order_id);
      changeLog(app, 'order', l.order_id, 'moved to next day', { batch: id, to: next, kept: 'order ID, received time, promise date' }, staff.name);
    }
    return say(batchText(app, id));
  }
  if (/\bFIRST\b/.test(cmd)) {
    step(app, 'Q6');
    const reason = raw.match(/\bREASON\s+(.+)$/i)?.[1];
    if (!reason) return say('An override needs a reason: ' + id + ' 3 FIRST REASON why.');
    const l = get(app, "SELECT * FROM batch_lines WHERE batch_id=? AND n=? AND status='listed'", id, nums(cmd)[0]);
    if (!l) return say('No such line on today\'s list.');
    run(app, 'UPDATE orders SET priority_override=? WHERE id=?', reason, l.order_id);
    changeLog(app, 'order', l.order_id, 'priority override', { batch: id, reason }, staff.name);
    return say(batchText(app, id));
  }
  if (/\bRELEASE\b/.test(cmd)) {
    step(app, 'Q7');
    run(app, "UPDATE batch_lines SET status='released' WHERE batch_id=? AND status='listed'", id);
    run(app, "UPDATE dispatch_batches SET state='released' WHERE id=?", id);
    const trucks = all(app, 'SELECT * FROM trucks ORDER BY n').map(t => `truck ${t.n} (${t.capacity_bags ?? 'capacity not set'})`).join(', ');
    send(app, staffWa(app, 'KUN'), `${batchText(app, id)}\nReleased by Tunde. Trucks: ${trucks}.\nReply: AVAILABLE 1, 2, 3 then TRUCK 3 LOADERS 1, 2 then TRUCK 3 ORDERS 1, 2 then LOCK.`, { key: `release:${id}`, kind: 'batch', critical: true });
    return say(`${id} released to Kunle.`);
  }
  return say(`Use ${id} 2, 4 REJECT, ${id} 3 FIRST REASON why, or ${id} RELEASE.`);
}

// ------------------------------------------------------------------ L: loading checklist
function kunle(app: App, staff: Row, U: string, say: (b: string) => Row): Row | null {
  const b = get(app, "SELECT * FROM dispatch_batches WHERE state='released' ORDER BY created_at LIMIT 1");
  const a = U.match(/^AVAILABLE\b(.*)$/), tl = U.match(/^TRUCK\s+(\d+)\s+LOADERS\b(.*)$/), to = U.match(/^TRUCK\s+(\d+)\s+ORDERS\b(.*)$/);
  if (!a && !tl && !to && U !== 'LOCK') return null;
  if (!b) return say('No released list is waiting for allocation.');
  if (a) {
    step(app, 'L1');
    const ok = nums(a[1]).filter(n => get(app, "SELECT 1 FROM staff WHERE role='LOD' AND n=? AND active=1", n));
    run(app, 'UPDATE dispatch_batches SET available=? WHERE id=?', J(ok), b.id);
    return say(`Available loaders: ${ok.join(', ') || 'none'}.`);
  }
  if (tl) {
    step(app, 'L2');
    const truck = Number(tl[1]); const avail: number[] = P(b.available) ?? [];
    if (!get(app, 'SELECT 1 FROM trucks WHERE n=?', truck)) return say(`There is no truck ${truck}.`);
    const bad = nums(tl[2]).filter(n => !avail.includes(n));
    if (bad.length) return say(`Loader ${bad.join(', ')} is not marked available.`);
    for (const n of nums(tl[2])) run(app, 'INSERT INTO truck_loaders(batch_id, truck, loader) VALUES (?,?,?) ON CONFLICT(batch_id, loader) DO UPDATE SET truck=excluded.truck', b.id, truck, n);
    return say(`Truck ${truck}: loaders ${all(app, 'SELECT loader FROM truck_loaders WHERE batch_id=? AND truck=?', b.id, truck).map(r => r.loader).join(', ')}.`);
  }
  if (to) {
    step(app, 'L3');
    const truck = Number(to[1]);
    if (!get(app, 'SELECT 1 FROM trucks WHERE n=?', truck)) return say(`There is no truck ${truck}.`);
    for (const n of nums(to[2])) run(app, "UPDATE batch_lines SET truck=? WHERE batch_id=? AND n=? AND status='released'", truck, b.id, n);
    return say(batchText(app, b.id));
  }
  // LOCK
  step(app, 'L4');
  const lines = all(app, "SELECT l.*, o.zone_id, o.bags, o.delivered_bags, o.received_at, o.priority_override FROM batch_lines l JOIN orders o ON o.id=l.order_id WHERE batch_id=? AND status='released' ORDER BY n", b.id);
  const errors: string[] = [];
  const un = lines.filter(l => !l.truck); if (un.length) errors.push(`not allocated: line ${un.map(l => l.n).join(', ')}`);
  const trucks = [...new Set(lines.filter(l => l.truck).map(l => l.truck))];
  for (const t of trucks) {
    const ls = lines.filter(l => l.truck === t); const cap = get(app, 'SELECT capacity_bags c FROM trucks WHERE n=?', t)?.c;
    const zones = [...new Set(ls.map(l => l.zone_id))]; const bags = ls.reduce((s, l) => s + openBags(l), 0);
    if (cap == null) errors.push(`truck ${t}: capacity is not set, so it cannot be checked (it is never assumed)`);
    else if (bags > cap) errors.push(`truck ${t}: ${bags} bags is over its ${cap}-bag capacity`);
    if (zones.length > 1) errors.push(`truck ${t}: one trip serves one zone, but it has ${zones.map(z => zoneName(app, z)).join(' and ')}`);
    if (!get(app, 'SELECT 1 FROM truck_loaders WHERE batch_id=? AND truck=?', b.id, t)) errors.push(`truck ${t}: no loader assigned`);
  }
  if (errors.length) return say('Allocation needs fixing before it can lock:\n- ' + errors.join('\n- '));
  step(app, 'L5');
  const made: string[] = [];
  for (const t of trucks) {
    const ls = lines.filter(l => l.truck === t).sort((x, y) => (y.priority_override ? 1 : 0) - (x.priority_override ? 1 : 0) || x.received_at.localeCompare(y.received_at) || x.order_id.localeCompare(y.order_id));
    let id = `M-${ddmm(b.date)}-T${String(t).padStart(2, '0')}`; let k = 2; const base = id;
    while (get(app, 'SELECT 1 FROM manifests WHERE id=?', id)) id = `${base}-${k++}`;
    run(app, 'INSERT INTO manifests(id, batch_id, truck, vehicle, zone_id, locked_at) VALUES (?,?,?,?,?,?)', id, b.id, t, t, ls[0].zone_id, iso(app));
    ls.forEach((l, i) => run(app, "INSERT INTO manifest_lines(manifest_id, version, n, order_id, sku, bags) VALUES (?,1,?,?,'SACHET',?)", id, i + 1, l.order_id, openBags(l)));
    made.push(id);
    const body = checklist(app, id);
    for (const to of [staffWa(app, 'TUN'), staffWa(app, 'KUN'), ...loadersOf(app, id)]) send(app, to, body + (to.startsWith('loader') ? '\nCount each line, then reply NEXT (matches), MISMATCH 60 (your count), BACK, and CONFIRM at the end.' : ''), { key: `manifest:${id}:1:${to}`, kind: 'manifest', critical: true });
  }
  run(app, "UPDATE dispatch_batches SET state='locked' WHERE id=?", b.id);
  return say(`Locked: ${made.join(', ')} (version 1).`);
}

const loadersOf = (app: App, mid: string): string[] => { const m = get(app, 'SELECT * FROM manifests WHERE id=?', mid)!; return all(app, "SELECT s.wa_id FROM truck_loaders t JOIN staff s ON s.role='LOD' AND s.n=t.loader WHERE t.batch_id=? AND t.truck=?", m.batch_id, m.truck).map(r => r.wa_id); };
const currentLines = (app: App, m: Row): Row[] => all(app, 'SELECT * FROM manifest_lines WHERE manifest_id=? AND version=? ORDER BY n', m.id, m.version);

function checklist(app: App, mid: string): string {
  const m = get(app, 'SELECT * FROM manifests WHERE id=?', mid)!;
  const ls = currentLines(app, m);
  const done = ls.filter(l => l.checked_at);
  return [`${m.id} v${m.version}: truck ${m.vehicle}, ${zoneName(app, m.zone_id)}, ${done.length}/${ls.length} lines, ${done.reduce((s, l) => s + l.bags, 0)}/${ls.reduce((s, l) => s + l.bags, 0)} bags checked`,
    ...ls.map(l => `${l.checked_at ? '[x]' : '[ ]'} ${l.n}. ${l.order_id} ${custName(app, get(app, 'SELECT customer_code c FROM orders WHERE id=?', l.order_id)!.c)}: ${l.bags} bags${l.mismatch ? ' (count reported: ' + l.mismatch + ')' : ''}`)].join('\n');
}

function loader(app: App, staff: Row, U: string, say: (b: string) => Row): Row | null {
  if (!/^(NEXT|BACK|CONFIRM|MISMATCH\b.*)$/.test(U)) return null;
  const m = get(app, "SELECT m.* FROM manifests m JOIN truck_loaders t ON t.batch_id=m.batch_id AND t.truck=m.truck WHERE t.loader=? AND m.state IN ('locked','complete') ORDER BY m.locked_at DESC LIMIT 1", staff.n);
  if (!m) return say('You have no manifest to load right now.');
  const ls = currentLines(app, m);
  const cur = ls.find(l => !l.checked_at);
  const lineText = (l: Row) => `${m.id} v${m.version} line ${l.n} of ${ls.length}: ${l.order_id}, sachet bags × ${l.bags}. Count them, then NEXT or MISMATCH your-count.`;
  if (U === 'CONFIRM') {
    step(app, 'L10');
    if (cur) return say(`${ls.filter(l => !l.checked_at).length} line(s) still to check.\n` + lineText(cur));
    run(app, "UPDATE manifests SET state='complete' WHERE id=?", m.id);
    gateNotice(app, m.id);
    return say(`${m.id} v${m.version} is complete and with Musa at the gate.`);
  }
  step(app, 'L6');
  if (U === 'BACK') { const prev = [...ls].reverse().find(l => l.checked_at); return say(prev ? `Line ${prev.n} was checked: ${prev.order_id}, ${prev.bags} bags.` + (cur ? '\n' + lineText(cur) : '') : (cur ? lineText(cur) : 'Nothing to go back to.')); }
  if (!cur) return say('Every line is checked. Reply CONFIRM.');
  step(app, 'L7');
  if (U.startsWith('MISMATCH')) {
    const counted = nums(U)[0];
    newVersion(app, m, [cur.n], staff.name, `loader counted ${counted ?? '?'} against ${cur.bags}`, l => { if (l.n === cur.n) l.mismatch = String(counted ?? '?'); });
    return say(`Reported. ${m.id} is now v${m.version + 1}; Tunde and Kunle will fix line ${cur.n}.`);
  }
  step(app, 'L8');
  // Saved once per line and version; a retry cannot tick it twice.
  const done = run(app, 'UPDATE manifest_lines SET checked_by=?, checked_at=?, mismatch=NULL WHERE manifest_id=? AND version=? AND n=? AND checked_at IS NULL', staff.name, iso(app), m.id, m.version, cur.n);
  if (Number(done.changes) === 1) {
    const after = currentLines(app, m);
    send(app, staffWa(app, 'MUS'), `${m.id} v${m.version}: line ${cur.n} checked by ${staff.name}. ${after.filter(l => l.checked_at).length}/${after.length} lines, ${after.filter(l => l.checked_at).reduce((s, l) => s + l.bags, 0)}/${after.reduce((s, l) => s + l.bags, 0)} bags.`, { key: `check:${m.id}:${m.version}:${cur.n}`, kind: 'progress' });
  }
  const nxt = currentLines(app, m).find(l => !l.checked_at);
  return say(nxt ? lineText(nxt) : `All ${ls.length} lines checked. Reply CONFIRM.`);
}

/** L9: any change after lock makes a new version. Unchanged lines keep their checks; affected ones are reset. */
function newVersion(app: App, m: Row, affected: number[], actor: string, why: string, mutate: (l: Row) => void, drop: number[] = []): number {
  step(app, 'L9');
  const v = m.version + 1;
  for (const l of currentLines(app, m)) {
    if (drop.includes(l.n)) continue;
    const hit = affected.includes(l.n);
    const c = { ...l }; mutate(c);
    run(app, 'INSERT INTO manifest_lines(manifest_id, version, n, order_id, sku, bags, checked_by, checked_at, mismatch) VALUES (?,?,?,?,?,?,?,?,?)', m.id, v, c.n, c.order_id, c.sku, c.bags, hit ? null : c.checked_by, hit ? null : c.checked_at, c.mismatch ?? null);
  }
  run(app, "UPDATE manifests SET version=?, state='locked' WHERE id=?", v, m.id);
  changeLog(app, 'manifest', m.id, `new version ${v}`, { why, lines_reset: affected, removed: drop }, actor);
  const body = `CHANGE: ${m.id} is now v${v} (${why}). Line ${[...affected, ...drop].join(', ')} must be rechecked; v${m.version} can no longer be released.\n` + checklist(app, m.id);
  for (const to of [staffWa(app, 'TUN'), staffWa(app, 'KUN'), staffWa(app, 'MUS'), ...loadersOf(app, m.id)]) send(app, to, body, { key: `manifest:${m.id}:${v}:${to}`, kind: 'manifest', critical: true });
  return v;
}

function editManifest(app: App, staff: Row, mid: string, cmd: string, say: (b: string) => Row): Row {
  const m = get(app, 'SELECT * FROM manifests WHERE id=?', mid);
  if (!m) return say(`No manifest ${mid}.`);
  if (m.state === 'departed') return say(`${mid} has already left.`);
  const e = cmd.match(/^LINE\s+(\d+)\s+BAGS\s+(\d+)/), r = cmd.match(/^REMOVE\s+(\d+)/);
  const n = Number((e ?? r)?.[1]); const line = currentLines(app, m).find(l => l.n === n);
  if (!line) return say(`${mid} has no line ${n}. Use ${mid} LINE 2 BAGS 60 or ${mid} REMOVE 2.`);
  if (e) {
    const bags = Number(e[2]); if (bags <= 0) return say('Bags must be above 0.');
    const cap = get(app, 'SELECT capacity_bags c FROM trucks WHERE n=?', m.vehicle)?.c, load = currentLines(app, m).reduce((s, l) => s + l.bags, 0) - line.bags + bags;
    if (cap != null && load > cap) return say(`That would put ${load} bags on truck ${m.vehicle}, which carries ${cap}. Nothing was changed.`);
    const o = get(app, 'SELECT * FROM orders WHERE id=?', line.order_id)!;
    const item = get(app, 'SELECT * FROM order_items WHERE order_id=? LIMIT 1', o.id)!;
    const newBags = o.delivered_bags + bags, newTotal = o.total + (bags - line.bags) * item.price;
    const paid = get(app, 'SELECT COALESCE(SUM(amount),0) s FROM payments WHERE order_id=?', o.id)!.s;
    run(app, 'UPDATE orders SET bags=?, total=?, payment_status=? WHERE id=?', newBags, newTotal, paid >= newTotal ? 'Paid' : paid > 0 ? 'Part-paid' : 'Unpaid', o.id);
    run(app, 'UPDATE order_items SET qty=? WHERE id=?', newBags, item.id);
    changeLog(app, 'order', o.id, 'quantity changed after manifest lock', { from: line.bags, to: bags, total: newTotal }, staff.name);
    upsertAccounts(app, o.id);
    const v = newVersion(app, m, [n], staff.name, `line ${n} changed from ${line.bags} to ${bags} bags`, l => { if (l.n === n) { l.bags = bags; l.mismatch = null; } });
    if (bags > line.bags) balanceDue(app, o.id, 'changed at loading');
    return say(`${mid} is now v${v}.`);
  }
  run(app, 'UPDATE orders SET dispatch_date=?, hold_reason=? WHERE id=?', nextWorkingDay(lagosDate(app.clock.now())), 'removed from manifest', line.order_id);
  run(app, "UPDATE batch_lines SET status='rejected', truck=NULL WHERE batch_id=? AND order_id=?", m.batch_id, line.order_id);
  const v = newVersion(app, m, [], staff.name, `line ${n} removed`, () => {}, [n]);
  return say(`${mid} is now v${v}.`);
}

// ------------------------------------------------------------------ G: gate, departure and returns
function gateNotice(app: App, mid: string): void {
  step(app, 'G1');
  const drivers = all(app, "SELECT n, name FROM staff WHERE role='DRV' AND active=1 ORDER BY n").map(d => `${d.n}. ${d.name}`).join(', ');
  const m = get(app, 'SELECT * FROM manifests WHERE id=?', mid)!;
  send(app, staffWa(app, 'MUS'), `${checklist(app, mid)}\nDrivers: ${drivers}\nReply: ${mid} DRIVER 1 TRUCK ${m.vehicle}, then when the truck has left: ${mid} V${m.version} CONFIRM DEPARTURE`, { key: `gate:${mid}:${m.version}:${iso(app)}`, kind: 'manifest', critical: true });
}

function gateCheck(app: App, m: Row, quoted: number | null): string {
  step(app, 'G3');
  const ls = currentLines(app, m);
  const why = quoted != null && quoted !== m.version ? `v${quoted} is stale; the current version is v${m.version}`
    : ls.some(l => !l.checked_at) ? `${ls.filter(l => !l.checked_at).length} line(s) are not checked on v${m.version}` : m.state !== 'complete' ? 'the loaders have not confirmed the full list' : '';
  if (why) step(app, 'G3N');
  return why;
}

function musa(app: App, staff: Row, mid: string, cmd: string, raw: string, say: (b: string) => Row): Row | null {
  const m = get(app, 'SELECT * FROM manifests WHERE id=?', mid);
  if (!m) return say(`No manifest ${mid}.`);
  const ver = cmd.match(/\bV(\d+)\b/); const quoted = ver ? Number(ver[1]) : null;
  if (/^STATUS\b/.test(cmd)) { gateNotice(app, mid); return { status: mid }; }
  if (/\bDRIVER\s+\d+/.test(cmd)) {
    step(app, 'G2');
    const d = Number(cmd.match(/\bDRIVER\s+(\d+)/)![1]); const tk = cmd.match(/\bTRUCK\s+(\d+)/); const vehicle = tk ? Number(tk[1]) : m.vehicle;
    const driver = get(app, "SELECT * FROM staff WHERE role='DRV' AND n=? AND active=1", d);
    if (!driver) return say(`There is no driver ${d}.`);
    if (!get(app, 'SELECT 1 FROM trucks WHERE n=?', vehicle)) return say(`There is no truck ${vehicle}.`);
    if (m.state === 'departed') return say(`${mid} has already left.`);
    run(app, 'UPDATE manifests SET driver=?, vehicle=? WHERE id=?', d, vehicle, mid);
    // Reassigning the vehicle never changes the trip zone.
    changeLog(app, 'manifest', mid, 'driver and truck assigned', { driver: driver.name, vehicle, trip_zone: m.zone_id, vehicle_changed: vehicle !== m.vehicle }, staff.name);
    const why = gateCheck(app, m, quoted);
    return say(why ? `Release refused for ${mid}: ${why}. Please recheck with the loaders.` : `${driver.name} on truck ${vehicle} for ${mid} v${m.version} (${zoneName(app, m.zone_id)}). When the truck has left, reply ${mid} V${m.version} CONFIRM DEPARTURE.`);
  }
  if (/CONFIRM\s+DEPARTURE/.test(cmd)) {
    const trip = get(app, 'SELECT * FROM trips WHERE manifest_id=?', mid);
    if (trip) { step(app, 'G4'); step(app, 'G5'); step(app, 'G5D'); return say(`${mid} departure was already recorded at ${lagosHM(new Date(trip.departed_at))}. No second departure or customer notice was sent.`); }
    if (quoted == null) return say(`Please quote the version: ${mid} V${m.version} CONFIRM DEPARTURE.`);
    const why = gateCheck(app, m, quoted) || (m.driver ? '' : (step(app, 'G3N'), 'no driver is assigned'));
    if (why) return say(`Release refused for ${mid}: ${why}. Please recheck.`);
    step(app, 'G4'); step(app, 'G5');
    step(app, 'G6');
    const ls = currentLines(app, m);
    app.db.exec('BEGIN');
    try {
      run(app, 'INSERT INTO trips(manifest_id, version, departed_at, driver, vehicle, zone_id) VALUES (?,?,?,?,?,?)', mid, m.version, iso(app), m.driver, m.vehicle, m.zone_id);
      run(app, "UPDATE manifests SET state='departed' WHERE id=?", mid);
      for (const l of ls) run(app, "UPDATE orders SET state='Dispatched', dispatch_count=dispatch_count+1, hold_reason=NULL WHERE id=?", l.order_id);
      app.db.exec('COMMIT');
    } catch (e) { app.db.exec('ROLLBACK'); throw e; }
    step(app, 'G7');
    for (const l of ls) {
      const o = get(app, 'SELECT o.*, c.wa_id FROM orders o JOIN customers c ON c.code=o.customer_code WHERE o.id=?', l.order_id)!;
      if (o.wa_id) send(app, o.wa_id, o.dispatch_count > 1 ? `Your order ${o.id} is on its way again: ${l.bags} bags have left our depot for ${zoneName(app, o.zone_id)} (delivery attempt ${o.dispatch_count}).` : `Your order ${o.id} (${l.bags} bags) has left our depot and is on its way to ${zoneName(app, o.zone_id)}.`, { key: `dispatch:${o.id}:${o.dispatch_count}`, kind: 'departure' });
      upsertAccounts(app, o.id);
    }
    return say(`${mid} v${m.version} departed at ${lagosHM(app.clock.now())}. ${ls.length} customer(s) notified once.`);
  }
  const r = cmd.match(/^RETURN\s+(\d+)\s+(DELIVERED|PART|FAILED)\b(.*)$/);
  if (r) {
    const trip = get(app, 'SELECT * FROM trips WHERE manifest_id=?', mid);
    if (!trip) return say(`${mid} has not departed.`);
    const line = all(app, 'SELECT * FROM manifest_lines WHERE manifest_id=? AND version=? ORDER BY n', mid, trip.version).find(l => l.n === Number(r[1]));
    if (!line) return say(`${mid} has no line ${r[1]}.`);
    if (get(app, 'SELECT 1 FROM returns WHERE manifest_id=? AND order_id=?', mid, line.order_id)) return say(`Line ${line.n} was already recorded.`);
    if (!trip.returned_at) { step(app, 'G7D'); step(app, 'G8'); run(app, 'UPDATE trips SET returned_at=? WHERE manifest_id=?', iso(app), mid); }
    step(app, 'G9');
    const outcome = r[2].toLowerCase();
    const partN = nums(r[3].replace(/DAMAGED\s+\d+/, ''))[0];
    if (outcome === 'part' && !(partN >= 1 && partN < line.bags)) return say(`A part delivery on line ${line.n} must be between 1 and ${line.bags - 1} bags. Use DELIVERED if all ${line.bags} went, or FAILED if none did.`);
    const delivered = outcome === 'delivered' ? line.bags : outcome === 'part' ? partN : 0;
    const damaged = Number(r[3].match(/\bDAMAGED\s+(\d+)/)?.[1] ?? 0);
    const reason = raw.match(/\bREASON\s+(.+?)(?:\s+DAMAGED\b.*)?$/i)?.[1] ?? null;
    if (outcome !== 'delivered' && !reason) return say('A part or failed delivery needs a reason: … REASON shop closed');
    const ret = run(app, 'INSERT INTO returns(manifest_id, order_id, outcome, delivered_bags, returned_bags, damaged_bags, reason, at) VALUES (?,?,?,?,?,?,?,?)', mid, line.order_id, outcome, delivered, line.bags - delivered, damaged, reason, iso(app));
    const o = get(app, 'SELECT * FROM orders WHERE id=?', line.order_id)!;
    if (outcome === 'delivered') {
      step(app, 'G10'); run(app, "UPDATE orders SET state='Delivered', delivered_bags=delivered_bags+? WHERE id=?", delivered, o.id);
      const cashTask = o.payment_status !== 'Paid' && o.payment_path === 'cash' ? get(app, "SELECT id FROM staff_tickets WHERE type='verify' AND order_id=? AND state='open'", o.id) : null;
      if (cashTask) send(app, staffWa(app, 'BIS'), `${o.id} was delivered on a cash order. When the driver hands in the cash, record it on #${cashTask.id}.`, { key: `cashdue:${o.id}`, kind: 'ticket' });
    }
    else {
      step(app, 'G11');
      // A failed delivery is not a sale. What is left goes out again as a new line on the same order.
      run(app, "UPDATE orders SET state='Confirmed', delivered_bags=delivered_bags+?, dispatch_date=?, hold_reason=? WHERE id=?", delivered, nextWorkingDay(lagosDate(app.clock.now())), `re-delivery: ${reason}`, o.id);
      changeLog(app, 'order', o.id, outcome === 'part' ? 'part delivered' : 'delivery failed', { delivered, returned: line.bags - delivered, reason }, staff.name);
    }
    if (damaged > line.bags) return say(`Line ${line.n} carried ${line.bags} bags, so ${damaged} cannot be damaged.`);
    if (damaged > 0) {
      const price = get(app, 'SELECT price FROM order_items WHERE order_id=? LIMIT 1', o.id)!.price;
      run(app, "INSERT OR IGNORE INTO credit_notes(order_id, return_id, kind, bags, value, reason, at) VALUES (?,?, 'credit_note', ?,?,?,?)", o.id, Number(ret.lastInsertRowid), damaged, damaged * price, `damaged on ${mid}`, iso(app));
    }
    upsertAccounts(app, o.id);
    const left = all(app, 'SELECT n FROM manifest_lines WHERE manifest_id=? AND version=? AND order_id NOT IN (SELECT order_id FROM returns WHERE manifest_id=?)', mid, trip.version, mid).length;
    if (!left) send(app, staffWa(app, 'TUN'), `${mid} is back and fully recorded. Please send the trip inputs: ${mid} FUEL 15000 ALLOWANCE 3000`, { key: `tripinputs:${mid}`, kind: 'system' });
    return say(`Line ${line.n} recorded: ${outcome}${outcome !== 'delivered' ? `, ${delivered} delivered, ${line.bags - delivered} returned` : ''}${damaged ? `, ${damaged} damaged (credit note request to Adaeze)` : ''}. ${left} line(s) left.`);
  }
  return null;
}

function tripInputs(app: App, staff: Row, mid: string, cmd: string, say: (b: string) => Row): Row {
  step(app, 'G12');
  const trip = get(app, 'SELECT * FROM trips WHERE manifest_id=?', mid);
  if (!trip) return say(`${mid} has no recorded trip.`);
  const fuel = cmd.match(/\bFUEL\s+([\d,]+)/), al = cmd.match(/\bALLOWANCE\s+([\d,]+)/);
  if (!fuel || !al) return say(`Format: ${mid} FUEL 15000 ALLOWANCE 3000`);
  run(app, 'UPDATE trips SET fuel=?, allowance=?, closed_at=? WHERE manifest_id=?', Number(fuel[1].replace(/,/g, '')), Number(al[1].replace(/,/g, '')), iso(app), mid);
  changeLog(app, 'trip', mid, 'fuel receipt and allowance voucher recorded', { fuel: fuel[1], allowance: al[1] }, staff.name);
  return say(`Trip actuals saved for ${mid}.`);
}

// ------------------------------------------------------------------ M: accounts and month close (Adaeze's sheet)
export function sheet(app: App): Row[] {
  const today = lagosDate(app.clock.now());
  for (const r of all(app, 'SELECT order_id FROM accounts_rows')) upsertAccounts(app, r.order_id); // always the live record
  return all(app, 'SELECT * FROM accounts_rows ORDER BY order_id DESC').map(r => {
    const d = P(r.data);
    // Colour always comes with status text (Blueprint p.8).
    const status = ['Dispatched', 'Delivered'].includes(d.state) ? ['green', d.state === 'Delivered' ? 'Delivered' : 'Departed']
      : d.state === 'Cancelled' ? ['grey', 'Cancelled'] : d.promised_date && d.promised_date < today ? ['red', 'Promise passed'] : ['yellow', 'Waiting'];
    return { ...d, colour: status[0], status_text: status[1], locked: !!get(app, "SELECT 1 FROM month_closes WHERE month=? AND state='locked'", (get(app, 'SELECT created_at FROM orders WHERE id=?', d.order)?.created_at ?? '').slice(0, 7)) };
  });
}

export function importStatement(app: App, rows: { date: string; amount: number; reference: string; payer: string }[]): Row {
  step(app, 'M1');
  let matched = 0;
  for (const r of rows) {
    const p = get(app, 'SELECT id FROM payments WHERE reference=? AND amount=?', String(r.reference).toUpperCase(), r.amount);
    if (p) matched++;
    run(app, 'INSERT INTO statement_rows(date, amount, reference, payer, matched_payment, imported_at) VALUES (?,?,?,?,?,?)', r.date, r.amount, String(r.reference).toUpperCase(), r.payer, p?.id ?? null, iso(app));
  }
  return { imported: rows.length, matched, unmatched: rows.length - matched };
}

/** M2 then M2S: only rows Adaeze approves are written back, once, with a ChangeLog entry. */
export function adaezeApprove(app: App, kind: 'alias' | 'unit_cost' | 'reconciliation', p: Row): Row {
  const who = get(app, "SELECT name FROM staff WHERE role='ADA'")?.name ?? 'Adaeze';
  let result: Row = {};
  if (kind === 'unit_cost') {
    step(app, 'M2');
    if (!(p.cost > 0) || !/^\d{4}-\d{2}$/.test(p.month)) return { error: 'Give a month (YYYY-MM) and a cost above 0.' };
    step(app, 'M2S');
    run(app, 'INSERT INTO unit_costs(month, cost, dated) VALUES (?,?,?) ON CONFLICT(month) DO UPDATE SET cost=excluded.cost, dated=excluded.dated, carried_from=NULL', p.month, p.cost, lagosDate(app.clock.now()));
    changeLog(app, 'unit_cost', p.month, 'approved by Adaeze', { cost: p.cost }, who);
    result = { month: p.month, cost: p.cost };
  } else if (kind === 'alias') {
    step(app, 'M2S');
    const a = get(app, 'SELECT * FROM payer_aliases WHERE id=?', p.id); if (!a) return { error: 'no such alias' };
    if (a.state !== 'flagged') return { error: `already ${a.state}` };
    run(app, 'UPDATE payer_aliases SET state=?, decided_by=?, at=? WHERE id=?', p.approve ? 'approved' : 'rejected', who, iso(app), a.id);
    changeLog(app, 'payer_alias', String(a.id), p.approve ? 'approved' : 'rejected', { customer: a.customer_code, alias: a.alias }, who);
    result = { alias: a.alias, state: p.approve ? 'approved' : 'rejected' };
    if (p.approve) for (const rec of all(app, "SELECT * FROM reconciliation WHERE state='open' AND LOWER(payer)=LOWER(?)", a.alias)) {
      const o = get(app, 'SELECT * FROM orders WHERE id=?', rec.order_id)!;
      const bal = o.total - get(app, 'SELECT COALESCE(SUM(amount),0) s FROM payments WHERE order_id=?', o.id)!.s;
      if (o.customer_code !== a.customer_code || o.state !== 'Confirmed' || rec.amount > bal || rec.amount <= 0 || get(app, 'SELECT 1 FROM payments WHERE reference=?', rec.reference)) continue;
      run(app, "UPDATE reconciliation SET state='resolved', resolution=? WHERE id=?", 'alias approved by ' + who, rec.id);
      result.payment = recordPayment(app, o, { amount: rec.amount, reference: rec.reference, payer: rec.payer, method: 'transfer', confirmer: `${rec.verified_by} (alias approved by ${who})` }, bal);
    }
  } else {
    step(app, 'M2S');
    const rec = get(app, "SELECT * FROM reconciliation WHERE id=? AND state='open'", p.id); if (!rec) return { error: 'not an open item' };
    run(app, "UPDATE reconciliation SET state='resolved', resolution=? WHERE id=?", p.note ?? 'resolved by Adaeze', rec.id);
    changeLog(app, 'reconciliation', String(rec.id), 'resolved', { note: p.note }, who);
    result = { resolved: rec.id };
  }
  step(app, 'M3');
  return result;
}

const workingDayOfMonth = (date: string): number => { let n = 0; for (let d = date.slice(0, 8) + '01'; d <= date; d = addDays(d, 1)) if (isWorkingDay(d)) n++; return isWorkingDay(date) ? n : 0; };

export function monthPack(app: App, month: string): Row {
  step(app, 'M4');
  const inMonth = (col: string) => `SUBSTR(${col},1,7)=?`;
  const delivered = all(app, `SELECT o.zone_id, o.customer_code, SUM(r.delivered_bags) bags, SUM(r.delivered_bags * (SELECT price FROM order_items i WHERE i.order_id=o.id LIMIT 1)) value
    FROM returns r JOIN orders o ON o.id=r.order_id WHERE ${inMonth('r.at')} GROUP BY o.zone_id, o.customer_code`, month);
  const byZone: Row = {}, byCustomer: Row = {};
  for (const d of delivered) { byZone[d.zone_id] = (byZone[d.zone_id] ?? 0) + d.value; byCustomer[d.customer_code] = (byCustomer[d.customer_code] ?? 0) + d.value; }
  const today = app.clock.now().getTime();
  const debts = all(app, 'SELECT code, name, opening_debt FROM customers').map(c => ({ code: c.code, name: c.name, debt: customerDebt(app, c.code), opening: c.opening_debt })).filter(c => c.debt > 0)
    .map(c => ({ ...c, age_days: c.opening > 0 ? Math.round((today - new Date('2026-08-31T00:00:00Z').getTime()) / 86400000) : 0 }));
  const pack = {
    month, sales_by_zone: byZone, sales_by_customer: byCustomer,
    payments_matched: get(app, `SELECT COUNT(*) n, COALESCE(SUM(amount),0) value FROM payments WHERE ${inMonth('at')}`, month),
    payments_unmatched: get(app, `SELECT COUNT(*) n, COALESCE(SUM(amount),0) value FROM reconciliation WHERE state='open' AND ${inMonth('at')}`, month),
    credit_notes: all(app, `SELECT id, order_id, kind, value, state FROM credit_notes WHERE ${inMonth('at')}`, month), debt_ages: debts,
  };
  run(app, "INSERT INTO month_closes(month, state, pack, at) VALUES (?, 'review', ?, ?) ON CONFLICT(month) DO UPDATE SET pack=excluded.pack, at=excluded.at, state=CASE WHEN state='locked' THEN 'locked' ELSE 'review' END", month, J(pack), iso(app));
  return pack;
}

export function reviewMonth(app: App, month: string, ok: boolean): Row {
  step(app, 'M5');
  const mc = get(app, 'SELECT * FROM month_closes WHERE month=?', month);
  if (!mc) return { error: 'no pack for that month yet' };
  if (mc.state === 'locked') return { error: 'that month is locked; reopening needs Adaeze then the owner' };
  if (!ok) return { regenerated: monthPack(app, month) };
  step(app, 'M6');
  run(app, "UPDATE month_closes SET state='locked' WHERE month=?", month);
  const [y, m] = month.split('-').map(Number); const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  run(app, "INSERT OR IGNORE INTO month_closes(month, state, at) VALUES (?, 'open', ?)", next, iso(app));
  changeLog(app, 'month', month, 'locked by Adaeze', { next_open: next }, 'Adaeze');
  step(app, 'M7');
  const pack = P(mc.pack);
  const total = Object.values(pack.sales_by_zone as Row).reduce((s: number, v: any) => s + v, 0);
  const rid = Number(run(app, "INSERT INTO reports(kind, period, summary, full, at) VALUES ('month_close', ?, ?, ?, ?)", month, `Month close ${month}`, mc.pack, iso(app)).lastInsertRowid);
  const body = `Month close ${month} (reviewed and locked by Adaeze)\nDelivered sales: ${naira(total)}\nPayments matched: ${pack.payments_matched.n} (${naira(pack.payments_matched.value)}); unmatched: ${pack.payments_unmatched.n}\nCredit notes: ${pack.credit_notes.length}\nCustomers in debt: ${pack.debt_ages.length}\nFull pack and zone report: /reports/${rid}`;
  send(app, staffWa(app, 'OWN'), body, { key: `monthclose:${month}`, kind: 'report' });
  send(app, staffWa(app, 'OWN'), body, { key: `monthclose-email:${month}`, kind: 'email' });
  return { locked: month, report: rid };
}

/** M8: reopen a month, change bank details or remove a record. Adaeze first, then the owner. Nothing is hard-deleted. */
export function sensitiveRequest(app: App, links: Row, facts: Row): Row {
  step(app, 'M8');
  changeLog(app, 'sensitive', links.action, 'requested through Adaeze', links, 'Adaeze');
  return ownerRequest(app, 'sensitive', { ...facts, reviewed_by: 'Adaeze' }, links, `${links.action}:${links.month ?? links.entity_id ?? iso(app)}`);
}

export function reviewCreditNote(app: App, id: number, recommend: boolean): Row {
  step(app, 'M9');
  const cn = get(app, "SELECT * FROM credit_notes WHERE id=? AND state='adaeze_review'", id);
  if (!cn) return { error: 'not waiting for review' };
  if (!recommend) {
    step(app, 'O4');
    run(app, "UPDATE credit_notes SET state='rejected' WHERE id=?", id);
    run(app, 'INSERT INTO decision_log(kind, subject, decision, by, at) VALUES (?,?,?,?,?)', cn.kind, J(cn), 'rejected at Adaeze review', 'Adaeze', iso(app));
    send(app, staffWa(app, 'BIS'), `Adaeze rejected the ${cn.kind.replace('_', ' ')} on ${cn.order_id}. Please inform the customer.`, { key: `cn-reject:${id}`, kind: 'system' });
    return { rejected: id };
  }
  run(app, "UPDATE credit_notes SET state='owner_review' WHERE id=?", id);
  const o = get(app, 'SELECT * FROM orders WHERE id=?', cn.order_id)!;
  return ownerRequest(app, cn.kind, { order: cn.order_id, customer: custName(app, o.customer_code), bags: cn.bags ?? '', value: naira(cn.value), reason: cn.reason, recommended_by: 'Adaeze' }, { credit_note_id: id, order_id: cn.order_id }, String(id));
}

// ------------------------------------------------------------------ Z: zones and management reports
const latestUnitCost = (app: App) => get(app, 'SELECT * FROM unit_costs ORDER BY month DESC LIMIT 1');

/** Brief §10 sets the formulas; the design page does not reproduce them, so this uses a plain cost-and-margin model to confirm. */
export function zoneMaths(i: { return_km: number; km_per_litre: number; fuel_price: number; allowances: number; salary_allocation: number; other_costs: number; price: number; unit_cost: number; capacity: number; order_size: number }): Row {
  const fuel = (i.return_km / i.km_per_litre) * i.fuel_price;
  const legacyCost = fuel + i.allowances + i.other_costs, fullCost = legacyCost + i.salary_allocation;
  const margin = i.price - i.unit_cost;
  const at = (target: number) => { const per = margin - target * i.price; if (per <= 0) return { attainable: false, note: 'margin per bag is too low for this target' }; const q = Math.ceil(fullCost / per); return { bags: q, sales: q * i.price, equivalent_orders: Math.ceil(q / i.order_size), attainable: q <= i.capacity, note: q <= i.capacity ? 'fits one trip' : `needs more than one ${i.capacity}-bag trip` }; };
  return { fuel_cost: Math.round(fuel), trip_cost_fuel_and_allowance: Math.round(legacyCost), trip_cost_with_salary: Math.round(fullCost), margin_per_bag: margin, break_even: at(0), twenty_percent: at(0.2) };
}

export function proposeZone(app: App, f: Row): Row {
  step(app, 'Z1');
  step(app, 'Z2');
  const uc = latestUnitCost(app);
  const prod = get(app, "SELECT price FROM products WHERE sku='SACHET'")!;
  const pick = (k: string) => f[k] != null && f[k] !== '' ? Number(f[k]) : setting(app, k).status === 'set' ? Number(setting(app, k).value) : null;
  const inputs: Row = { return_km: pick('return_km'), km_per_litre: pick('km_per_litre'), fuel_price: pick('fuel_price'), salary_allocation: pick('salary_allocation'), allowances: pick('allowances'),
    capacity: pick('capacity') ?? get(app, 'SELECT MAX(capacity_bags) c FROM trucks')?.c ?? null, order_size: pick('order_size'), unit_cost: uc?.cost ?? null };
  const missing = Object.entries(inputs).filter(([, v]) => v == null || Number.isNaN(v)).map(([k]) => k.replace(/_/g, ' '));
  if (!f.name) missing.unshift('zone name');
  if (missing.length) {
    step(app, 'Z2N');
    // Never substitute zero for a missing input.
    const r = { result: 'Incomplete', missing };
    run(app, "INSERT INTO zone_proposals(name, inputs, result, state, at) VALUES (?,?,?, 'incomplete', ?)", f.name ?? '', J(inputs), J(r), iso(app));
    return r;
  }
  step(app, 'Z3');
  const result = zoneMaths({ ...(inputs as any), other_costs: Number(f.other_costs ?? 0), price: prod.price });
  const assumptions = { price: prod.price, unit_cost: uc!.cost, unit_cost_dated: uc!.dated, order_size: inputs.order_size, trips: 1, capacity: inputs.capacity };
  const pid = Number(run(app, "INSERT INTO zone_proposals(name, inputs, result, state, at) VALUES (?,?,?, 'owner_review', ?)", f.name, J(inputs), J({ ...result, assumptions }), iso(app)).lastInsertRowid);
  const be = result.break_even, tw = result.twenty_percent;
  const o = ownerRequest(app, 'zone', { zone: f.name, break_even: be.attainable === false && !be.bags ? be.note : `${be.bags} bags, ${naira(be.sales)}, ${be.equivalent_orders} orders (${be.note})`,
    twenty_percent: !tw.bags ? tw.note : `${tw.bags} bags, ${naira(tw.sales)}, ${tw.equivalent_orders} orders (${tw.note})`, trip_cost: naira(result.trip_cost_with_salary), assumptions },
    { proposal_id: pid, zone_id: String(f.name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8), name: f.name, cutoff: f.cutoff ?? '06:30' }, `proposal:${pid}`);
  return { result, assumptions, ...o };
}

export function weeklyZones(app: App, monday: string): Row {
  step(app, 'Z4');
  const from = addDays(monday, -7), to = monday; // previous Monday to Sunday
  const prod = get(app, "SELECT price FROM products WHERE sku='SACHET'")!; const uc = latestUnitCost(app);
  const sal = setting(app, 'salary_allocation');
  const out: Row[] = [];
  for (const z of all(app, 'SELECT * FROM zones WHERE active=1')) {
    const trips = all(app, 'SELECT * FROM trips WHERE zone_id=? AND departed_at>=? AND departed_at<?', z.id, lagosAt(from, '00:00').toISOString(), lagosAt(to, '00:00').toISOString());
    if (!trips.length) continue;
    const bags = trips.reduce((s, t) => s + (get(app, 'SELECT COALESCE(SUM(delivered_bags),0) s FROM returns WHERE manifest_id=?', t.manifest_id)!.s), 0);
    const flags: string[] = [];
    if (!uc) flags.push('unit cost missing');
    if (trips.some(t => t.fuel == null || t.allowance == null)) flags.push('fuel receipt or allowance voucher missing');
    if (sal.status !== 'set') flags.push('salary allocation missing');
    const complete = uc && !trips.some(t => t.fuel == null || t.allowance == null);
    const legacy = complete ? bags * (prod.price - uc.cost) - trips.reduce((s, t) => s + t.fuel + t.allowance, 0) : null;
    const withSalary = legacy != null && sal.status === 'set' ? legacy - Number(sal.value) * trips.length : null;
    if (legacy != null && legacy < 0) flags.push('negative result');
    if (legacy != null && legacy >= 0 && legacy < 0.2 * bags * prod.price) flags.push('below the 20% target');
    const row = { zone: z.id, name: z.name, trips: trips.length, delivered_bags: bags, fuel_plus_allowance_result: legacy ?? 'Incomplete', salary_inclusive_result: withSalary ?? 'Incomplete', flags };
    run(app, 'INSERT INTO zone_results(week_start, zone_id, data) VALUES (?,?,?) ON CONFLICT(week_start, zone_id) DO UPDATE SET data=excluded.data', from, z.id, J(row));
    out.push(row);
  }
  const rid = Number(run(app, "INSERT INTO reports(kind, period, summary, full, at) VALUES ('weekly_zones', ?, ?, ?, ?)", from, `Zone and trip results, week of ${from}`, J(out), iso(app)).lastInsertRowid);
  step(app, 'Z5');
  const notices: string[] = [];
  for (const r of out) {
    const prev = P(get(app, 'SELECT data FROM zone_results WHERE week_start=? AND zone_id=?', addDays(from, -7), r.zone)?.data);
    if (typeof r.fuel_plus_allowance_result === 'number' && r.fuel_plus_allowance_result < 0 && typeof prev?.fuel_plus_allowance_result === 'number' && prev.fuel_plus_allowance_result < 0) {
      ownerRequest(app, 'zone_options', { zone: r.name, this_week: naira(r.fuel_plus_allowance_result), last_week: naira(prev.fuel_plus_allowance_result),
        options: 'A change the price, B set a minimum order, C change route frequency, D stop serving the zone. Reply APPROVE with the letter; nothing changes until you do.' }, { zone_id: r.zone, week: from }, `${r.zone}:${from}`);
    } else if (r.flags.length) notices.push(`${r.name}: ${typeof r.fuel_plus_allowance_result === 'number' ? naira(r.fuel_plus_allowance_result) : 'Incomplete'} (${r.flags.join(', ')})`);
  }
  if (notices.length) { step(app, 'Z6'); send(app, staffWa(app, 'OWN'), `Weekly zone results, week of ${from}:\n${notices.join('\n')}\nFull report: /reports/${rid}`, { key: `zones:${from}`, kind: 'report' }); }
  return { week: from, zones: out, report: rid };
}

export function dailySummary(app: App, date: string): Row {
  step(app, 'Z7');
  const a = lagosAt(date, '00:00').toISOString(), b = lagosAt(addDays(date, 1), '00:00').toISOString();
  const o = get(app, 'SELECT COUNT(*) n, COALESCE(SUM(bags),0) bags FROM orders WHERE created_at>=? AND created_at<?', a, b)!;
  const d = get(app, 'SELECT COALESCE(SUM(r.delivered_bags),0) bags, COALESCE(SUM(r.delivered_bags*(SELECT price FROM order_items i WHERE i.order_id=r.order_id LIMIT 1)),0) v FROM returns r WHERE r.at>=? AND r.at<?', a, b)!;
  const failed = all(app, "SELECT reason, COUNT(*) n FROM returns WHERE outcome!='delivered' AND at>=? AND at<? GROUP BY reason", a, b);
  const cancelled = all(app, "SELECT l.detail FROM change_log l WHERE l.action='cancelled' AND l.at>=? AND l.at<?", a, b).map(r => P(r.detail)?.reason);
  const pay = get(app, 'SELECT COUNT(*) n, COALESCE(SUM(amount),0) v FROM payments WHERE at>=? AND at<?', a, b)!;
  const un = get(app, "SELECT COUNT(*) n FROM reconciliation WHERE state='open'")!.n;
  const debts = all(app, 'SELECT code FROM customers').map(c => customerDebt(app, c.code)).filter(x => x > 0);
  const pend = get(app, "SELECT COUNT(*) n FROM staff_tickets WHERE type='owner' AND state IN ('open','pending')")!.n;
  const full = { date, orders: o, delivered: d, failed, cancelled, payments: pay, unmatched: un, debts: { customers: debts.length, total: debts.reduce((s, x) => s + x, 0) }, pending_decisions: pend };
  const rid = Number(run(app, "INSERT INTO reports(kind, period, summary, full, at) VALUES ('daily', ?, ?, ?, ?)", date, `Daily summary ${date}`, J(full), iso(app)).lastInsertRowid);
  const body = [`Trust Pure daily summary, ${date}`, `Orders: ${o.n} (${o.bags} bags)`, `Delivered sales: ${d.bags} bags, ${naira(d.v)}`,
    `Failed: ${failed.map(f => `${f.n} ${f.reason}`).join('; ') || 'none'}. Cancelled: ${cancelled.join(', ') || 'none'}`, `Payments matched: ${pay.n} (${naira(pay.v)}); unmatched: ${un}`,
    `Aged debts: ${debts.length} customers, ${naira(full.debts.total)}. Decisions waiting: ${pend}`, `Full report: /reports/${rid}`].join('\n');
  send(app, staffWa(app, 'OWN'), body, { key: `daily:${date}`, kind: 'report' });
  return { report: rid, lines: body.split('\n').length };
}

export function weeklyMonitoring(app: App, monday: string): Row {
  step(app, 'Z7');
  const a = lagosAt(addDays(monday, -7), '00:00').toISOString(), b = lagosAt(monday, '00:00').toISOString(), pa = lagosAt(addDays(monday, -14), '00:00').toISOString();
  const cnt = (sql: string, ...p: any[]) => get(app, sql, ...p)!.n;
  const orders = cnt('SELECT COUNT(*) n FROM orders WHERE created_at>=? AND created_at<?', a, b), prev = cnt('SELECT COUNT(*) n FROM orders WHERE created_at>=? AND created_at<?', pa, a);
  const handoffs = cnt("SELECT COUNT(*) n FROM staff_tickets WHERE type='handoff' AND created_at>=? AND created_at<?", a, b);
  const decisions = cnt('SELECT COUNT(*) n FROM decision_log WHERE at>=? AND at<?', a, b), errors = cnt('SELECT COUNT(*) n FROM model_errors WHERE at>=? AND at<?', a, b);
  const sales = get(app, 'SELECT COALESCE(SUM(r.delivered_bags*(SELECT price FROM order_items i WHERE i.order_id=r.order_id LIMIT 1)),0) v FROM returns r WHERE r.at>=? AND r.at<?', a, b)!.v;
  const down = all(app, "SELECT name FROM integrations WHERE state='down'").map(r => r.name);
  const pend = cnt("SELECT COUNT(*) n FROM staff_tickets WHERE type='owner' AND state IN ('open','pending')");
  const full = { week_of: addDays(monday, -7), orders, previous_week_orders: prev, handoffs, decisions, model_errors: errors, delivered_sales: sales, integrations_down: down, pending_decisions: pend };
  const rid = Number(run(app, "INSERT INTO reports(kind, period, summary, full, at) VALUES ('weekly_monitoring', ?, ?, ?, ?)", full.week_of, `Weekly monitoring, week of ${full.week_of}`, J(full), iso(app)).lastInsertRowid);
  const body = [`Trust Pure weekly monitoring, week of ${full.week_of}`, `Activity: ${orders} orders, ${handoffs} handoffs to Bisi`, `Alerts and approvals: ${errors} AI errors, ${decisions} owner decisions`, `Financial: delivered sales ${naira(sales)}`,
    `Movement: orders ${orders - prev >= 0 ? '+' : ''}${orders - prev} against the week before`, `Integrations: ${down.length ? down.join(', ') + ' down' : 'all up'}. Next: ${pend} decision(s) waiting`, `Full report: /reports/${rid}`].join('\n');
  send(app, staffWa(app, 'OWN'), body, { key: `weekly:${monday}`, kind: 'report' });
  return { report: rid };
}

// ------------------------------------------------------------------ F3 to F7: integration failure and recovery
export async function setIntegration(app: App, name: string, state: 'up' | 'down'): Promise<Row> {
  const cur = get(app, 'SELECT * FROM integrations WHERE name=?', name);
  if (!cur) return { error: 'unknown integration' };
  if (state === 'down') {
    if (cur.state === 'down') return { already: 'down' };
    step(app, 'F3');
    run(app, "UPDATE integrations SET state='down', down_since=?, alerted=0, retries=0 WHERE name=?", iso(app), name);
    return { down: name };
  }
  if (cur.state === 'up') return { already: 'up' };
  run(app, "UPDATE integrations SET state='up', down_since=NULL WHERE name=?", name);
  step(app, 'F7');
  // Replay what arrived while we were down through the normal dedupe, so nothing is missed or doubled.
  const queued = all(app, 'SELECT * FROM inbound_queue ORDER BY id');
  run(app, 'DELETE FROM inbound_queue');
  for (const q of queued) await receive(app, P(q.payload));
  if (cur.alerted) for (const role of ['EMM', 'TUN']) send(app, staffWa(app, role), `${name} is back. ${queued.length} queued event(s) were replayed through the duplicate check. Please re-enter anything logged by hand so it can be validated.`, { kind: 'alert' });
  return { up: name, replayed: queued.length };
}

// ------------------------------------------------------------------ scheduler
/** Fires every timed step that has fallen due. Safe to call as often as you like: each job runs once. */
export function tick(app: App): Row {
  const now = app.clock.now(), today = lagosDate(now);
  const fired: string[] = [];
  const once = (key: string, fn: () => void) => { if (get(app, 'SELECT 1 FROM schedule_runs WHERE key=?', key)) return; run(app, 'INSERT INTO schedule_runs(key, at) VALUES (?,?)', key, iso(app)); fn(); fired.push(key); };
  const last = get(app, "SELECT at FROM schedule_runs WHERE key='last_tick'")?.at;
  let d = last ? lagosDate(new Date(last)) : today; if (d < addDays(today, -40)) d = addDays(today, -40);
  for (; d <= today; d = addDays(d, 1)) {
    const due = (hm: string) => lagosAt(d, hm).getTime() <= now.getTime();
    if (isWorkingDay(d)) {
      if (due('06:30')) once(`cutoff:${d}:06:30`, () => cutoff(app, d, '06:30'));
      if (due('07:00')) once(`cutoff:${d}:07:00`, () => cutoff(app, d, '07:00'));
      if (due('16:00')) once(`m1:${d}`, () => send(app, staffWa(app, 'ADA'), `4pm: please import today's bank statement in the accounts sheet and clear the reconciliation queue (${get(app, "SELECT COUNT(*) n FROM reconciliation WHERE state='open'")!.n} open).`, { key: `m1:${d}`, kind: 'system' }));
      if (due('19:00')) once(`daily:${d}`, () => dailySummary(app, d));
      const wd = workingDayOfMonth(d);
      if (wd === 1 && due('08:00')) once(`pack:${d}`, () => { const prev = addDays(d.slice(0, 8) + '01', -1).slice(0, 7); monthPack(app, prev); send(app, staffWa(app, 'ADA'), `The month-close pack for ${prev} is ready for your review in the accounts sheet.`, { key: `pack:${prev}`, kind: 'system' }); });
      if (wd === 3 && due('18:00')) once(`unitcost:${d}`, () => {
        const month = d.slice(0, 7);
        if (!get(app, 'SELECT 1 FROM unit_costs WHERE month=?', month)) {
          step(app, 'M2');
          const prev = latestUnitCost(app);
          // Not updated by working day 3: carry the last cost forward with its date. Never zero.
          if (prev) run(app, 'INSERT INTO unit_costs(month, cost, dated, carried_from) VALUES (?,?,?,?)', month, prev.cost, prev.dated, prev.month);
          send(app, staffWa(app, 'ADA'), prev ? `Unit cost for ${month} was not updated by working day 3, so ${prev.cost} (dated ${prev.dated}) is carried forward.` : `No unit cost is on record for ${month}. Zone results will show Incomplete until one is entered.`, { key: `unitcost:${month}`, kind: 'system' });
        }
      });
    }
    if (dowOf(d) === 1) {
      if (due('07:30')) once(`zones:${d}`, () => weeklyZones(app, d));
      if (due('08:00')) once(`monitor:${d}`, () => weeklyMonitoring(app, d));
    }
  }
  run(app, "INSERT INTO schedule_runs(key, at) VALUES ('last_tick', ?) ON CONFLICT(key) DO UPDATE SET at=excluded.at", iso(app));

  // H4Q → H5: queued tickets go out when staff are in.
  if (staffed(now)) for (const t of all(app, "SELECT * FROM staff_tickets WHERE state='queued'")) { if (t.type === 'handoff') step(app, 'H5'); deliverTicket(app, t); fired.push(`deliver:${t.id}`); }

  // H6R: Bisi's tickets. Remind at 2, 4, 6 and 8 staffed minutes; escalate to the owner at 10.
  for (const t of all(app, "SELECT * FROM staff_tickets WHERE assignee_role='BIS' AND state='open' AND sent_at IS NOT NULL AND remind_from IS NOT NULL")) {
    const mins = staffedMinutesBetween(new Date(t.remind_from > t.sent_at ? t.remind_from : t.sent_at), now); const sentMarks: number[] = P(t.reminders) ?? [];
    const dueMarks = [2, 4, 6, 8].filter(m => mins >= m && !sentMarks.includes(m));
    if (dueMarks.length) {
      step(app, 'H6R');
      const mark = Math.max(...dueMarks);
      send(app, staffWa(app, 'BIS'), `Reminder (${mark} min): #${t.id} is still waiting for you.`, { key: `remind:${t.id}:${mark}`, kind: 'reminder' });
      run(app, 'UPDATE staff_tickets SET reminders=? WHERE id=?', J([...sentMarks, ...dueMarks]), t.id); fired.push(`remind:${t.id}:${mark}`);
    }
    if (mins >= 10 && !t.escalated_at) {
      step(app, 'H6R');
      run(app, 'UPDATE staff_tickets SET escalated_at=? WHERE id=?', iso(app), t.id);
      ownerRequest(app, 'escalation', { ticket: `#${t.id} (${t.type}: ${t.reason})`, waiting_minutes: mins, order: t.order_id ?? '' }, { ticket_id: t.id }, String(t.id)); fired.push(`escalate:${t.id}`);
    }
  }
  // D2W: Tunde has not confirmed a date. Reminder only; no date is ever sent without him.
  for (const t of all(app, "SELECT * FROM staff_tickets WHERE type='date' AND state='open' AND sent_at IS NOT NULL")) {
    const slot = Math.floor(staffedMinutesBetween(new Date(t.sent_at), now) / 30);
    const sentMarks: number[] = P(t.reminders) ?? [];
    if (slot >= 1 && !sentMarks.includes(slot)) {
      step(app, 'D2'); step(app, 'D2W');
      send(app, staffWa(app, 'TUN'), `Reminder: #${t.id} still needs a promise date for ${t.order_id}. Reply #${t.id} DATE YYYY-MM-DD.`, { key: `remind:${t.id}:${slot}`, kind: 'reminder' });
      const o = get(app, 'SELECT o.id, c.wa_id FROM orders o JOIN customers c ON c.code=o.customer_code WHERE o.id=?', t.order_id);
      if (o?.wa_id) send(app, o.wa_id, `Your delivery date for order ${o.id} is still being confirmed by our operations lead. We will send it as soon as he confirms.`, { key: `datepending:${o.id}`, actor: 'AI' });
      run(app, 'UPDATE staff_tickets SET reminders=? WHERE id=?', J([...sentMarks, slot]), t.id); fired.push(`date-remind:${t.id}`);
    }
  }
  // O5: owner decisions. Nothing is applied while pending.
  for (const t of all(app, "SELECT * FROM staff_tickets WHERE type='owner' AND state='open' AND sent_at IS NOT NULL")) {
    const mins = Math.floor((now.getTime() - new Date(t.sent_at).getTime()) / 60000); const sentMarks: number[] = P(t.reminders) ?? [];
    const mark = t.reason === 'credit' || t.reason === 'escalation' ? Math.floor(mins / 15) * 15 : mins >= 48 * 60 ? 48 * 60 : 0;
    if (mark > 0 && !sentMarks.includes(mark)) {
      step(app, 'O5');
      send(app, staffWa(app, 'OWN'), `Reminder: #${t.id} (${t.reason}) is waiting for your decision. Nothing has been applied.`, { key: `remind:${t.id}:${mark}`, kind: 'reminder' });
      run(app, 'UPDATE staff_tickets SET reminders=? WHERE id=?', J([...sentMarks, mark]), t.id); fired.push(`owner-remind:${t.id}`);
    }
    if (!['credit', 'escalation'].includes(t.reason) && mins >= 72 * 60) { step(app, 'O5'); run(app, "UPDATE staff_tickets SET state='pending' WHERE id=?", t.id); fired.push(`owner-pending:${t.id}`); }
  }
  // C6T: a quote with no reply stays open and creates no order.
  for (const q of all(app, "SELECT id FROM quotes WHERE status='open' AND created_at<?", new Date(now.getTime() - 3600000).toISOString())) once(`c6t:${q.id}`, () => step(app, 'C6T'));
  // F4: integrations that are down. Retry, then alert and fall back after 15 staffed minutes.
  for (const i of all(app, "SELECT * FROM integrations WHERE state='down'")) {
    step(app, 'F4');
    if (staffedMinutesBetween(new Date(i.down_since), now) > 15) {
      if (!i.alerted) {
        step(app, 'F5');
        run(app, 'UPDATE integrations SET alerted=1 WHERE name=?', i.name);
        const was = app.flags.whatsappFail; app.flags.whatsappFail = false; // the alert goes by the staff task view or phone
        for (const role of ['EMM', 'TUN']) send(app, staffWa(app, role), `ALERT: ${i.name} has been down for more than 15 staffed minutes. Automation is paused. Manual fallback: Bisi takes orders on the form and checks payments; the gate log is kept by hand and entered on recovery.`, { key: `f5:${i.name}:${i.down_since}:${role}`, kind: 'alert', critical: true });
        app.flags.whatsappFail = was; fired.push(`f5:${i.name}`);
      }
    } else { step(app, 'F3R'); run(app, 'UPDATE integrations SET retries=retries+1 WHERE name=?', i.name); }
  }
  return { at: `${today} ${lagosHM(now)}`, fired };
}
