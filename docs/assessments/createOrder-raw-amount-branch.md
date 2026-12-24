# Assessment: the raw-amount branch of `createOrder`

Status: **investigation and recommendation only. No code was changed.** Written 2026-12-10 (AT2-QA-001).
Expands finding A-4 of `code-review-createOrder-R1-R11.md`.
Evidence levels: **READ** = from the code, **SEARCHED** = a search of both repositories, **NOT VERIFIED** = could not be checked from the repositories.

## 1. What the branch does (READ)
`paymentController.createOrder` (`src/controllers/paymentController.js`, first lines of the function):

```
if (!req.body?.serviceId && isValidAmount(amount)) {
  const order = await razorpay.orders.create({ amount, currency: 'INR' });
  return res.status(201).json({ success: true, order, keyId });
}
```
- Taken when the request has **no `serviceId`** and an `amount` that is a positive integer (paise). `isValidAmount` is only `Number.isInteger(value) && value > 0`: **no upper bound, no price check, no plan**.
- It creates a Razorpay order for that amount in INR, with **no receipt, no notes, no `PaymentRecord`, no order lock, no same-plan check**, and returns it to the caller.
- Reached only through `POST /api/payments/create-order`, which requires a login and the **student** user type (`src/routes/paymentRoutes.js`).

## 2. Every caller found (SEARCHED: both repositories, excluding `node_modules`, `dist`, `artifacts`)
| Where | What it sends | Uses the amount-only form? |
|---|---|---|
| Client `src/services/payment/studentPayment.ts` (line 81, the only real caller of this route) | `{ serviceId, companyId, currency }` | **No**: always sends `serviceId` |
| Client MSW mock `src/mocks/handlers.ts` (line 722) | reads `planId` / `serviceId` | No |
| Client e2e `e2e/simulated/sim-plan-purchase.spec.ts` | intercepts the route, sends nothing itself | No |
| Service tests `tests/g5-subscription-order-guard.test.js`, `tests/g5-subscription-order-hardening.test.js`, `tests/ac-6-5-inactive-plan.test.js` | `{ serviceId, currency }` | No |
| Docs `docs/frontend-zonal-pricing-v2.md` (line 205) | lists the route as "Create Razorpay order for plan purchase" | Not described |
| Scripts, `HTTP` folder, other routes | none | No |

The other three `create-order` endpoints (`/zone-addon/`, `/jobs-addon/`, `/pay-per-job/`) are separate routes and do not use this branch.

