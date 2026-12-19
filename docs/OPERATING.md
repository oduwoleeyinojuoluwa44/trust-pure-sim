# How to operate Trust Pure Sim 1

This guide takes you from a fresh computer to a full order, start to finish, and then through the exceptions, the accounts work and the timed reports. Follow it in order the first time.

## 1. What you need

- **Node.js 24 or later.** Check with `node -v`. Get it from https://nodejs.org if needed.
- **Git**, to download the code.
- A web browser.

No database, account or internet service is needed. Everything runs on your own computer.

## 2. Install and start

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

Open http://localhost:4310 in your browser. Leave the terminal window open; closing it stops the app. Press `Ctrl + C` in the terminal to stop it yourself.

To use a different port:

```powershell
$env:PORT = "5000"; npm start
```

## 3. The screen

| Area | What it is |
|---|---|
| **Top bar** | The simulated Lagos clock and its buttons, the AI reader choice, failure switches, "Load demo values" and "Reset data". |
| **Left column** | Who you are right now. Click a staff member or a customer to open their WhatsApp chat. |
| **Middle column** | The chat for that person. The grey chips under it are ready-made commands; click one to put it in the message box, edit it, then press Send. |
| **Right column** | Eight tabs: Step trace, Orders, Tickets, Dispatch, Accounts sheet, Owner and setup, Walkthroughs, Checklist. |

The **Step trace** tab shows the step IDs your last action passed through (A1, B2, C8 and so on). These are the same IDs as the flowchart. Hover over one to read what it does.

## 4. First-time setup

A fresh build has no bank details, truck capacities or cost figures, because the owner has not supplied them yet. The system treats them as missing, never as zero. You have two choices:

- **To try things out:** click **Load demo values** in the top bar. This fills them in with values marked DEMO.
- **To enter real values:** open the **Owner and setup** tab, pick the key, type the value and click **Save owner-approved value**.

| Key | Example value |
|---|---|
| `bank_details` | `{"bank":"Your Bank","account_number":"0123456789","account_name":"Trust Pure Sachet Water Ltd"}` |
| `truck_capacities` | `{"all":300}` or per truck `{"1":300,"3":280}` |
| `negotiation_bands` | `{"SACHET":{"floor":380}}` (leave unset to keep bargaining off) |
| `fuel_price`, `km_per_litre`, `salary_allocation`, `allowances`, `order_size` | a number, for example `1100` |

Customer credit limits are set in the same tab (C-code and limit). The unit cost is set by Adaeze in the **Accounts sheet** tab.

## 5. A normal order, start to finish

This is walkthrough 1 done by hand. Click **Load demo values** first.

**Set the day.** Deliveries run Monday to Saturday and an order must be in by 6pm the day before it goes out. In the top bar, use the date box and **Set time** to pick a weekday morning, for example a Thursday at 10:00.

| # | Be this person | Do this | What you should see |
|---|---|---|---|
| 1 | Chika Stores (customer) | Type `Abeg send 50 bags to Poka`, tick **voice note**, Send | A quote: 50 × ₦400 = ₦20,000, with Confirm / Edit / Talk to staff buttons |
| 2 | Chika Stores | Click **Confirm** | Order number (TP-YYMMDD-001) and the payment details |
| 3 | Bisi | Click the `#… VERIFY` chip, fill in so it reads `#101 VERIFY ₦20,000 REF TP2391 PAYER Chika Stores`, Send | Customer gets a confirmation and receipt R-000001 with a PDF link. Tunde gets a date request |
| 4 | Tunde | Click the `#… DATE` chip (it offers tomorrow), Send | Customer gets the confirmed delivery date |
| 5 | (top bar) | Click **Next cut-off** | The clock jumps to 6:30am next day. Tunde gets a numbered dispatch list such as `D-1812` |
| 6 | Tunde | Send `D-1812 RELEASE` (use the chip) | Kunle gets the released list |
| 7 | Kunle | Send, one at a time: `AVAILABLE 1, 2, 3` then `TRUCK 3 LOADERS 1, 2` then `TRUCK 3 ORDERS 1` then `LOCK` | Manifest `M-1812-T03` version 1 is locked and sent to Tunde, Kunle and the loaders |
| 8 | Loader 1 | Send `NEXT` for each line, then `CONFIRM` | Musa gets a progress update per line, then the complete manifest |
| 9 | Musa | Send `M-1812-T03 DRIVER 1 TRUCK 3`, then `M-1812-T03 V1 CONFIRM DEPARTURE` | The order becomes Dispatched. The customer gets one departure notice |
| 10 | Musa | Send `M-1812-T03 RETURN 1 DELIVERED` | The order becomes Delivered |
| 11 | Tunde | Send `M-1812-T03 FUEL 15000 ALLOWANCE 3000` | Trip costs saved for the weekly zone report |

Notes:

