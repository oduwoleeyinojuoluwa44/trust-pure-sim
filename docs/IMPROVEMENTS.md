# Simulations and improvement rounds

Three simulations drive the real engine and check the result. They live in `sim/` and run with `npm run simulate` (and as part of `npm test`).

| Simulation | What it does | Checks |
|---|---|---|
| **1. Customer messages** | 151 messages in English, Pidgin and Yoruba-English, each from a different customer, judged on what the system did. 41 were written alongside the build; 110 were written independently in two batches by a separate agent that was not shown the code. | 151 |
| **2. A trading week** | Eight orders across both cut-offs: transfer, part payment, cash, approved credit, owner-approved credit, a late order, a part delivery with damage and a failed delivery. Then the books, notices and reports are audited. A second wave covers the awkward cases around a week. | 48 |
| **3. Failure storm** | Redelivered webhooks, double-tapped staff commands, the wrong person sending a command, customers typing staff commands, bad inputs, outages, failed sends, lower-case and sloppy typing. The records must come out as if none of it had happened. | 69 |

## Scores by round

| Round | What changed in the simulations | Result before fixes | After fixes |
|---|---|---|---|
| 1 | First run of all three | 101 of 124 | 126 of 126 |
| 2 | Second wave added to simulations 2 and 3 | 148 of 158 | 158 of 158 |
| 3 | First independent batch of 60 messages added | 45 of 60 unseen messages (75%) | 218 of 218 |
| 4 | Second independent batch of 50 messages | 43 of 50 unseen messages (86%) | 268 of 268 |

The fair measure of the offline message reader is the "before fixes" figure on messages it had never seen: **75% on the first batch, 86% on the second** after the round 3 changes. The 100% figures only show that nothing known is broken. A rule-based reader will keep meeting phrasings it does not know, and when it does it asks a question or hands to Bisi more often than it guesses. The Claude reader is the intended answer for language breadth; it has not been run yet.

## Round 1: 23 findings

**Message reader**
- "2 dozen bags" was quoted as 2 bags. Dozens are now multiplied out.
- "12.5 bags" was read as 5 bags; "-5 bags" as 5; "0 bags" caused an AI-failure ticket. A decimal, negative or zero quantity is now left empty and asked about.
- "50 sachets" was quoted as 50 bags. A quantity in sachets is now asked about.
- "50 bags to Poka and 20 bags to Epe" was quoted as one order. Two delivery areas in one message now gets a question.
- "Where is my order? It's been 3 days" was quoted as 3 bags. It is now a delivery-date question.
- "Thank you" and an emoji got "what would you like to order?" and a second one raised a ticket. They now get a short acknowledgement.
- "No" to a quote, "I want to speak with your manager", "cancel my order, I no get money now", "Is bottle water available?", "Wetin be una account number" and "I sent 20k … ref TRF123" are now understood (including 20k as ₦20,000).

**Operations**
- **Cash could never be recorded.** A cash order created no task for Bisi, and recording cash needs a task number. Every cash order now gives Bisi a task, and she is prompted when the order is delivered.
- **Bisi was chased for payments nobody had claimed.** The payment task opens with the order, so reminders and the 10-minute escalation to the owner started before the customer had paid. Reminders on a payment task now start only when the customer says they have paid.
- **An order for 999,999,999 bags was accepted.** An order larger than the biggest truck cannot be allocated, so it now goes to Bisi.
- **A failed receipt could not be sent again.** Bisi can now send `RESEND R-000002`. It goes as text under the same number, and only if the last send failed.
- **A "part delivery" of more bags than were loaded was accepted.** It must now be between 1 bag and one less than loaded, and damaged bags cannot exceed the line.
- A re-delivery notice read the same as the first one. It now says it is a further delivery attempt.

## Round 2: 10 findings

- **An order already on a locked truck could be cancelled by the bot**, leaving a cancelled order on the manifest. Once an order is on today's list or a locked truck, a cancellation goes to Bisi.
- **A change after lock could overload the truck.** A line change is now checked against the truck's capacity.
- **Adding bags to a paid order after lock left the balance silent.** The customer is now told the balance and Bisi gets a payment task.
- **A customer asking about their date a second time got no reply.** They are now always answered.
- **A customer who had already paid and said so again raised a ticket.** They are now told the order is paid, with the receipt number.
- **The payment feed sending the same credit twice** put the retry in Adaeze's reconciliation queue. A repeat of the same reference, order and amount is now ignored.
- **A quote for a zone switched off before confirmation became an order.** The zone is now checked again at confirmation.
- Switching an order from transfer to cash left the payment task labelled as a transfer. It is now relabelled.
- Two findings were mistakes in the simulation itself, not in the system, and were corrected there.

## Round 3: 15 misses on the first independent batch

Fixed with general rules, not one-off cases: number words ("a dozen", "one hundred and fifty", "fifty-five"), "5 bags each for 3 shops", abbreviations such as "bgs", a bare number with no unit ("bring 50" now gets "is that 50 bags?", and "yes" completes it), "bottles", a new or different address, someone else paying, "You dey reach Ajah?", "Can you come Sagamu with 40 bags", "Can you do 350 per bag?", "Transfer done, sent 20k", "I need it tomorrow morning, can it come?", a cancellation with any stated reason, and wider complaint and abuse wording.

## Round 4: 7 misses on the second independent batch

Three were unsafe guesses and four were missed phrasings.
- "50pcs" was quoted as 50 bags. Pieces, packs and cartons are now asked about.
- "20 or 30 bags" was quoted. A range is now asked about.
- "send 30 bags to my sister's place in Ikorodu, she go pay" was quoted. "She/he/they will pay" now asks whose name will be on the payment.
- "Do you people deliver to Ikorodu?", "Do u supply Mile 12 Ketu side?", "wetin time una go bring the water?" and a Yoruba-English cancellation with a reason are now understood.

## Still open

- **A held order can pass its promise date.** When an order is held at cut-off (for example part-paid), it is carried forward as the Brief says, but the date Tunde promised has then passed and nobody is asked for a new one. The accounts sheet shows it red. Whether Tunde should be asked again is a decision for the team, so nothing was added.
- **The Claude reader is untested.** `sim/measure.ts` scores a file of messages, but it uses the offline reader today. Scoring Claude on the same messages needs the Claude reader switched in there once credentials are available.
- The independent batches are no longer unseen now that the reader has been corrected against them. A new batch is needed for the next fair measure.
