# Decision record: migration and deprecation of the legacy amount-only order path

Status: **DECISION RECORDED (2026-12-10, Session 1, backend owner), on the user's instruction that the path "must receive a documented migration/deprecation decision".** No code was changed for this record. Stages 2 and 3 below need the user's explicit approval, and stage 1 needs facts only the owner can supply. Extends, and does not replace, `createOrder-raw-amount-branch.md` (callers, options, removal plan).
Evidence levels: **RAN** = executed (isolated QA database, simulated gateway), **READ** = code, **OWNER** = a fact only the business owner or operations can supply.

## 1. The path
`POST /api/payments/create-order` with **no `serviceId`** and a positive integer `amount` creates a raw Razorpay order in INR (`paymentController.createOrder`, first block). Student-only route.

## 2. What it does today (RAN: `tests/legacy-amount-order.test.js`, 5/5)
- Any logged-in student can create an order of **any** positive amount (tested 123456); there is no cap, no plan, no price check, no lock, and **no payment record**. Every repeat creates another gateway order.
- If such an order is **paid**: verify answers **404**, the webhook answers **200 (acknowledged)** and logs `No PaymentRecord found for order`, **no entitlement is granted**, nothing is flagged for refund. The reconciler iterates payment records, so it cannot see the order.
- The only recovery tool is the read-only `scripts/report-orphan-orders.js`, which classes such an order `paid_no_record` (ACT) and exits 1. It is manual, and its gateway list call is not yet confirmed against the real API (READ).
- Callers: none in the client or the service tests; origin is the first Razorpay commit `2661aa2` (READ, searched).

## 3. Decision
**Deprecate, then remove. The path is not to be kept as a supported feature.**
Reasons: it has no known caller; any real use would take a customer's money with no entitlement and no automatic refund flag (RAN); it lets any student create unbounded gateway orders; it is outside every protection added around the plan and add-on flows (lock, record, idempotency, currency check).

## 4. Migration path (for any caller that turns out to exist)
Use the plan flow `POST /api/payments/create-order` with `serviceId` and `currency` (the price comes from the plan, never from the caller), or the add-on and pay-per-job endpoints. The amount-only form has no equivalent because it has no product.

## 5. Stages and gates
| Stage | What | Gate | Status |
|---|---|---|---|
| 0 | Characterise the behaviour with tests; keep the read-only orphan report available | none | **DONE** (5 tests; the report script exists, untracked) |
| 1 | **Find out whether anything uses it.** (a) Razorpay dashboard, live and test mode: orders with empty notes and no receipt since 2026-03-13. (b) API or hosting logs: requests to create-order without `serviceId`. (c) Ask the team about scripts, Postman collections, mobile or older frontend builds. (d) Run `report-orphan-orders.js` in an authorised sandbox and later against live, to confirm its list call and to see any `paid_no_record` order | **OWNER** (needs dashboard and log access; QA has none) | NOT DONE |
| 2 | **Deprecate in code:** the path answers 400 unless `ENABLE_LEGACY_AMOUNT_ORDERS=true` is set (default off, same pattern as `ENABLE_TEST_MAIL`); when enabled it logs `legacy_amount_order_used` (student id, amount, order id) and sends `Deprecation` and `Sunset` response headers | user approval; stage 1 results recorded | NOT DONE |
| 3 | **Remove:** delete the block and the flag; the characterization tests are flipped to assert 400 and no gateway order | stage 2 has been live for at least one release with **zero** `legacy_amount_order_used` log lines and no support contact about it | NOT DONE |

Decision rule at stage 1: no such orders, no such requests and no known caller: go to stages 2 and 3 (stage 2 may be skipped only if the owner says so in writing). Such orders exist from an unknown or real caller: **do not remove**; identify the caller and migrate it first, keeping stage 2's flag on. Logs not retained and the dashboard check impossible: go to stage 2 (default-off flag) and let the logs of one release decide stage 3.

## 6. Risk while the path still exists (now)
A paid amount-only order is invisible to the system. Until stage 2: run `report-orphan-orders.js` on a schedule (read-only; exit code 1 means money without a record) and treat any `paid_no_record` as a refund task for a person. This does not reduce the unbounded order creation, which stage 2 removes.

## 7. Rollback
Stage 2: set the flag to true. Stage 3: restore the deleted block (one hunk) from version control.

## 8. Not verified
That no external caller exists (OWNER). That the orphan report's gateway list call works against the real API. Real Razorpay behaviour of a paid amount-only order (the tests use a simulated gateway).
