# Trust Pure Sim 1: runnable local build

A local TypeScript build of the "Trust Pure Sim 1: algorithm and flowchart" design (algorithm v0.2, Build Brief v2.1). All 14 workflows (A to S, 153 steps) are implemented and every step uses the same ID as the flowchart, so you can watch a message move through the algorithm.

Nothing here talks to a real WhatsApp number, n8n, Supabase, Google Sheets or a PDF service. Those are stood in for locally: a SQLite file is the database, the browser console is WhatsApp for every role, and receipts are written as real PDF files under `data/receipts`.

## Quick start

Needs Node.js 24 or later and Git.

```powershell
git clone https://github.com/oduwoleeyinojuoluwa44/trust-pure-sim.git
```

```powershell
cd trust-pure-sim
```

```powershell
npm install
```

```powershell
npm start
```

Then open http://localhost:4310 and click **Load demo values**.

**Full step-by-step instructions are in [docs/OPERATING.md](docs/OPERATING.md):** setup, a complete order from message to delivery, every staff command, the exceptions to try, Adaeze's accounts work, the timed reports and troubleshooting.

```powershell
npm test
```

35 tests: the ten review walkthroughs, rule-by-rule tests, one test that fails if any step ID on the design page is never reached, and the three simulations.

```powershell
npm run simulate
```

Runs the three simulations on their own: 151 customer messages, a full trading week and a failure storm. The findings and fixes from each round are in [docs/IMPROVEMENTS.md](docs/IMPROVEMENTS.md).

## Using the console

- Left: pick who you are. Each staff member and each customer has their own chat.
- Middle: the chat. Grey chips under it are command templates for that role; click one to fill the box.
- Right: step trace, orders, tickets, dispatch, Adaeze's accounts sheet, owner and setup, the ten walkthroughs, and the Build Brief checklist.
- Top: the simulated Lagos clock. Timed steps (cut-offs, reminders, reports, month close) fire as you move it.
- "Load demo values" fills in bank details, truck capacity and cost inputs with values marked DEMO. Without them the system does what the Brief says: no account details are sent, allocations will not lock, and zone checks return "Incomplete".

### Staff commands

| Who | Command |
|---|---|
| Bisi | `#104 REPLY your wording` · `#105 VERIFY ₦24,000 REF TP2391 PAYER Chika Stores` (or `CASH` in place of `REF …`) · `#104 OWNER note` · `HANDBACK` |
| Tunde | `#106 DATE 2026-12-21` · `D-2411 2, 4 REJECT` · `D-2411 3 FIRST REASON why` · `D-2411 RELEASE` · `M-2411-T03 LINE 2 BAGS 60` · `M-2411-T03 FUEL 15000 ALLOWANCE 3000` |
| Kunle | `AVAILABLE 1, 2, 3` · `TRUCK 3 LOADERS 1, 2` · `TRUCK 3 ORDERS 1, 2` · `LOCK` |
| Loaders | `NEXT` · `MISMATCH 60` · `BACK` · `CONFIRM` |
| Musa | `M-2411-T03 STATUS` · `M-2411-T03 DRIVER 1 TRUCK 3` · `M-2411-T03 V2 CONFIRM DEPARTURE` · `M-2411-T03 RETURN 1 DELIVERED` / `PART 30 REASON …` / `FAILED REASON …` (add `DAMAGED 2`) |
| Owner | `#107 APPROVE` · `#107 REJECT` |
| Adaeze | Works in the Accounts sheet tab, not by WhatsApp |

## The AI reader

By default messages are read by an offline rule-based reader, so the build runs with no API access. The Claude reader (`src/ai.ts`) returns the same interface v1.0 and goes through the same checks (B3, retry B4, failure F1). To use it, sign in with `ant auth login` (or set `ANTHROPIC_API_KEY`), then start with `CLAUDE=1`, or pick "Claude" in the top bar. It uses `claude-opus-5-5` unless `CLAUDE_MODEL` is set. The Claude reader has not been run in this build because no credentials were available.

## Where the design page left a gap

These were filled with a stated assumption. Each needs confirming before the behaviour is treated as approved.

1. **Customers.** The Sales_Aug and Debtors exports were not on the page. Setup builds a SAMPLE list of 196 customers (C001 to C196). The five opening invoices (C014, C062, C118, C155, C188; ₦1,800,000) are as given. Drop the real list in `data/import/customers.csv` (`code,name,phone,zone`) and reset.
2. **Cancellation reasons.** The Brief names eight; the page does not list them. Eight placeholders are in `src/ai.ts`.
3. **Zone maths (Brief §10).** The formulas were not on the page. `zoneMaths` in `src/ops.ts` uses trip cost ÷ margin per bag for break-even, and the same with 20% of price held back for the 20% target.
4. **Owner options A to D** after two negative weeks: worded from checklist row 6C.12 (price, minimum order, route frequency, zones).
5. **Cash rule.** A cash order qualifies for dispatch unpaid and stays Unpaid until Bisi records the cash.
6. **Fleet.** Five trucks assumed (five drivers are given). Loader and driver names are placeholders.
7. **Command wording** beyond the examples on the page (open decision OD11).
8. **Open decisions** OD1, OD2, OD4, OD5, OD6, OD7 and OD12 are built the way the page proposes.

## Layout

- `src/core.ts` database schema, clock, outbox, logs
- `src/ai.ts` interface v1.0, output checks, offline reader, Claude reader
- `src/flow.ts` workflows A, B, C, H, P, D, O and F1/F2
- `src/ops.ts` workflows Q, L, G, M, Z, F3 to F7 and the scheduler
- `src/seed.ts` workflow S and demo values
- `src/scenarios.ts` the ten walkthroughs
- `src/spec.json` the step table, checklist and walkthroughs extracted from the design page
- `src/server.ts`, `public/index.html` the console