**Result: no caller in either repository uses the amount-only form.** **NOT VERIFIED:** third-party or ad-hoc clients (a Postman collection, a script on someone's machine, a deployed older frontend build) cannot be ruled out from the repositories.

## 3. Origin (READ, git history)
The branch is in the first Razorpay commit, `2661aa2` ("Razorpay payment integration with subscription activation", 2026-03-13). It predates the plan-based flow and looks like early scaffolding (an inference; the commit message does not say).

## 4. Impact
- A logged-in student can create Razorpay orders of **any positive amount** (no cap) directly against the merchant account. There is no rate limit on this route.
- It **cannot grant an entitlement**: verification needs a matching `PaymentRecord`, and this branch creates none (per the code review in `code-review-createOrder-R1-R11.md`; not re-tested here).
- Realistic harm: clutter and abuse of the Razorpay order list; a trusted-looking order id for an arbitrary amount; noise when reconciling payments. Severity **Low to Medium**, pre-existing.

## 5. Options
| Option | Change | Trade-off |
|---|---|---|
| **A. Remove the branch** | A request without `serviceId` gets the existing 400 `Valid serviceId is required` | Smallest code, closes the gap. Breaks any unknown external caller of the amount-only form. |
| B. Keep it behind a flag (default off) | Same pattern as `ENABLE_TEST_MAIL` | Keeps the option for a legacy caller; leaves dead code and a flag to manage. |
| C. Keep it with a cap and admin-only | New rule and new tests | Needs a business reason for the endpoint to exist at all. |
| D. Leave it | none | Gap stays open. |

## 6. Recommendation
**Option A**, after one check that needs the owner: in the Razorpay dashboard, look for orders created **without** `notes.serviceId` (this branch sets no notes or receipt, so its orders are easy to tell apart). If none exist since the plan flow went live, nothing uses the branch. Tests to add with the change: a request with only `amount` answers 400 and creates no gateway order; the normal `serviceId` request is unchanged.

Rollback: restore the branch (one block in one function).

## 7. Approval needed
Explicit approval to change `createOrder`. **Not given; nothing was changed.**

---
## 8. Removal plan (added 2026-12-10; the branch is STILL IN PLACE)

### 8.1 Additional caller evidence: client Git history (SEARCHED, all branches)
`git log --all -S"payments/create-order"` finds two client commits: `1b88418` (2026-03-13, the MSW mock only) and `b742f6f` (2026-03-19, `studentPayment.ts`). In both, the request body is `{ serviceId, companyId, currency }`. The only `amount:` lines in those diffs are **response** fields (`amount: number` in a response type, `amount: orderResponse.amount` passed to Razorpay Checkout). **The client has never sent an amount-only request.** The repositories therefore contain no caller, now or in history. What they cannot show: a caller outside the repositories (section 2).

### 8.2 Checks the owner must do BEFORE removal (none has been done)
These need access that QA does not have (the Razorpay dashboard, hosting logs). Record each result in 8.4.
1. **Razorpay dashboard, LIVE mode:** Orders, date range from the first live deployment (or 2026-03-13) to today. Look for orders with an **empty Notes field and no Receipt**. Orders created by `createOrder` for a plan carry a receipt and `serviceId`/`studentId` notes; add-on and pay-per-job orders carry a `type` note. Only this branch produces an order with **neither**.
2. **Same filter in TEST mode** (it shows whether developers used the branch while building).
3. For any order found: note the amount, the creation time, whether a payment was ever attempted, and whether the time matches a developer or a script.
4. **Hosting or API logs, if kept:** requests to `POST /api/payments/create-order` whose body has no `serviceId`. Note how far back the logs go.
5. **Ask the team:** any Postman collection, curl script, mobile app, or older deployed frontend that posts an `amount` to this route.

### 8.3 Decision rule
| Result of the checks | Decision |
|---|---|
| No such orders and no such requests in the retained period, and no team member knows a caller | Proceed with **Option A** (remove). |
| Such orders exist, all unpaid and traced to developers or tests | Proceed with Option A; keep the dashboard list as evidence. |
| Such orders exist from an unknown or real caller | **Do not remove.** Identify the caller first; consider Option B (flag) while it is migrated to the `serviceId` form. |
| Logs are not retained and the dashboard check cannot be done | Option B (flag, default off) as a safe intermediate step, then Option A after one release with no 400s from this route. |

### 8.4 Check record (to be completed by the owner; NOT YET DONE)
| Check | Done by | Date | Result |
|---|---|---|---|
| Dashboard, live, orders without notes and receipt | | | |
| Dashboard, test | | | |
| Hosting/API logs, amount-only requests (retention: ) | | | |
| Team confirmation of external callers | | | |

### 8.5 Implementation plan (for after the checks; needs approval)
1. In `paymentController.createOrder`, delete the `if (!req.body?.serviceId && isValidAmount(amount)) { ... }` block and the `amount`/`isValidAmount` reads that only it uses. A request without `serviceId` then reaches the existing validation and answers **400 "Valid serviceId is required"** (READ; no new message needed).
2. Tests: (a) `POST /create-order` with only `{ amount: 100 }` answers 400 and `stub.state.createCalls` stays empty; (b) with `{ amount: 100, serviceId: <valid plan> }` the plan flow is unchanged and the amount is ignored (price comes from the plan); (c) the existing plan tests still pass. Mutation: restore the block -> (a) fails.
3. Run the full serial backend suite, then the client simulated plan-purchase specs (`SIM-PLAN-*`, which intercept this route, so they are unaffected).
4. Release note: "an amount-only request to create-order now answers 400".
5. **Rollback:** restore the deleted block (one hunk). The logs and dashboard check in 8.2 remain valid for a later retry.

### 8.6 Status
**Plan documented; checks NOT done; branch NOT removed.** Removal waits for the completed record in 8.4 and explicit approval.
