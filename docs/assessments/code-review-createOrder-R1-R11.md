# Code review: createOrder OrderLock, R1 and R11 (changes and regression tests)

Reviewer: QA session (single owner), 2026-12-10. Scope: the uncommitted changes to `paymentController.createOrder`, `orderLockService`, `OrderLock`, `authController.registerCompany`, `app.js` and their tests. **No code was changed by this review** except three tests added to close a gap it found. Evidence levels: **READ** = code, **RAN** = executed in the isolated QA stack, **NOT DEMONSTRATED** = reasoned, not shown.

## A. createOrder + OrderLock, line by line

### A1. Acquisition (`orderLockService.acquire`, lines 73-118) READ, RAN
- One `findOneAndUpdate({key}, pipeline, {upsert, returnDocument:'after'})`. The aggregation-pipeline update decides inside the database, atomically, whether the lock is free (`ownerToken` null or `expiresAt <= $$NOW`) and, only if free, writes the caller's token, increments `fence`, and sets `acquiredAt`, `expiresAt = $$NOW + lifetime`, `cleanupAt`. Otherwise every field keeps its value.
- Ownership test: `doc.ownerToken === ownerToken`. Correct: the caller owns it only if the stored token is its own.
- All times use the database clock (`$$NOW`), so application servers with different clocks cannot disagree. Correct.
- A duplicate-key error (two upserts inserting the same new key) is retried up to 3 times, then throws, never reporting success. Correct, and it is how the real race is resolved.
- `studentId` is written as a `$literal` ObjectId. Verified working (`contention` test, RAN).
- **Finding A-1 (Medium, NOT DEMONSTRATED): the safety of the insert race depends on the unique index on `order_locks.key`, and nothing in the application guarantees that index exists.** `OrderLock` declares it (`unique: true`), but the app relies on Mongoose's default background index build: no `autoIndex`/`init()`/`syncIndexes` anywhere in `src/` (searched), `server.js` starts listening as soon as `connectDB()` resolves, and index-build failures (for example a database user without createIndex rights) are not surfaced. Without the unique index, two simultaneous first-time requests can both insert a lock document and both believe they own the lock, silently disabling the protection for all four purchase types. The tests call `OrderLock.init()` explicitly, so they do not exercise this. Recommendation: `await OrderLock.init()` (and log or fail loudly on error) in `server.js` after `connectDB()`, and have the owner confirm `db.order_locks.getIndexes()` shows a unique index on `key` and a TTL index on `cleanupAt` in every environment.

### A2. Expiry and takeover (`acquire`, `verifyStillOwner`) READ, RAN
- Lifetime 120 s; takeover of an expired lock increments `fence`. The stale owner's token/fence no longer match, so its commit check fails. Verified by the STALE OWNER test (RAN): the stale request answers 409, its order is neither exposed nor recorded, and `order_lock_lost` is logged with the orphan order id.
- `verifyStillOwner` requires matching token and fence and at least `commitMarginMs` (10 s) of lifetime left, judged by the database clock, and moves `state` to `committing`. It does not extend the lifetime. Correct for its purpose.
- TTL index (`cleanupAt`, 1 h grace) only removes long-dead documents; availability never depends on it. Correct.
- **Finding A-2 (Low, documented residual): after the commit check passes there is no deadline on `createPendingPaymentRecord`.** A process that stalls longer than the margin (10 s) between the check and the save could save a record while another request has taken over. Already documented in the service header; the likelihood is low.

### A3. Release (`release`, `withOrderLock`, lines 145-179) READ, RAN
- `deleteOne({key, ownerToken, fence})`: a stale owner cannot delete a newer owner's lock. Failure is logged and swallowed, so the lock then simply expires. Correct.
- `withOrderLock` releases in `finally`, so success, early return, thrown error and timeout all release. Verified for success, reuse, gateway failure, timeout, price change, paid and held branches (`lockCount === 0`, RAN).

### A4. Timeout (`withTimeout`, lines 186-200; use in createOrder) READ, RAN
- Races the gateway call against `razorpayWaitMs` (20 s). A late result or late failure is discarded and cannot become an unhandled rejection (handler attached before the race). The timeout error carries `code: 'ORDER_CALL_TIMEOUT'`, which `createOrder`'s catch maps to 503 `PAYMENT_GATEWAY_TIMEOUT` (RAN). Wait (20 s) + margin (10 s) is well inside the 120 s lifetime.
- The lock is released when the timeout fires, while the abandoned gateway call may still complete later. That produces an unexposed, unrecorded orphan order at Razorpay. This is the documented limit; the tests assert it.
- **Finding A-3 (Low to Medium, READ): `orders.fetch` and `fulfilFromGateway` run inside the lock with no timeout.** Only `orders.create` is bounded. If the gateway hangs on the earlier-order check, the request hangs (as it did before this change) and now also holds the lock; other requests for the same purchase get 409 until it expires (up to 120 s), then one may take over. Early-return branches do not re-check ownership, but they only reuse or report an existing order, they never create one, so no duplicate order results. Recommendation: wrap `orders.fetch` in the same `withTimeout` and answer 503 on timeout.