- Poka, Epe, Ikosi and Ijebu use the 6:30am cut-off. Ikorodu, Owutu and Mile 12-Ketu use 7:00am: after **Next cut-off**, click **+10 min** three times.
- Tunde cannot give a Sunday. If "tomorrow" is a Sunday, type the Monday date instead and move the clock to that Monday morning with **Set time**.
- The ticket and list numbers on your screen may differ from the examples. Use the chips; they always carry the right number.

## 6. Every staff command

| Who | Command | What it does |
|---|---|---|
| **Bisi** | `#104 REPLY your wording` | Sends your wording to the customer on that ticket |
| | `HANDBACK` or `#104 HANDBACK` | Gives the chat back to automation |
| | `#104 OWNER note` | Sends the case to Mr Bolaji for a decision |
| | `#105 VERIFY ₦24,000 REF TP2391 PAYER Chika Stores` | Records a transfer you saw in the bank record |
| | `#105 VERIFY ₦24,000 CASH PAYER Chika Stores` | Records cash received. Every cash order gives Bisi a task number for this |
| | `RESEND R-000002` | Sends a receipt again as text, same number, only if its last send failed |
| **Tunde** | `#106 DATE 2026-12-21` | Confirms a delivery date (also `TODAY`, `TOMORROW`, `21/12`) |
| | `D-2411 2, 4 REJECT` | Moves those list numbers to the next working day |
| | `D-2411 3 FIRST REASON why` | Puts one order first. A reason is required |
| | `D-2411 RELEASE` | Releases the list to Kunle |
| | `M-2411-T03 LINE 2 BAGS 60` | Changes a line after lock (makes a new version) |
| | `M-2411-T03 REMOVE 2` | Takes a line off the manifest |
| | `M-2411-T03 FUEL 15000 ALLOWANCE 3000` | Records the fuel receipt and allowance voucher |
| **Kunle** | `AVAILABLE 1, 2, 3` | Marks which loaders are in |
| | `TRUCK 3 LOADERS 1, 2` | Puts loaders on a truck |
| | `TRUCK 3 ORDERS 1, 2` | Puts list numbers on a truck |
| | `LOCK` | Checks the allocation and locks the manifests |
| **Loader** | `NEXT` | The count matches; tick this line |
| | `MISMATCH 60` | The count differs (60 is what you counted) |
| | `BACK` | Shows the last line you ticked |
| | `CONFIRM` | The whole list is checked |
| **Musa** | `M-2411-T03 STATUS` | Shows the current manifest and drivers |
| | `M-2411-T03 DRIVER 1 TRUCK 3` | Assigns the driver and truck |
| | `M-2411-T03 V2 CONFIRM DEPARTURE` | The truck has left. The version number is required |
| | `M-2411-T03 RETURN 1 DELIVERED` | Line 1 fully delivered |
| | `M-2411-T03 RETURN 1 PART 30 REASON short of cash` | 30 bags delivered, the rest returned |
| | `M-2411-T03 RETURN 1 FAILED REASON shop closed` | Nothing delivered |
| | add `DAMAGED 2` to a return | Starts a credit-note request for 2 bags |
| **Owner** | `#107 APPROVE` or `#107 REJECT` | Decides a request. Nothing is applied until he does |

Adaeze does not use WhatsApp commands. She works in the **Accounts sheet** tab. Bisi's form for phone calls and walk-ins is in the **Orders** tab.

## 7. Exceptions to try

| Try this | How | What should happen |
|---|---|---|
| Unclear order | As a customer send `send the usual`, then `the usual one` | One question, then a ticket to Bisi with the transcript |
| AI failure | Click **Next AI output invalid ×2**, then send any order | No guessed order. One holding reply. Bisi gets a ticket |
| Bisi takes over | After any ticket, send customer messages | The bot stays silent until Bisi sends `HANDBACK` |
| Voice note fails | Tick **voice fails**, send two voice notes | First: asked to type. Second: goes to Bisi |
| Duplicate order | Place the same bags again within 30 minutes | Flagged to Bisi; no second order |
| Bargaining | Send `abeg do am for ₦350 per bag` twice | List price first, then Bisi. No price changes by itself |
| Screenshot only | After an order, click **Screenshot** | "We are checking". The order stays Unpaid |
| Wrong payer name | Bisi verifies with `PAYER Tolu Stores` | Stays Unpaid; goes to Adaeze's reconciliation queue |
| Part payment | Bisi verifies less than the total | Part-payment receipt showing the balance |
| PDF fails | Tick **PDF fails** before verifying | The receipt arrives as text with the same number |
| Bottled water | Send `I want 10 bottle water to Epe` | Politely refused; sachet bags only |
| Unserved area | Send `do you deliver to Badagry?` | Polite decline; the request is logged for the owner |
| Cancel | Send `please cancel my order` | Asked why first; then cancelled with the reason. Once the order is on today's list or a locked truck, it goes to Bisi instead |
| Too big for a truck | Order more bags than the largest truck carries | Goes to Bisi; no quote |
| Thank-you | Send `Thank you` or 🙏 | A short acknowledgement, no ticket |
| Asks how to pay | Send `wetin be una account number` | The owner-approved details for the open order |
| Credit | Customer C020 (demo credit limit) sends an order `on credit`; then try C014 | C020 goes through. C014 goes to the owner |
| Outside hours | Set the time to 8pm, ask for a person | Ticket shows as queued and reaches Bisi at 7am |
| Slow reply | Leave a Bisi ticket open, click **+1 min** ten times | Reminders at 2, 4, 6, 8 minutes; the owner at 10 |
| Stale manifest | After a loader ticks a line, Tunde sends `… LINE 1 BAGS 60` | Version 2; the tick is reset; Musa cannot release version 1 |
| Double departure | Musa sends CONFIRM DEPARTURE twice | One departure, one customer notice |
| Outage | Owner and setup → Integrations → Take down, advance 16 minutes | Emmanuel and Tunde alerted. Bring it back to replay queued messages |

