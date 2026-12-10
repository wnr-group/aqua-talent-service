# Assessment R1: company registration can leave an orphan user

**UPDATE 2026-12-10 (later): option A is IMPLEMENTED locally (uncommitted) on user instruction "Review and address R1 and R11".** `authController.registerCompany` now removes the user if the company record cannot be saved and maps a racing duplicate to the existing 409 messages. Tests: `tests/r1-company-registration.test.js` (8, pass). **Mutation check: with the cleanup removed, 4 of 8 fail, including the real two-request race, so the orphan was REPRODUCED, not only theoretical.** The browser AC-1.4 regression has not been re-run yet. The text below is the original assessment, kept for the record.

Status (original): assessment only. No code changed. Written 2026-12-10 (AT2-QA-001). Verification level is stated per claim:
**READ** = from reading the code, **RAN** = executed in the isolated QA stack, **NOT TESTED** = not exercised.

## 1. Current behaviour (READ)
`authController.registerCompany` (src/controllers/authController.js, about lines 267-327):
1. validates the body (zod), 2. rejects a taken username (409), 3. rejects a taken email via `isEmailTaken` (409),
4. hashes the password, 5. `User.create(...)`, 6. `Company.create({ userId, name, email, status: 'pending' })`,
7. answers 201, then notifies admins. Steps 5 and 6 are two separate writes. **There is no compensating cleanup** if step 6 fails.
Student registration has this protection (G1: up-front checks plus reverse-order rollback); company registration was outside G1.

## 2. How an orphan arises (READ)
If `Company.create` throws after `User.create` succeeded, a `User` with `userType: 'company'` exists with no `Company`.
`Company` has unique `userId` and unique lower-cased `email`, so a failure is realistic when:
- two submissions race past the pre-checks with different usernames but the same email (the second `Company.create` hits the unique email index);
- the database or process fails between the two writes (a process crash cannot be handled without transactions);
- `Company` validation fails after the user was already saved.
The caller then gets 500 "Registration failed. Please try again."

## 3. Consequences (READ unless marked)
- The username stays taken: retrying with the same username returns 409 "Username already taken".
- Login with the orphan user: `authController` login does `company = await Company.findOne(...)` then reads `company.status` with no null check (lines about 141-143). That throws a TypeError, which the outer catch turns into 500 "Server error". (READ, **NOT TESTED**: no orphan fixture exists in the QA tooling.)
- `/auth/me` tolerates a missing company (returns `company: null`), so the orphan is only visible at login.
- The admin never sees the registration: there is no `Company` row to approve.
- No data loss and no security exposure. The impact is a locked-out registrant, a support ticket, and manual database cleanup.

## 4. Likelihood and severity
- Likelihood: **low** in normal use (needs a race on the same email or an infrastructure fault at the wrong moment).
- Impact: **medium** per occurrence (a customer cannot register or log in; support effort).
- Evidence-based severity: **Medium**. The earlier provisional rating of Critical is not supported by anything in the code (no data exposure, no integrity loss across users). It is the product owner's call whether to keep a higher rating, for example if orphans are already seen in production.
- Unknown: whether orphans already exist in production. Production access is out of scope, so this was not checked. A read-only query for the owner or DBA is in section 7.

## 5. Options
| Option | What | Pros | Cons |
|---|---|---|---|
| A (recommended) | Same pattern as G1: map unique-index errors to 409 with the field, and on any failure after `User.create` delete the created user (compensating cleanup) | Small, no infrastructure change, proven pattern in this codebase, testable with the existing harness | Does not cover a process crash between the writes |
| B | MongoDB transaction around both writes | Atomic | Needs a replica set (the QA and many local databases are standalone); production topology unknown; larger change |
| C | Reverse the model so a pending-registration record is written first | No orphan user | Schema and login-flow change; wide impact |
| D | Do nothing; add a one-off orphan report and clean up manually | Zero code risk | The defect remains |

A repair step for existing orphans is separate and needs its own approval (it deletes data).

## 6. Recommendation and test plan
Recommend **A**, plus the read-only orphan report in section 7. Tests: service tests in the style of `tests/g1-registration.test.js` with a forced `Company.create` failure (expect user removed and a clear 4xx/5xx), a duplicate-email race, and a mutation check (remove the cleanup, the test must fail); then the AC-1.4 browser specs as a regression. Rollback: revert the single file change. The change would alter production behaviour of `authController.js`.

## 7. Read-only detection query (for the owner or DBA; not run by QA)
```
db.users.aggregate([
  { $match: { userType: 'company' } },
  { $lookup: { from: 'companies', localField: '_id', foreignField: 'userId', as: 'c' } },
  { $match: { c: { $size: 0 } } },
  { $project: { username: 1, createdAt: 1 } }
])
```

## 8. Approval needed
Explicit approval to change `authController.registerCompany` (production behaviour). No approval has been given. QA changes so far cover G1 (student registration) only.

## 9. Update 2026-12-10: fix implemented and approved; remaining risks (documented, NOT fixed)
The cleanup (option A) was implemented and approved: if `Company.create` fails, the user created just before is deleted, racing duplicates answer the same 409 messages as the up-front checks, and a failed cleanup is logged without personal data. Eight tests cover it (`tests/r1-company-registration.test.js`). Two risks remain, plus one logging risk. None is fixed; each needs its own approval.

**R1-A. Crash window (Low, READ).** The two writes (`User.create`, `Company.create`) are not in a transaction. If the process dies (crash, deploy, kill, power loss) between them, no code runs to clean up, and an orphan user remains: its username is then refused as taken, and there is no company to approve. A failed cleanup (the delete itself failing) leaves the same state, but that case is logged (`registration_cleanup_failed`). Likelihood is low (a window of a few milliseconds), impact is one stuck username. Options: (1) MongoDB transactions, which need a replica set (the QA database is a standalone, so this cannot be tested here); (2) a periodic read-only report using the query in section 7, with a manual or scripted clean-up once approved; (3) accept the risk. The detection query in section 7 works today.

**R1-B. Cross-collection email race (Low, READ).** `isEmailTaken` looks at users, students, companies at registration time, but there is no unique index across collections. A student and a company registering the same email in the same instant can both pass the check. Unchanged by this fix.

**R1-C. Error logging in the catch-all (Low, READ; not demonstrated).** The outer `catch` in `registerCompany` still runs `console.log("Register company error:", error)`, which prints the whole error object. For the duplicate-key cases this is no longer reached (they are mapped to 409 inside the new inner handlers). It is still reached for any other failure (a hashing error, a connection error, a Mongoose validation error). Mongoose validation errors carry the offending field values (for example the email or username) and a duplicate-key error carries the key value, so personal data can reach the server log. The student path (G1) avoids this by logging only an error name and a code. Recommendation, needs approval: log `error.name` and `error.code` only, as `describeRegistrationError` already does for the cleanup. No code was changed for this.
