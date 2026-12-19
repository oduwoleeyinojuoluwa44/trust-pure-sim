// Workflow S (one-time setup) and app construction.
import fs from 'node:fs';
import path from 'node:path';
import type { App, Row } from './core.ts';
import { Clock, open, all, get, run, iso, J, step, setSetting, changeLog } from './core.ts';
import type { Interpreter } from './ai.ts';
import { OfflineInterpreter } from './ai.ts';

export function createApp(o: { dbPath?: string; dataDir?: string | null; ai?: Interpreter } = {}): App {
  const app: App = {
    db: open(o.dbPath ?? ':memory:'), clock: new Clock(), ai: o.ai ?? new OfflineInterpreter(), trace: [], dataDir: o.dataDir ?? null,
    flags: { aiForceInvalid: 0, aiForceError: false, transcriptionFail: false, pdfFail: false, whatsappFail: false, paymentFeed: false },
  };
  setup(app);
  return app;
}

// The real Sales_Aug and Debtors exports were not part of the design page. Until they are dropped into
// data/import/customers.csv (code,name,phone,zone), setup builds a clearly-labelled SAMPLE list of 196 customers.
const FIRST = ['Chika', 'Tolu', 'Bola', 'Ngozi', 'Sade', 'Emeka', 'Kemi', 'Musa', 'Ife', 'Uche', 'Funmi', 'Segun', 'Amaka', 'Dele', 'Yemi', 'Bisi', 'Kola', 'Nkechi', 'Wale', 'Zainab', 'Gbenga', 'Ada', 'Tunde', 'Halima', 'Femi', 'Chidi', 'Ronke', 'Sani'];
const KIND = ['Stores', 'Ventures', 'Provisions', 'Enterprises', 'Mini Mart', 'Canteen', 'Kiosk'];
const ZONES: [string, string, string, string[]][] = [
  ['EPE', 'Epe', '06:30', []], ['POKA', 'Poka', '06:30', []], ['IKOSI', 'Ikosi', '06:30', []], ['IJEBU', 'Ijebu', '06:30', ['Ijebu-Ode']],
  ['IKORODU', 'Ikorodu', '07:00', ['Agbowa']], ['OWUTU', 'Owutu', '07:00', []], ['MILE12', 'Mile 12-Ketu', '07:00', ['Mile 12', 'Ketu', 'Mile12']],
];
const OPENING: [string, number][] = [['C014', 300000], ['C062', 250000], ['C118', 450000], ['C155', 350000], ['C188', 450000]];

export function sampleCustomers(): { code: string; name: string; phone: string; zone: string }[] {
  return Array.from({ length: 196 }, (_, i) => ({
    code: 'C' + String(i + 1).padStart(3, '0'), name: `${FIRST[i % FIRST.length]} ${KIND[Math.floor(i / FIRST.length) % KIND.length]}`,
    phone: '2348030' + String(100001 + i), zone: ZONES[i % ZONES.length][0],
  }));
}

