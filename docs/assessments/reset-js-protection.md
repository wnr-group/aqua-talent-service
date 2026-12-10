# Assessment: `scripts/reset.js` and the other destructive scripts

Status: assessment only. Nothing was run. `reset.js`, `seed.js` and `.env` values were **not** executed or read by QA.
Written 2026-12-10 (AT2-QA-001). **READ** = from reading the code, **RAN** = executed, **NOT TESTED** = not exercised.

## 1. Provenance of the working-tree guard (VERIFIED from session transcripts and file times)
The committed `scripts/reset.js` (HEAD 0a7578f) has **no** safeguard. The working tree now differs:
- `scripts/reset.js`: 5 added lines (import of the guard, and a call before `connectDB()`).
- `scripts/resetGuard.js` (new, 77 lines) and `tests/reset-guard.test.js` (new, 10 tests).
These were written at **13:03 IST on 2026-12-10 (07:33Z)** by a **different Claude Code session**: session id `7bcdcda1-a35e-41cb-8710-34d955671633`, working directory `aqua-talent-client`, running in parallel with the QA session. The QA session did not write them.
That session had been given, at 13:00 IST, a pasted prompt saying it was "responsible for both repositories", to "fix approved issues", and listing "Backend risks R1, R11, `createOrder` OrderLock and `scripts/reset.js` protection" as outstanding work, with the rule "Obtain approval before implementing changes that affect unresolved product/business rules".
**Whether the `reset.js` change was authorized is NOT established.** The prompt names `reset.js` protection as outstanding work, but no transcript shows the user approving this specific change, and the QA session's own instructions were assessment only for `reset.js`. Who pasted the prompt (the user, or relayed from another tool) cannot be proven from the files. The user must confirm.
The same session also edited many client files (see the final report and handover) and did not run `reset.js` (its commands are in the transcript: no `reset.js`, `.env`, database or destructive command appears).

## 2. Current risk without the guard (READ)
`npm run reset` loads `.env` (`dotenv`), connects to `MONGODB_URI` through `src/db.js` and runs `deleteMany({})` on about 19 collections (users, students, companies, jobs, applications, payment records, plans, zones, config and more), then re-seeds. The original had no production check, no confirmation, no database-name check. Against a shared or production URI it destroys everything. This was the basis for the earlier "Critical" rating.

## 3. What the added guard does (READ; unit tests RAN: 10 of 10 pass)
`assertResetAllowed(env, argv)` runs **before** any connection and refuses unless all hold: `NODE_ENV` is not `production`; `MONGODB_URI` is set and parseable; scheme is plain `mongodb://` (no `mongodb+srv`); a single host (no comma); the host is loopback (`localhost`, `127.0.0.1`, `::1`); the URI names a database; and the caller passes `--confirm-db=<exact database name>`. Refusal messages never print the URI. The variable name matches what `src/db.js` connects with. Order in `reset.js`: guard first, then `connectDB()` (READ).
**NOT TESTED:** an end-to-end refusal by running `reset.js` itself (not run, by standing rule). The unit tests cover the guard function, not the wiring.

## 4. Remaining risks
1. **Loopback is not proof of a local database.** An SSH tunnel, a port-forward or a database proxy to a shared or production server also appears as `localhost`. The `--confirm-db` flag is the only remaining barrier. Medium.
2. **`seed.js` is destructive and weakly guarded.** It runs `deleteMany({})` on users, companies, students and jobs and refuses only when `NODE_ENV === 'production'` (READ). A shell with a production `MONGODB_URI` and `NODE_ENV` unset would wipe production users. `seed-pricing-and-zones.js` has the same style of check and also uses `deleteMany`; `scripts/remove-company-spotlight.js` also contains `deleteMany`. The latter two were **not reviewed in detail**. **High**, and now the weakest of the destructive scripts. QA is also forbidden to run `seed.js`.
3. The guard exists only in the working tree (uncommitted). If it is not committed, it protects only this machine.
4. Habit risk: `--confirm-db=<name>` can be pasted from history.
5. No operations-level control was assessed (database user permissions, network rules, backups).

## 5. Evidence-based rating
Original: Critical. With the guard, for `reset.js` itself: **Low to Medium** (needs a tunnel plus a deliberate confirmation). For the destructive scripts as a group: **High** until `seed.js` and the other scripts get an equivalent guard.

## 6. Options
| Option | What | Notes |
|---|---|---|
| A (recommended) | Keep the guard after the owner confirms provenance and reviews it; reuse the same module in `seed.js`, `seed-pricing-and-zones.js` and `remove-company-spotlight.js` | Small; consistent |
| B | Add a database-name allow-list or pattern (for example names ending `_test`, `_dev`, `_local`, `_qa`) or an explicit `ALLOW_DB_RESET=1` | Closes the tunnel gap |
| C | Remove the destructive npm scripts from production images and deployments | Ops change |
| D | Least-privilege database users and backups (owner or DBA) | Not a code change |
| E | Discard the guard and leave `reset.js` as it was | Not recommended |

## 7. Test plan (after approval)
Guard unit tests (exist); add tests that each script refuses before connecting, by spawning it with a safe fake `MONGODB_URI` that is **not** read from `.env` (for example a remote-looking address that must be refused before any connection); an allow-list test if B is chosen. A guard-removed mutation check. Never run a script against a real database.

## 8. Approval needed
(1) The owner confirms who made the change and whether it is approved and may stay; (2) approval to extend the guard to the other destructive scripts; (3) approval before anything is committed. None of these has been given.
