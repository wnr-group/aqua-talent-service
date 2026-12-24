# Assessment: subscription `createOrder` can create two orders for one purchase

**UPDATE 2026-12-10 (later): option A is IMPLEMENTED locally (uncommitted) on user instruction "prepare a safe fix with regression tests".** `createOrder` now holds the `OrderLock` (key: student, `subscription`, plan and currency) around its existing logic, bounds the gateway call, and refuses to expose or record an order if the lock was lost. Contention answers 409 `PAYMENT_IN_PROGRESS`; a slow gateway answers 503 `PAYMENT_GATEWAY_TIMEOUT` (both already handled by the client). Tests: `tests/g5-subscription-order-guard.test.js` (10, pass) against the simulated gateway. **Mutation check: with the serialisation disabled the contention and five-way burst tests fail.** The race was demonstrated by those tests, not against a real gateway. Documented limit unchanged: a request that loses its lock after calling the gateway leaves an unexposed orphan order. The obsolete guard test in `g5-order-guard.test.js` was updated to the new rule. Text below is the original assessment.

Status (original): assessment only. `paymentController.createOrder` is untouched. Written 2026-12-10 (AT2-QA-001).
**READ** = from reading the code, **RAN** = executed in the QA stack, **SIMULATED** = browser test with intercepted responses, **NOT TESTED** = not exercised.

## 1. Current behaviour (READ)
`POST /api/payments/create-order` (student only; src/controllers/paymentController.js, about lines 395-570), for a plan purchase:
1. rejects a same-plan purchase (`getSamePlanConflict`);
2. looks for an earlier `PaymentRecord` for the same student, plan and currency with status `pending` or `processing`;
3. if one exists, fetches its Razorpay order and reuses it (same amount), invalidates it (price changed or expired), or hands it to fulfilment (already paid);
4. otherwise calls `razorpay.orders.create(...)` and then saves a pending `PaymentRecord`.
Step 2 is a read, step 4 is two separate writes (Razorpay order, then the database record). **Nothing serialises steps 2-4.**
The three add-on purchases (zone, jobs, pay-per-job) were given an `OrderLock` (G5). The plan `createOrder` was deliberately left untouched.

## 2. The race (READ)
Two requests for the same student, plan and currency that arrive close together can both finish step 2 with no pending record, then both create a Razorpay order and both save a pending record.
The database does not prevent it: `PaymentRecord.razorpayOrderId` is unique, but the two orders have **different** ids, and no index covers (student, plan, currency, pending).
Realistic triggers: two browser tabs; a client or script calling the API directly; a network retry after a slow response. A double click in one tab is now blocked in the browser (SIMULATED: `SIM-PLAN-6`, one order for a double click), but that does not cover the cases above.

## 3. Consequences
- One student holds two open Razorpay orders for the same plan (READ).
- Entitlement is still protected: fulfilment is idempotent per payment (PR #20, covered by service tests with a SIMULATED gateway).
- The financial risk is the student **paying both**: the second payment would reach fulfilment for a plan the student already has. From the code, the same-plan rule applies at fulfilment as well, so the second payment is likely held or refused after money was taken, which means a manual refund (READ, **NOT TESTED**: the G5 service tests cover the add-on locks, not this path).
- An abandoned duplicate order has no cost, but leaves a stale pending record.

## 4. Likelihood and severity
- Likelihood: **low to moderate** (single-tab double clicks are now handled; multi-tab or direct API use is not).
- Impact: **medium** (a refund and a support case per occurrence; reputational with paying customers).
- Evidence-based severity: **Medium to High**; the earlier rating was High. Final rating is the product owner's decision. No occurrence has been observed in QA; the race has **not been reproduced** by a test.

## 5. Options
| Option | What | Pros | Cons |
|---|---|---|---|
| A (recommended) | Wrap plan order creation in the existing `OrderLock` with purchase type `subscription` and the plan and currency as the key, using the same helper pattern as the three add-ons | Reuses accepted, tested code; contention answers 409 `PAYMENT_IN_PROGRESS`, which the client already handles (`SIM-PLAN-4`); no migration | Does not guarantee exactly one Razorpay order if the lock is lost (the documented OrderLock residual limit); touches `createOrder` |
| B | Add a partial unique database index on (student, plan, currency) for pending orders | Enforced by the database | Needs an index build and cleanup of existing duplicates in production; error handling for E11000; riskier rollout |
| C | A then B later | Defence in depth | Two changes |
| D | Do nothing | No risk | Duplicate orders remain possible |

## 6. Recommendation and test plan
Recommend **A**. Tests, using the existing harness and Razorpay stub (no real gateway): N concurrent requests (2, 5, 10) must produce exactly one `orders.create`; the others get 409 `PAYMENT_IN_PROGRESS` or the reused order; lock released after success and after failure; a mutation check (remove the lock, the concurrency test must fail); the existing 131 service tests and the `SIM-PLAN-*` and AC browser specs as regression. Real-gateway behaviour needs the separately authorised sandbox. Rollback: revert the `createOrder` change.

## 7. Approval needed
Explicit approval to change `createOrder` (production payment path). None given; the earlier instruction was to leave it untouched and report it.