The **Walkthroughs** tab runs the ten official review cases for you and shows pass or fail. It uses a separate copy, so it does not touch your data.

## 8. Adaeze's work (Accounts sheet tab)

- **Accounts rows:** one row per order with a colour and status text (Waiting, Departed, Delivered, Promise passed).
- **Reconciliation queue:** payments that did not match. Mark each resolved when sorted out.
- **Payer aliases:** approve or reject a different name paying for a customer. On approval, a waiting payment under that name is recorded and the receipt is sent.
- **Credit notes and refunds:** recommend to the owner, or reject.
- **Unit cost:** enter the month and the cost per bag. If not entered by working day 3, the last cost is carried forward with its date.
- **4pm statement import:** paste lines as `date, amount, reference, payer` and click Import.
- **Month close:** the pack is built at 8am on working day 1 (or click **Build pack now**). "Review OK" locks the month and sends the pack to the owner. Reopening a locked month needs the owner.

## 9. What happens on the clock

Move the clock with the top-bar buttons. Each timed job runs once.

| When (Lagos time) | What runs |
|---|---|
| 6:30am, Mon to Sat | Dispatch list for Epe, Poka, Ikosi, Ijebu |
| 7:00am, Mon to Sat | Dispatch list for Ikorodu, Owutu, Mile 12-Ketu. Queued tickets go to staff |
| 4:00pm, Mon to Sat | Adaeze is asked to import the bank statement |
| 7:00pm, Mon to Sat | Daily summary to the owner |
| Monday 7:30am | Weekly zone and trip results |
| Monday 8:00am | Weekly monitoring report |
| Working day 1, 8:00am | Month-close pack for Adaeze |
| Working day 3, 6:00pm | Unit cost carried forward if not updated |

## 10. Using Claude as the reader (optional)

By default an offline rule-based reader interprets messages, so no account is needed. To use Claude:

1. Sign in once with `ant auth login` (a Claude Console account), or set `ANTHROPIC_API_KEY`.
2. Start with Claude switched on:

```powershell
$env:CLAUDE = "1"; npm start
```

You can also pick "Claude" in the top bar while the app is running. The model is `claude-opus-5-5` unless you set `CLAUDE_MODEL`. Claude calls are billed to your Console account. This reader has not yet been run against the live service.

## 11. Data, reset and tests

- **Where data is kept:** `data/trustpure.db` and `data/receipts/`. Both stay on your computer and are not uploaded to GitHub.
- **Start again:** click **Reset data** in the top bar. This clears every order, chat and setting.
- **Real customer list:** save it as `data/import/customers.csv` with the header `code,name,phone,zone`, then Reset data. Zones are EPE, POKA, IKOSI, IJEBU, IKORODU, OWUTU, MILE12.
- **Run the tests:**

```powershell
npm test
```

- **Run the three simulations** (151 customer messages, a full trading week, a failure storm). It prints anything that did not hold:

```powershell
npm run simulate
```

What the simulations found and what was changed is in [IMPROVEMENTS.md](IMPROVEMENTS.md).

## 12. If something goes wrong

| Problem | Fix |
|---|---|
| `npm start` says the port is in use | Another copy is running. Close it, or start on another port (section 2) |
| An error mentioning `node:sqlite` or `.ts` files | Node is too old. Install Node 24 or later |
| No dispatch list at the cut-off | The order needs a date from Tunde that is due, a verified payment (or cash or approved credit), and to have been placed before 6pm the day before. Check the Hold column in the Orders tab |
| Kunle's `LOCK` is refused | Read the reply: a truck has no capacity set, mixes two zones, is over capacity or has no loader |
| No account details sent to the customer | `bank_details` is missing. See section 4 |
| A staff command is refused | Include the reference (`#104`, `D-2411`, `M-2411-T03`) and send it as the right person |
| The page looks stuck | Refresh the browser. If still stuck, stop the app with `Ctrl + C` and run `npm start` again |