export function setup(app: App): Row {
  if (get(app, 'SELECT 1 FROM customers LIMIT 1')) return { already: true };
  step(app, 'S1');
  const csv = app.dataDir ? path.join(app.dataDir, 'import', 'customers.csv') : null;
  let rows = sampleCustomers(); let source = 'SAMPLE list (replace with the Sales_Aug and Debtors exports)';
  if (csv && fs.existsSync(csv)) {
    rows = fs.readFileSync(csv, 'utf8').split(/\r?\n/).slice(1).filter(Boolean).map(l => { const [code, name, phone, zone] = l.split(',').map(s => s.trim()); return { code, name, phone, zone }; });
    source = csv;
  }
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.code)) continue; seen.add(r.code); // C-codes preserved; no duplicate customers
    run(app, 'INSERT INTO customers(code, name, wa_id, zone_id, created_at) VALUES (?,?,?,?,?)', r.code, r.name, r.phone || null, r.zone || null, iso(app));
  }
  changeLog(app, 'setup', 'S1', 'customers imported', { count: seen.size, source }, 'SYS');
  step(app, 'S2'); // merged payer aliases wait for Adaeze in the accounts sheet (none in the sample list)
  step(app, 'S3');
  for (const [code, amt] of OPENING) run(app, 'UPDATE customers SET opening_debt=? WHERE code=?', amt, code);
  const total = get(app, 'SELECT SUM(opening_debt) s FROM customers')!.s;
  if (total !== 1800000) throw new Error('Opening invoices at 31 August do not add up to ₦1,800,000');
  step(app, 'S4');
  for (const [id, name, cut, aliases] of ZONES) run(app, 'INSERT INTO zones(id, name, active, cutoff, aliases) VALUES (?,?,1,?,?)', id, name, cut, J(aliases));
  run(app, "INSERT INTO products(sku, name, unit, price, active, available) VALUES ('SACHET', 'Sachet water', 'bag of 20 sachets', 400, 1, 1)");
  run(app, "INSERT INTO products(sku, name, unit, price, active, available) VALUES ('BOTTLE', 'Bottled water', 'pack', NULL, 0, 0)"); // kept off (Brief §14)
  const staff: [string, string, string, number | null][] = [['BIS', 'Bisi', 'bisi', null], ['TUN', 'Tunde', 'tunde', null], ['KUN', 'Kunle', 'kunle', null], ['MUS', 'Musa', 'musa', null],
    ['ADA', 'Adaeze', 'adaeze', null], ['OWN', 'Mr Bolaji Adewale', 'owner', null], ['EMM', 'Emmanuel', 'emmanuel', null],
    ...Array.from({ length: 8 }, (_, i) => ['LOD', `Loader ${i + 1}`, `loader${i + 1}`, i + 1] as [string, string, string, number]),
    ...Array.from({ length: 5 }, (_, i) => ['DRV', `Driver ${i + 1}`, `driver${i + 1}`, i + 1] as [string, string, string, number])];
  for (const [role, name, wa, n] of staff) run(app, 'INSERT INTO staff(role, name, wa_id, n) VALUES (?,?,?,?)', role, name, wa, n);
  for (let n = 1; n <= 5; n++) run(app, 'INSERT INTO trucks(n, name, capacity_bags) VALUES (?,?,NULL)', n, `Truck ${n}`);
  for (const name of ['whatsapp', 'database', 'pdf', 'claude']) run(app, 'INSERT INTO integrations(name) VALUES (?)', name);
  setSetting(app, 'list_price', 400, 'setup');
  setSetting(app, 'staff_hours', { days: 'Monday to Saturday', from: '07:00', to: '18:00' }, 'setup');
  setSetting(app, 'cutoffs', { order_cutoff: '18:00 the day before', '06:30': ['Epe', 'Poka', 'Ikosi', 'Ijebu'], '07:00': ['Ikorodu', 'Owutu', 'Mile 12-Ketu'] }, 'setup');
  setSetting(app, 'authorised_charges', [], 'setup');
  setSetting(app, 'provider_secret', 'sim-secret', 'setup');
  // Not supplied yet: recorded as missing, never as zero (Brief §5).
  for (const k of ['negotiation_bands', 'bank_details', 'truck_capacities', 'driver_pay', 'km_per_litre', 'fuel_price', 'salary_allocation', 'allowances', 'order_size', 'zone_distances', 'unit_cost'])
    setSetting(app, k, null, 'setup', 'missing');
  return { customers: seen.size, opening_invoices: total };
}

/** S5: check the WhatsApp setup with dummy messages before committing the multi-item design. */
export function capabilityCheck(app: App, c: { multi_item: boolean; voice: boolean; takeover: boolean; staff_access: boolean }): Row {
  step(app, 'S5');
  const failed = Object.entries(c).filter(([, v]) => !v).map(([k]) => k.replace('_', ' '));
  if (failed.length) {
    step(app, 'S5N');
    const decision = 'Multi-item design not committed. Fallback: typed and voice orders with a single-item menu until the team decides (OD1).';
    run(app, 'INSERT INTO decision_log(kind, subject, decision, by, at) VALUES (?,?,?,?,?)', 'setup', J({ not_supported: failed }), decision, 'setup', iso(app));
    setSetting(app, 'whatsapp_capability', { ...c, mode: 'single-item fallback' }, 'setup');
    return { ready: false, not_supported: failed, decision };
  }
  step(app, 'S6');
  setSetting(app, 'whatsapp_capability', { ...c, mode: 'multi-item' }, 'setup');
  return { ready: true, next: 'Run every §12 test, approvals, idempotency, backups and staff training before go-live.' };
}

/** DEMO values so the build can be exercised end to end. They are not owner-approved and are labelled as such. */
export function loadDemoApprovals(app: App): Row {
  setSetting(app, 'bank_details', { bank: 'DEMO Bank', account_number: '0000000000', account_name: 'Trust Pure Sachet Water Ltd (DEMO)' }, 'DEMO');
  setSetting(app, 'km_per_litre', 6, 'DEMO'); setSetting(app, 'fuel_price', 1100, 'DEMO'); setSetting(app, 'salary_allocation', 9000, 'DEMO');
  setSetting(app, 'allowances', 3000, 'DEMO'); setSetting(app, 'order_size', 50, 'DEMO');
  setSetting(app, 'truck_capacities', { all: 300 }, 'DEMO');
  run(app, 'UPDATE trucks SET capacity_bags=300');
  run(app, "INSERT OR REPLACE INTO unit_costs(month, cost, dated) VALUES (?, 250, ?)", iso(app).slice(0, 7), iso(app).slice(0, 10));
  setSetting(app, 'unit_cost', 250, 'DEMO');
  run(app, "UPDATE customers SET credit_limit=50000 WHERE code='C020'");
  return { demo: true, note: 'Demo values loaded. Replace each with the owner-approved value before any real use.', set: all(app, "SELECT key FROM settings WHERE status='set'").map(r => r.key) };
}
