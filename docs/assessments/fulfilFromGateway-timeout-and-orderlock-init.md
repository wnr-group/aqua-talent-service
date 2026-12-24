# Proposals: bound `fulfilFromGateway`, and guarantee the OrderLock index at start-up

Status: written 2026-12-10 (AT2-QA-001) as investigation and proposals. **UPDATE (later the same day, on the owner's approval): both are now implemented and tested.** Part 1: `fulfilFromGateway(id, { gatewayTimeoutMs })` with callers answering 409 `PAYMENT_PENDING_FULFILMENT` (`tests/g5-fulfil-gateway-timeout.test.js`). Part 2: `ensureOrderLockIndexes()` / `verifyIndexesOrExit()` called at start-up (`tests/order-lock-startup-index.test.js`); a missing TTL index only warns. The text below is the original proposal, kept as written.
Expands findings A-3 and A-1 of `code-review-createOrder-R1-R11.md`. Evidence levels: **READ** = from the code,
**RAN** = executed in the isolated QA stack, **NOT TESTED** = reasoned only.

---
## Part 1. `fulfilFromGateway` has no timeout

### 1.1 What it does (READ, `src/services/paymentFulfilmentService.js` lines 538-575)
1. loads the `PaymentRecord`; returns early if it is already completed/paid or has no order id;
2. **one gateway call, unbounded:** `razorpay.orders.fetchPayments(record.razorpayOrderId)`;
3. picks a captured payment; if there is none, returns `NO_CAPTURED_PAYMENT`;
4. `dryRun` returns what it would do; otherwise `fulfilPaymentRecord(...)`, which is database work (an atomic claim, then an idempotent grant) and makes **no further gateway call**.

### 1.2 Who calls it (SEARCHED)
| Caller | Inside the order lock? | What a hang does today |
|---|---|---|
| `paymentController.createOrder`, paid-order branch (about line 542) | **Yes** | The request hangs and the lock stays held until it expires (120 s); other requests for the same plan get 409 meanwhile. If the call finally throws, the outer catch answers a generic 500 "Failed to create payment order". |
| `paymentController`, add-on guard (about line 840) | **Yes** | Same, for zone add-on, jobs add-on and pay-per-job. |
| `scripts/reconcile-payments.js` | No (offline script) | The script stalls on one record. |

Related, **not in a lock**, also unbounded (READ): `orders.fetch` at about line 194 and `payments.fetch` at about line 337 (the verify flow). A hang there stalls one request; the client then reaches its "unconfirmed" state and keeps the purchase locked, which is the safe outcome.

### 1.3 Why a naive timeout is not enough
- Wrapping the **whole** `fulfilFromGateway` in a timeout could abandon the call **after** the database claim has started, leaving fulfilment running unsupervised. It is idempotent, so no double grant results, but the request would answer while work continues.
- A timeout must **not** be answered as "no payment" or "retry and create a new order". The earlier order is already **paid** (that is the only branch that calls this). Creating a second payable order, or telling the student to pay again, is the unsafe outcome.

### 1.4 Proposal
1. Bound **only the gateway read** inside `fulfilFromGateway`: `orders.fetchPayments` wrapped with a timeout. Add an option `gatewayTimeoutMs` (default `null` = unchanged behaviour, so the reconcile script is unaffected unless it opts in). Put the helper in a neutral module (for example `src/utils/withTimeout.js`) and let `orderLockService.withTimeout` re-export it, so the fulfilment service does not depend on the lock service.
2. On timeout the function **throws** an error with `code: 'ORDER_CALL_TIMEOUT'`; the late outcome is logged by the same late-result logging that `withTimeout` already has (ids and status codes only).
3. The two in-lock callers pass `gatewayTimeoutMs: orderLock.timings.razorpayWaitMs` and map `ORDER_CALL_TIMEOUT` to **409 `PAYMENT_PENDING_FULFILMENT`** ("A previous payment for this plan is still being applied. Please do not pay again.") with `reason: 'GATEWAY_TIMEOUT'`. This reuses an answer the client already understands as **"keep the purchase locked, do not pay again"**, which matches the rule that the lock stays until the payment status can be verified. Nothing is created and the lock is released by the existing `finally`.
4. Optional, same helper, lower priority: bound `payments.fetch` and `orders.fetch` in the verify flow; on timeout answer the existing `sendProcessing(res, { reason: 'GATEWAY_UNAVAILABLE' })`.

### 1.5 Tests to write with it (NOT written: they would fail until the change exists)
Stub additions (additive, default off): `fetchPaymentsGate`, `fetchPaymentsDelayMs`, `fetchPaymentsCalls`.
1. **Paid branch, hung gateway:** earlier order paid, `fetchPayments` delayed past `razorpayWaitMs` -> 409 `PAYMENT_PENDING_FULFILMENT`, `reason: GATEWAY_TIMEOUT`, `createCalls.length` unchanged, record still unfulfilled, lock released, elapsed time bounded.
2. **Recovery:** after the gateway answers again, the same request answers 409 `PAYMENT_ALREADY_APPLIED` and the plan is applied exactly once.
3. **Add-on path** (one test per type or one parameterised): same expectations.
4. **Late answer:** the abandoned `fetchPayments` completes after the timeout -> nothing is fulfilled by it, an `order_call_late_result` line is logged, no unhandled rejection.
5. **Unit:** `fulfilFromGateway(id, { gatewayTimeoutMs })` with a hung stub throws `ORDER_CALL_TIMEOUT` and leaves the record unchanged; without the option it behaves exactly as before (a regression guard for the reconcile script).
6. **Mutation checks:** remove the timeout (test 1 must fail); map the timeout to a retryable 5xx (test 1 must fail on the status and code).

Risk of the change: low (a default-off option and one new error path). Rollback: remove the option.

---
## Part 2. The `OrderLock` unique index is not guaranteed at start-up

### 2.1 Why it matters (READ)
`acquire` relies on a **unique index on `order_locks.key`**: when two first-time requests race to insert, the index makes the loser fail with a duplicate-key error, which it retries against the winner's document. **Without that index both inserts succeed and both requests believe they own the lock**, silently disabling the lock for all four purchase types.

### 2.2 What the code does today (READ and SEARCHED)
- `src/server.js`: `connectDB().then(() => app.listen(...))`. `src/db.js` only calls `mongoose.connect(...)`. No `init()`, `syncIndexes`, `createIndexes` or `autoIndex` setting exists in `src/` (searched).
- Mongoose creates declared indexes in the background after connecting (its default) and reports failure only through an index event. The server starts listening **without waiting** for the index, and a failure (for example a database user without `createIndex` rights) is **not surfaced** and does not stop start-up.
- The tests call `OrderLock.init()` themselves, so no test exercises this gap (NOT TESTED).

### 2.3 Proposal
1. Add `ensureOrderLockIndexes()` to `orderLockService.js`: `await OrderLock.init()`, then read `OrderLock.collection.indexes()` and **throw** unless there is (a) a unique index on `{ key: 1 }` and (b) a TTL index on `{ cleanupAt: 1 }` with `expireAfterSeconds: 0`.
2. In `server.js`, after `connectDB()` and before `app.listen`, call it. On failure log one structured fatal line (no URI, no credentials) and exit with a non-zero code. Rationale: a purchase flow without its lock can create duplicate payable orders, so refusing to start is safer than running unprotected. **Trade-off to decide:** exiting takes the whole API down; the alternative is to start but refuse plan and add-on purchases with 503 until the index exists.
3. Deployment note for the owner: the database user must be allowed to create indexes on first start; run `db.order_locks.getIndexes()` once per environment to confirm.
4. Do not put this in `connectDB()`: the reconcile script deliberately connects with auto-indexing off and must keep doing so.

### 2.4 Tests to write with it (NOT written)
1. **Unit, no database:** pass a fake collection whose `indexes()` returns only `_id` -> `ensureOrderLockIndexes` rejects; returns the indexes when the unique and TTL indexes are present; rejects when the `key` index exists but is **not** unique.
2. **Integration (QA database):** with the real model, `ensureOrderLockIndexes()` resolves.
3. **Start-up wiring:** a test that loads the start-up function with a failing check and asserts it does not call `listen` and sets a non-zero exit code (the start-up code needs to be a small exported function to test this).
4. **Mutation:** drop the check -> test 1 fails.

Risk: low code, but a **behaviour change at start-up** (it can now refuse to start). Needs approval, and the owner's choice in 2.3 item 2.

---
## Approval needed
Explicit approval to change `paymentFulfilmentService.js`, `paymentController.js`, `orderLockService.js` and `server.js`. **None given; nothing was changed.**
