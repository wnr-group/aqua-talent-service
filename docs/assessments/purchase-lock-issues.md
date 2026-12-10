# Assessment: the two frontend purchase-lock issues (investigation and proposals)

Status: investigation and proposals only. **No frontend change was made for these two issues.** Written 2026-12-10 (AT2-QA-001).
Evidence: **READ** = code, **SIMULATED** = browser test with intercepted payment responses (not acceptance evidence), **NOT TESTED**.

## Background (READ, SIMULATED)
After a payment that may already have been taken (202 PAYMENT_PROCESSING, an unconfirmed or rejected verification, a payment already applied), the client locks the purchase so a second payment cannot start. The lock is the shared hook `usePurchaseGuard` (`locked` state set to true, **no way to set it back**). It is used by the plan purchase, zone unlock, quota unlock and job-credit panels. Checked by `SIM-PLAN-1..10` and `SIM-G5-1..8`.

## Verified backend fact that limits the options (READ)
Every payment route is a `POST` (`routes/paymentRoutes.js`); there is **no endpoint that reports the state of a purchase** (pending, being applied, applied, none). `GET /api/subscription/current` and `/student/subscription` return the account, not payment state. The only authoritative answer about an unpaid or paid order is the create-order call itself, which can also create a new order, so it is not a safe "check".

## Issue 1: "Check status" does not clear the lock
**Behaviour (SIMULATED, `SIM-PLAN-1`):** after "Check status", the account is re-read but every plan Buy button stays disabled until the page is reloaded. Zone, quota and job-credit panels behave the same.
**Impact:** the student cannot start another purchase until they reload, even if the earlier payment has been applied. It fails safe: no double-payment risk. The harm is confusion and a support question. Severity **Low to Medium**.
**Why it was not simply "fixed":** unlocking is only safe when the earlier payment is known to be applied or known not to exist. Today the client cannot know that.

### Options
| Option | Change | Risk | Needs |
|---|---|---|---|
| C (recommended now) | Text only: the locked notice says "reload this page to check again"; keep the lock | None | Nothing but wording |
| A | Add an `unlock()` to the hook and call it after "Check status" **only when the account shows the purchase applied** (plan changed, or the add-on count/zone list changed compared with a snapshot taken before the purchase) | Low; a coincidental account change could unlock early. Does not cover "still processing" | Frontend change in the hook and each panel, tests for every panel; product agreement on the "applied" signals |
| B | New read-only backend endpoint (purchase status by purchase key: none, order open, paid and being applied, applied) and unlock only on `none` or `applied` | Lowest risk, most accurate | Backend and frontend change, tests, and the sandbox to validate real behaviour; product decision |
**Recommendation:** C now; B as the production design if the owner wants Check status to really unlock; A only as an interim.

## Issue 2: stale plan data after a good payment when the account refresh fails
**Behaviour (SIMULATED, `SIM-PLAN-9`):** payment verified, then `GET /student/subscription` fails. The student sees "Subscription activated successfully." and the page alert "Unable to load subscription details. Please try again."; plan Buy buttons stay enabled on stale data (30 in that run; QA accumulates plans).
**Root cause (READ):** `SubscriptionPage.loadData()` and `AuthContext.refreshUser()` both catch and swallow their own errors, so `SubscriptionPurchaseAction.onPaymentSuccess` never throws, and the component's own "your payment went through, reload" branch is unreachable.
**Impact:** the student could start another purchase before reloading. The backend same-plan check (`getSamePlanConflict`) blocks the same plan; a different plan is not blocked. Likelihood low (needs the account call to fail right after a successful payment). Severity **Low**.

### Options
| Option | Change | Risk |
|---|---|---|
| A (recommended) | `loadData` returns whether it succeeded; the page's `onPaymentSuccess` wrapper, on failure, sets a local `refreshFailedAfterPayment` state that disables plan Buy buttons and shows "Your payment went through but we could not refresh your account. Reload the page. Do not pay again." Cleared by a reload. **No change to `usePurchaseGuard`.** | Low; about 20 lines in `SubscriptionPage.tsx`; covered by an updated `SIM-PLAN-9` and a mutation check |
| B | Throw from `loadData` so the existing component branch runs | Changes the page's error handling for all loads |
| C | Leave as is | The window stays open |
**Recommendation:** A.

## What is not covered
Both rely on simulated responses. Real-gateway behaviour needs the separately authorised sandbox.

## Approval needed
Explicit approval for any option other than text-only C (a frontend change, and for B a backend change). None given.
