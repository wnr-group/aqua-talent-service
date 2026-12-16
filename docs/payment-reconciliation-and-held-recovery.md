# Payment reconciliation, held payments and deployment gates

Operational notes for the payment fulfilment (PR #20 + PR #21 + the review resolution). Nothing here schedules or runs
anything by itself.

## 1. Payment record states

| Status | Meaning | Retried automatically? |
|---|---|---|
| `pending` | Order created, not (yet) fulfilled | Yes: verify, webhook, order guard, reconcile |
| `processing` | One caller holds a claim (stale after 5 min) | A stale claim is taken over |
| `completed` / `paid` | Fulfilled | Never reprocessed |
| `failed` | Order invalidated (price/currency change, gateway mismatch) | Only if a captured payment for it is later found |
| `refunded` | Refunded | Never |
| `held` | Captured payment that could NOT be applied; needs a person | **No**, only by `--retry-held` |

A record becomes `held` when:

- the grant can never succeed (the add-on, plan, student or pay-per-job purchase no longer exists): `PERMANENT_FAILURE`;
- the subscription rules refuse it (same plan still active with applications remaining): `SAME_PLAN_ACTIVE`;
- it failed 10 claimed attempts (`MAX_FULFILMENT_ATTEMPTS`): `MAX_ATTEMPTS_EXCEEDED`.

Nothing is granted for a held record and the payment record is kept. `fulfilmentError` holds the reason.

What the student sees: verify answers `202 PAYMENT_PROCESSING` with `reason` and a "kept for review, do not pay again"
message (the client shows it and does not offer Retry); a new order for the same purchase answers
`409 PAYMENT_HELD_FOR_REVIEW`. A held record does not block purchases of anything else.

## 2. Recovering a held payment (operator steps)

1. Find them: `db.paymentrecords.find({ status: 'held' }, { razorpayOrderId, studentId, purchaseType, fulfilmentError })`.
2. Decide per record, outside the system (no refund automation exists):
   - **Fixable cause** (for example the plan was exhausted, or the add-on was restored): fix it, then run the dry run
     `node scripts/reconcile-payments.js --retry-held`, check the output, then
     `node scripts/reconcile-payments.js --retry-held --apply --confirm-db=<dbName>`. The record gets a fresh attempt
     budget and is fulfilled through the same service (still idempotent).
   - **Not fixable / not wanted**: refund the payment in the Razorpay dashboard, then set the record to `refunded`
     (`db.paymentrecords.updateOne({ _id }, { $set: { status: 'refunded' } })`). Refunded records are never processed.
3. A `held` record is not touched by verify, the webhook, the order guard or a normal reconcile run, so it cannot loop.

## 3. Reconciliation

`scripts/reconcile-payments.js` (`npm run reconcile:payments`):

- Dry run by default. `--apply` needs `--confirm-db=<connected database name>`. A live key (`rzp_live_`) needs
  `--allow-live`. Connects with autoIndex off.
- Reads eligible records (`pending`, `failed`, `processing`; plus `held` with `--retry-held`) between
  `--min-age-minutes` (15) and `--max-age-days` (30), **newest first, in pages of `--limit` (200, a page size and not a
  cap), walking a `(createdAt, _id)` cursor**. Every eligible record is visited exactly once, so abandoned checkouts can
  no longer hide a recent paid-but-unfulfilled payment. Records at the gateway with no captured payment are skipped.
- Review the dry run before the first `--apply`: it can fulfil old legacy records that were genuinely paid.
- Repeated runs are idempotent: fulfilled records leave the candidate set and grants are keyed on the payment.

### Scheduling (a deployment decision, not implemented)

The script does not schedule itself and this change adds no scheduler. If fulfilment must not depend on the browser or
the webhook alone, run it from a scheduler you control (cron, a platform job) in **dry-run first**, then `--apply`.
Suggested starting point: every 15 minutes, `--apply --confirm-db=<dbName>`, alert on a non-zero exit code or on any
`held` / `retryable_failure` count. Run one instance at a time.

## 4. Deployment gates (production)

1. **Indexes.** Run `npm run verify:payment-indexes` against the target database before taking traffic. Required:
   unique partial `activesubscriptions.paymentRecordId` and `previousSubscriptionId`, unique
   `subscription_addons(subscriptionId, addonId)`, unique partial `pay_per_job_purchases(studentId, jobPostingId)` for
   `completed`, unique `paymentrecords.razorpayOrderId`. They are normally built by Mongoose autoIndex at boot, **but a
   failed build is only logged and the server keeps running**, so the check is the gate. The script prints the exact
   `createIndex` to run and lists duplicates that would block a build. The server also exits at start if the
   `order_locks` unique index cannot be verified; the database user needs `createIndex`/`listIndexes` there (MongoDB 4.2+).
2. **Capture mode.** Only `captured` payments are fulfilled. If the live Razorpay account uses manual capture, nothing
   is fulfilled until payments are captured. Confirm automatic capture in the dashboard.
3. **Webhook.** The signature is checked over the raw request bytes; a request without them is refused (400). An
   `order.paid` event whose payment is not captured yet answers 503 so Razorpay redelivers. Confirm
   `RAZORPAY_WEBHOOK_SECRET` is set and the webhook URL is registered for `payment.captured` and `order.paid`.
4. **Replaced orders.** Razorpay cannot cancel an order. An order replaced after a price change can still be paid from an
   old tab; the record stays `failed` and the webhook or reconcile fulfils it. For add-ons and pay-per-job this can mean
   a second charge for the same intent; it is accepted risk, visible as an extra completed record (and
   `DUPLICATE_ACCESS_PAYMENT` for pay-per-job). Review such records after any price change.
5. **Add-on credits during an upgrade.** An add-on payment is bound to the subscription current at the first attempt. If
   the student upgrades before it is applied, the credits follow the student to the current subscription. A grant that
   already happened before the upgrade stays where it was (the upgrade carried it over) and is never granted twice.
6. **Order payments are not paged.** The SDK's `orders.fetchPayments(orderId)` takes no paging arguments and returns one
   page. An order with more than one page of payments is not expected; if it happens, an old captured payment could be
   missed by the replacement check (the webhook and reconcile still fulfil it).
7. **Known residual race (accepted, pre-existing window).** An add-on payment applied at the very moment the same
   student's upgrade is copying the old subscription's add-ons can land on the old subscription after the snapshot, and
   its credit is then missed by the carry-over. The record is `completed`, so nothing retries it. Detect with:
   a completed `jobs_addon` / `zone_addon` record whose ledger entry sits on a subscription with `status: 'exhausted'`
   and no matching entry on the student's current subscription. Closing it needs the upgrade to wait for in-flight add-on
   claims, a design change that was not made here.
8. **`SAME_PLAN_ACTIVE` is now terminal.** A payment for a plan the student already holds with applications remaining
   used to bounce between `pending` and a 409 forever; it is now `held` (see section 2) and the student is told not to pay
   again. Retrying is an explicit operator action once the plan quota is used up, or refund it.
9. **Webhook retries.** An `order.paid` event with no captured payment answers 503 (redelivery) only while the record is
   under 24 hours old; older ones are acknowledged and left to reconciliation. The student payment-history endpoint no
   longer returns `fulfilmentError` (internal exception text).

## 5. What was and was not verified

| Layer | Verified | Not verified |
|---|---|---|
| Backend unit/integration (isolated QA DB, simulated gateway) | Yes, serial suite | Real Razorpay behaviour |
| Browser E2E (real app, real QA backend + DB, **simulated** gateway) | 12 scenarios | Real checkout widget, 3-D Secure, UPI |
| Razorpay sandbox | **Blocked**: no sandbox credentials were provisioned | Real orders, payments, capture mode, webhook delivery |
| Production | Nothing | Index state, capture mode, webhook registration (see section 4) |