### A5. Order persistence (`createPendingPaymentRecord`, after the commit check) READ, RAN
- Order of operations: lock, find earlier record, resolve it, `orders.create` (bounded), commit check, save the record, return 201, release. A request that loses its lock never saves. Exactly one pending record per burst (RAN: parallel burst and contention tests).
- If the record save fails after the gateway order was created, the order is orphaned and the caller gets 500. This was already true before the change; the lock is released and a retry creates a new order. Unchanged.
- `PaymentRecord.razorpayOrderId` is unique, but different orders have different ids, so the database itself cannot reject a duplicate purchase; the lock is the only barrier. (Option B in the assessment, a partial unique index, remains available.)

### A6. Branches refactored from direct responses to returned results RAN
The earlier-order logic was moved inside the lock and each `res...` became a returned `{status, body}`. **Review gap found and closed:** the paid and held branches (409 `PAYMENT_ALREADY_APPLIED`, 409 `PAYMENT_PENDING_FULFILMENT`) and the attempted-order branch had no test for the plan path. Three tests were added (`g5-subscription-order-guard.test.js`, now 13 tests, all pass). Mutation checks on the lock (serialisation disabled) fail the contention and burst tests.

### A7. Other observations
- **Observation A-4 (pre-existing, not part of this change, Medium to Low):** when a student sends no `serviceId` but an `amount`, `createOrder` creates a Razorpay order of that amount, with no plan, no lock and no price check (`paymentController.js` lines 400-412). It cannot grant an entitlement (verification needs a matching record), but it lets any logged-in student create arbitrary-amount gateway orders. Recommend the owner decides whether this legacy path is still needed.
- The subscription key uses the key builder's generic `addonId` field for `plan:currency`. Works, but is a semantic stretch; there is no direct unit test of the subscription key (the behaviour is tested end to end).
- Lock acquisition failure (database error) propagates to a 500: fails closed. Good.

## B. R1: `registerCompany` READ, RAN
- Correct: user created, company created; on any company failure the user is deleted before the error is rethrown; a duplicate key on `username` or `email` maps to the same 409 messages as the up-front checks; a cleanup failure is logged without personal data and does not hide the original error.
- **R1-1 (Low):** a process crash between the two writes still leaves an orphan (no transactions); documented.
- **R1-2 (Low):** a cross-collection race (a student and a company registering the same email at the same instant) cannot be stopped by unique indexes; the up-front `isEmailTaken` check narrows but does not remove it. Unchanged.
- Tests (8): forced failure leaves no orphan and a retry works; duplicate email and username map to 409; failed cleanup is logged without the password or email; a real two-request race leaves one user and one company; up-front checks unchanged; unique indexes exist. **Mutation check: removing the cleanup fails 4 of 8, including the real race.** **R1-3 (note):** the real-race test is timing-dependent; if the two requests happen to run one after the other it passes through the up-front check instead. It is a valid check but not a guaranteed trigger of the rollback path on every run; the forced-failure tests are the deterministic ones.

## C. R11: `app.js` flag READ, RAN
- Correct and approved by the user: the route is mounted only when `ENABLE_TEST_MAIL` equals `true` (case-insensitive); anything else, including an unset variable, leaves it unmounted; a warning is logged when it is enabled. Live check: 404 on the restarted QA backend.
- **R11-1 (Low):** `.env.example` (tracked) does not mention `ENABLE_TEST_MAIL` and sets `EMAIL_ENABLED=true`, so a deployment created from the example has email on; the default-off flag is what protects it. Recommend adding `ENABLE_TEST_MAIL=false` with a comment to the example (a documentation change, needs approval).
- **R11-2 (Low):** the unused route and controller files remain, and the controller still contains a hard-coded personal address. Not required for safety now that the route is off by default.
- Tests: the off test passes and fails under the always-register mutation; the on test proves the flag still enables the route with email disabled. The off test's 400 ms wait is no longer needed (the check is now synchronous) but is harmless.

## D. Summary of findings
| Id | Severity | Status | Action needed |
|---|---|---|---|
| A-1 unique index on `order_locks.key` not guaranteed at start-up | Medium | NOT DEMONSTRATED | Approve an `OrderLock.init()` at start-up; owner to confirm indexes in every environment |
| A-3 no timeout on `orders.fetch` / fulfilment inside the lock | Low to Medium | READ | Approve wrapping `orders.fetch` in `withTimeout` |
| A-2 no deadline on the record save after the commit check | Low | documented | None |
| A-4 legacy amount-only order path | Medium to Low (pre-existing) | READ | Owner decision |
| R1-1, R1-2 | Low | documented | None |
| R11-1 `.env.example` | Low | READ | Approve a documentation change |
| Test gap: plan earlier-order branches | n/a | CLOSED (3 tests) | None |
