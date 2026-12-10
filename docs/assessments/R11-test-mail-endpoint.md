# Assessment R11: unauthenticated `GET /api/test-mail`

**UPDATE 2026-12-10 (later): ADDRESSED locally (uncommitted) on user instruction "Review and address R1 and R11".** `src/app.js` now registers `/api/test-mail` only when `ENABLE_TEST_MAIL=true` is set explicitly (off by default in every environment, no files deleted; a variant of option B that does not depend on `NODE_ENV`). Tests: `tests/r11-test-mail-off.test.js` and `tests/r11-test-mail-on.test.js` (pass); mutation check (always register) fails the off test. Confirmed live on the restarted QA backend: unauthenticated GET now returns 404. Anyone who relies on the route must now set the flag. The unused route and controller files remain. The earlier "R11 unchanged" instruction was superseded by this one. Text below is the original assessment.

Status (original): assessment only. **R11 is unchanged** (user instruction). Written 2026-12-10 (AT2-QA-001).
**READ** = from reading the code, **RAN** = executed in the isolated QA stack, **NOT TESTED** = not exercised.

## 1. Current behaviour
- `src/app.js` (about lines 66-71) registers `src/routes/testMailRoutes.mjs` **unconditionally** under `/api` (READ). Nothing limits it to development.
- The route is `GET /api/test-mail` with **no authentication** and no rate limit: `package.json` has no rate-limiting or helmet dependency, and `app.js` applies none (READ).
- `testMailController.testMail` sends a welcome email to the **hard-coded address `eshwarpaygude@gmail.com`** when `EMAIL_ENABLED=true`, ignores the outcome, and always answers HTTP 200 `{ "message": "Triggered email" }` (READ).
- **RAN:** an unauthenticated GET on the QA backend returned HTTP 200. Email is disabled there, so nothing was sent. That is the only live check; sending was not exercised.
- Nothing in the client, e2e tests, scripts or documentation calls this endpoint (READ: search of both repositories).

## 2. Impact (READ; not exercised with email enabled)
On any deployment with `EMAIL_ENABLED=true`, anyone who can reach the API can trigger sends. Because it is a GET, link prefetchers, crawlers, uptime monitors and browser previews can trigger it too.
- Repeated mail to one personal mailbox (nuisance, and it exposes a developer's personal address in the source).
- Mail provider cost and quota use.
- Sender-reputation and rate-limit effects that could delay real transactional mail (password reset, application status).
- No data is read or disclosed, and the recipient cannot be chosen by the caller.

## 3. Likelihood and severity
Likelihood: **moderate** (public path, GET, no controls). Impact: **low to medium**. Provisional severity **Medium** is kept unchanged as instructed; the evidence supports Low to Medium because no data is exposed and the recipient is fixed. Whether production has `EMAIL_ENABLED=true` is **unknown** to QA (configuration is out of scope and `.env` values are not read).

## 4. Options
| Option | What | Pros | Cons |
|---|---|---|---|
| A (recommended) | Stop registering the route and remove the controller and route files | Removes the risk; nothing uses it | A diagnostic is lost (a developer can re-add it locally) |
| B | Register it only when `NODE_ENV !== 'production'` | Keeps a dev tool | Depends on `NODE_ENV` being set correctly everywhere |
| C | Keep it but require an admin token and take the recipient from the caller's own account | Still useful | More code than A or B |
| D | Do nothing; rely on `EMAIL_ENABLED=false` in production | Zero change | Relies on configuration that QA cannot see |

## 5. Recommendation and test plan
Recommend **A** (or B if the owner wants a dev tool). Tests: a service test that `GET /api/test-mail` returns 404 (A) or 404 in production mode and 200 in development (B), using the existing harness; confirm no import breaks start-up; run the full service suite. Rollback: restore the route registration. Immediate no-code mitigation: confirm production has `EMAIL_ENABLED=false` or that the endpoint is blocked at the proxy (owner or ops action).

## 6. Approval needed
Explicit approval to change `app.js` and remove the route (production-affecting). Also a product-owner decision on the severity rating. Neither has been given.
