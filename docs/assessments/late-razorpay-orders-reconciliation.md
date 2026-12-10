# Reconciliation approach for late and orphan Razorpay orders

Status: written 2026-12-10 (AT2-QA-001) as an approach and runbook. **UPDATE (later the same day, on the owner's approval): the read-only diagnostic in layer 2 now exists as `scripts/report-orphan-orders.js` (tests: `tests/report-orphan-orders.test.js`). It has no apply mode and never fulfils, captures, refunds or creates anything. Its `orders.all` call is still NOT verified against the real Razorpay API.** Layer 3 stays manual.
Evidence levels: **READ** = from the code, **NOT VERIFIED** = needs the real Razorpay API or dashboard (no credentials were used in QA).
Related: `createOrder-race.md`, `code-review-createOrder-R1-R11.md` (A-2, A-3), `scripts/reconcile-payments.js`.

## 1. What a "late" or "orphan" order is
A Razorpay order that **exists at the gateway but has no usable `PaymentRecord`** on our side, or whose record we deliberately never exposed. Four ways it arises (READ):

| # | How | Log line that marks it | Student ever sees the order id? |
|---|---|---|---|
| 1 | The gateway answers **after** our timeout (`withTimeout`) | `order_call_late_result` `{label, orderId}` (new) | No (the request already answered 503) |
| 2 | The request **lost its lock** after calling the gateway | `order_lock_lost` `{orderId, type, studentId}` | No (the answer is 409) |
| 3 | The gateway order was created but **saving the record failed** | `payment_record_write_failed` `{orderId, type}` | No (the request fails) |
| 4 | An order created by the legacy **raw-amount branch** (no record, no notes) | none; identifiable by empty notes | Yes (it is returned to the caller) |

Orders abandoned at checkout are **not** orphans: they have a pending record and are handled by the normal flow and `reconcile-payments.js`.

## 2. What already protects us (READ)
- Cases 1 to 3 are **never shown to the student**, so they cannot normally be paid through the product.
- If such an order **were** paid anyway, `verifyAndFulfil` or the webhook calls `ensureRecordForOrder`, which **rebuilds the record from the order's notes** (our server set `studentId`, `serviceId` or `type`, `addonId`, `zoneIds`, `jobPostingId`) and then fulfils it once. Creating the record is the serialisation point (unique `razorpayOrderId`).
- `scripts/reconcile-payments.js` recovers **existing** records that were paid but not fulfilled. It **never creates records**, so it cannot see an order that has none.

## 3. The remaining gap
A **paid orphan whose webhook and verify call never arrived**: money was taken, there is no record, and nothing is looking for it. It is unlikely (the order id is never exposed), but it is the one case where a customer could pay and receive nothing without anyone noticing. Case 4 orders have no notes, so they cannot be rebuilt at all and need manual handling.

## 4. Approach (three layers, cheapest first)
**Layer 1: detect from logs (no new code).** Alert or review on any occurrence of `order_lock_lost`, `order_call_late_result`, `order_call_late_failure`, `payment_record_write_failed`, `order_create_timeout`, `order_lookup_timeout`. Each carries the order id (and never personal data), so an operator can look the order up in the Razorpay dashboard. A small steady rate is expected under load; a burst means the gateway is slow.

**Layer 2: sweep by order (proposed read-only script, not written).** `scripts/report-orphan-orders.js`, same safety model as `reconcile-payments.js`:
- dry run only (no `--apply` mode at all); refuses a live key unless `--allow-live`; never writes;
- pages through Razorpay orders for a date window (default last 7 days) using the SDK's list call (`orders.all` with `from`, `to`, `count`, `skip`; **parameter names NOT VERIFIED here, confirm in the sandbox**);
- builds the set of known `PaymentRecord.razorpayOrderId` values and reports every gateway order **not** in it;
- classifies each by gateway status: `created` (nothing was paid: harmless, report only), `attempted` (a payment was tried: **investigate**), `paid` (money taken, no record: **act**);
- a pure function `findOrphans(gatewayOrders, knownIds)` carries the logic, so it is unit-testable with the existing gateway stub (add an `orders.all` to the stub).

**Layer 3: act (manual, by the owner, never automatic).**
| Class | Action |
|---|---|
| `created`, with our notes | None. Razorpay orders cannot be cancelled; an unpaid one simply stays `created`. Optionally record the id. |
| `created`, no notes (raw-amount branch) | None for the order; this is evidence for the raw-amount decision. |
| `attempted` | Look at the payment in the dashboard (failed or authorised). An **authorised** (not captured) payment is auto-refunded by Razorpay if not captured; do not capture it by hand. |
| `paid`, with our notes | Let `ensureRecordForOrder` do it: trigger a webhook re-delivery from the dashboard (or call verify with the payment). Then confirm with `reconcile-payments.js` (dry run first). |
| `paid`, no notes | Manual support case: identify the customer from the payment details, decide refund or manual grant. **Do not** invent a record. |

## 5. Schedule and ownership (proposal)
Run the sweep **daily** and after any incident, in a quiet period, by one named owner. Keep the output (ids and classes only). Razorpay API rate limits apply (**NOT VERIFIED**); the sweep should page with a pause and a hard limit.

## 6. Tests (for when the script is approved)
1. `findOrphans`: known ids are excluded; an unknown `created` order is reported as harmless; an unknown `paid` order is reported as act; an order with no notes is flagged.
2. Script with the stub: a dry run writes nothing (record count unchanged), refuses a live key without `--allow-live`, and a late order produced by the `LATE RESULT` test shows up in the report.
3. Mutation: make the script include known ids -> test 1 fails.

## 7. What not to do
No automatic refunds, captures or record creation from a sweep. No deleting orders (not possible). No widening of `reconcile-payments.js` to create records.

## 8. Approval needed
Explicit approval to write and run `scripts/report-orphan-orders.js` (read-only, but it calls the gateway), and **authorized Razorpay sandbox access** to confirm the list-call parameters and the dashboard steps. **Neither exists today; nothing was added.**
