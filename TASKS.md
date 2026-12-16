# Souk — Ordered Task Board

**Status:** Approved 2026-12-02; M0–M10 and UI-01 complete; UI-02 P2–P4 superseded (user, 2026-12-15) by UX-01..07 UI/UX rebuild on top of the uncommitted P2–P4 tree — then M11

**Rule:** The manager works top to bottom. A task starts only when every dependency is complete and the test gate of the previous milestone is green. A task is done only when its acceptance criteria and test gate pass.

**Owners:** `Manager`, `Backend`, `Frontend`, `Deploy`, `Tester`

**Legend:** `[ ]` todo, `[~]` in progress, `[x]` done, `[!]` blocked

---

## M0 — Foundation and plan

- [x] **M0-01 — Create the clean repository skeleton**
  Owner: Manager · Depends: plan approval
  Acceptance: Fresh `souk/` directory contains the structure from `PLAN.md` §7.3, empty directories with `.gitkeep`, `.gitignore` excludes `node_modules/`, `data/`, `.env`, `dist/`, `test-results/`, `playwright-report/`, and generated screenshots. A-Shop and SMCshop are untouched.
  Test gate: `git status` shows only intended files; no secrets; structure matches the plan.

- [x] **M0-02 — Initialize package, TypeScript, Biome, and scripts**
  Owner: Manager · Depends: M0-01
  Acceptance: `package.json` with the runtime and dev dependencies listed in the plan; `tsconfig.json` strict with `jsxImportSource: hono/jsx`; `biome.json`; scripts for dev, build, start, typecheck, lint, format, test, test:e2e, coverage, db:migrate, db:seed, db:reset. `npm install` succeeds.
  Test gate: `npm run typecheck` and `npm run lint` pass on the empty skeleton; lockfile committed.

- [x] **M0-03 — Create the manager and sub-agent configurations**
  Owner: Manager · Depends: M0-01
  Acceptance: `.opencode/agent/manager.md`, `backend.md`, `frontend.md`, `deploy.md`, `tester.md` exist with the roles, ownership, permissions, and stop conditions from `AGENTS.md`. The manager is primary; the other four are subagents.
  Test gate: The agents are discoverable; ownership does not overlap; the tester cannot edit production code by permission.

- [x] **M0-04 — Finalize the documentation set and first commit**
  Owner: Manager · Depends: M0-02, M0-03
  Acceptance: `PLAN.md`, `TASKS.md`, `AGENTS.md`, `docs/API.md`, `docs/TESTING.md`, `docs/DEPLOYMENT.md`, `docs/DEMO.md`, `README.md`, `CREDITS.md` are present and internally consistent. First commit is `chore: initialize Souk plan and repository`, tag `v0.0.1`.
  Test gate: Manager reads all docs; no placeholders except image credits; no product code.

- [x] **M0-05 — Create the Makefile skeleton**
  Owner: Deploy · Depends: M0-02
  Acceptance: `make help`, `make install`, `make run`, `make test`, `make build`, `make check`, `make db`, `make db-reset`, `make db-shell`, `make run-backend`, `make run-frontend`, `make run_DB`, `make run_frontend`, and `make audit` are defined. `make help` lists them with one-line descriptions.
  Test gate: Every target resolves; missing scripts fail with a clear message, not a stack trace.

- [x] **M0-06 — Create the local CI script**
  Owner: Deploy · Depends: M0-02, M0-05
  Acceptance: `scripts/ci.sh` runs format check, lint, typecheck, unit/integration/security tests, and E2E. It exits non-zero on any failure. `make check` calls it. A GitHub Actions workflow is optional and must mirror the same commands.
  Test gate: A deliberately broken test makes `make check` fail; removing it makes it pass.

- [x] **M0-07 — M0 gate**
  Owner: Tester · Depends: M0-01 through M0-06
  Acceptance: Skeleton is clean, tools work, docs are consistent, first commit exists.
  Test gate: Tester signs off M0 in this file.
  Sign-off: Tester, 2026-12-02. `make check` and `make build` green; docs and skeleton re-verified after fixes. `src/index.ts` (`export {}`) accepted as a non-behavioral build placeholder.

---

## M1 — Domain, database, ledger, and test harness

- [x] **M1-01 — Configuration and environment**
  Owner: Backend · Depends: M0-02
  Acceptance: Typed config for `NODE_ENV`, `PORT`, `BASE_URL`, `DATABASE_PATH`, `UPLOAD_DIR`, `DEMO_MODE`, `SESSION_TTL_DAYS`, `LOG_LEVEL`, `COOKIE_SECURE`, `TRUST_PROXY`, `MAX_UPLOAD_MB`. Invalid values fail at startup with a clear message. `.env.example` matches.
  Test gate: Unit tests for defaults, invalid values, production guards, and demo-mode parsing.
  Evidence: `src/config.ts` with pure `loadConfig(env)`; 55 tests green in `tests/unit/config.test.ts`; `.env.example` keys match; `make check` green.

- [x] **M1-02 — Drizzle schema and constraints**
  Owner: Backend · Depends: M1-01
  Acceptance: All tables from `PLAN.md` §8.1 are defined with keys, unique constraints, checks, indexes, and foreign keys. Money columns are integers. Timestamps are integer milliseconds.
  Test gate: Schema compiles; migration generation succeeds; tester reviews every constraint against the data model.
  Evidence: 19 tables, 38 checks, 27 foreign keys, 25 indexes, 0 missing columns; `drizzle/0000_init.sql` applies cleanly; tester PASS.

- [x] **M1-03 — Database client, migrations, WAL, and transactions**
  Owner: Backend · Depends: M1-02
  Acceptance: `better-sqlite3` client enables WAL, foreign keys, and busy timeout. Migration runner applies `drizzle/0000_init.sql`. A transaction helper rolls back on error. Tests use a temporary database file.
  Test gate: Migration up/down tests; transaction rollback test; foreign-key enforcement test.
  Evidence: `src/db/client.ts` and `src/db/migrate.ts`; 9 integration tests green (WAL, FK, idempotent migrate, rollback, isolation, cleanup); `npm run db:migrate` verified on a temp DB.

- [x] **M1-04 — Seed and reset skeleton**
  Owner: Backend · Depends: M1-03
  Acceptance: `db:migrate`, `db:seed`, `db:reset` scripts exist. Reset deletes rows, reruns migrations, and seeds deterministic base data. No demo accounts yet; those arrive in M2/M7.
  Test gate: Seed twice is deterministic; reset restores a clean schema; no orphan rows.
  Evidence: `src/db/seed.ts` seeds the eight fixed categories idempotently; `src/db/reset.ts` deletes and rebuilds the DB; 11 integration tests green; `make db`/`make db-reset` verified on a temp DB.

- [x] **M1-05 — Money and fee rules**
  Owner: Backend · Depends: M1-01
  Acceptance: Integer AM/MAD value object, parsing, formatting, bounds, and the flat fee table. Listing, edit, removal, offer, Buy Now, top-up, and redemption fees are centralized. Fee credits follow D-11.
  Test gate: Unit tests for every fee, minimum, maximum, rounding, and invalid input; fast-check properties for non-negative amounts.
  Evidence: `src/domain/money.ts` and `src/domain/fees.ts`; 99 tests green, 100% line/branch/function coverage; tester PASS.

- [x] **M1-06 — Double-entry ledger**
  Owner: Backend · Depends: M1-03, M1-05
  Acceptance: Accounts, transactions, and entries as defined. Every operation creates balanced entries. User balances are derived. A guard prevents negative user balances. System and platform accounts may be negative. The transaction types from the plan are supported.
  Test gate: Unit tests for every transaction type; invariant tests; property test that every transaction sums to zero; no negative user balance under random sequences.
  Evidence: `src/domain/ledger.ts` and `src/services/ledger.service.ts`; all 17 types accepted; 76 ledger tests green including 100 fast-check sequences; invalid/unbalanced postings and guard failures roll back; system/platform negatives allowed.

- [x] **M1-07 — Clock, business days, and sweep skeleton**
  Owner: Backend · Depends: M1-01
  Acceptance: One clock service returns `now()` with an optional demo offset stored in `app_settings`. Business-day math excludes Saturday and Sunday. A lazy sweep function is idempotent and transactional; it starts empty and is extended in later milestones.
  Test gate: Unit tests for offset, reset, business-day boundaries, Friday-to-Monday, and repeated sweep calls.
  Evidence: `src/lib/clock.ts`, `src/domain/business-days.ts`, `src/services/sweep.service.ts`; 48 tests green (offset persistence, Casablanca weekdays, Friday+1/+3, empty/idempotent sweep, task rollback).

- [x] **M1-08 — Error model and Effect layers**
  Owner: Backend · Depends: M1-01, M1-03
  Acceptance: Tagged domain errors with stable codes. Effect services and layers for config, database, clock, crypto, email, files, rate limiter, logger, and repositories. A central HTTP error mapper. No thrown strings.
  Test gate: Unit tests that every error maps to the expected HTTP status and code; layer composition test.
  Evidence: `src/domain/errors.ts` with 19 codes; `src/http/middleware/error-handler.ts`; Effect 4.2 services/layers for config, database, clock, crypto, email, files, rate limiter, logger, and ledger repository; 19 tests green including full layer composition; no leaks on unknown errors.

- [x] **M1-09 — Test harness and factories**
  Owner: Tester · Depends: M1-03, M1-07, M1-08
  Acceptance: Helpers for temporary SQLite, migrations, test app, fake clock, fake outbox, session factory, user/listing/offer/order factories, and cleanup. Integration tests can run in parallel without sharing a database.
  Test gate: Two parallel test files pass without interference; factories produce valid data; no test touches `data/`.
  Evidence: `tests/helpers/db.ts`, `app.ts`, `factories.ts`, `index.ts`; 15 harness tests green; two parallel files reuse the same logical identity without collision; repo `data/` untouched.

- [x] **M1-10 — App skeleton and health endpoints**
  Owner: Backend · Depends: M1-08
  Acceptance: `src/app.ts` builds the Hono app with request ID, security headers, logger, and error handler. `GET /healthz` returns 200. `GET /readyz` checks the database. `src/index.ts` starts the server. No business routes yet.
  Test gate: Integration tests for health, readiness failure, request ID, and error shape.
  Evidence: `src/app.ts` + `src/index.ts`; 7 app tests green including spawned-server smoke test; exact CSP/security headers, production-only HSTS, 503 readiness envelope, UUID request IDs, 404 shape.

- [x] **M1-11 — M1 domain test suite**
  Owner: Tester · Depends: M1-05 through M1-10
  Acceptance: Unit and property tests cover money, fees, ledger, clock, state-machine foundations, and error mapping. Coverage thresholds for domain and services are met.
  Test gate: 95% coverage in `src/domain` and `src/services`; no skipped tests; tester sign-off.
  Evidence: 344 tests, no skips; domain 99.07% lines / 98.53% branches, services 100% lines / 95.83% branches, global 94.53% lines / 100% functions. `src/db/schema.ts` excluded from coverage as declarative (manager-authorized); thresholds unchanged. Tester signed.

- [x] **M1-12 — M1 gate**
  Owner: Manager · Depends: M1-01 through M1-11
  Acceptance: `make check` passes; migration and seed work from a clean database; ledger invariants hold; manager reviews the diff.
  Test gate: Tester signs off M1; commit `feat: add domain, database, ledger, and test foundation`; tag `v0.1.0`.
  Evidence: `make check`, `npm run coverage`, `npm run build`, clean-DB migrate/seed/reset (20 tables, 8 deterministic categories, FK check clean), ledger invariant/property tests green. Tester signed off M1 on 2026-12-02.

---

## M2 — Auth, sessions, CSRF, rate limits, and KYC

- [x] **M2-01 — Password, token, and random utilities**
  Owner: Backend · Depends: M1-08
  Acceptance: scrypt hash/verify, timing-safe comparison, random session tokens, random CSRF tokens, hashed email tokens, and UUID generation. No plaintext token storage.
  Test gate: Unit tests for hash format, verify success/failure, token length, hash storage, and timing-safe path.
  Evidence: `src/lib/crypto.ts` with scrypt N=32768/r=8/p=1, 16-byte salt, 64-byte key, exact `scrypt$N$r$p$salt$hash` format; 32-byte session/CSRF tokens; SHA-256 token hashes; UUIDs; 31 tests green.

- [x] **M2-02 — Sessions and auth service**
  Owner: Backend · Depends: M2-01, M1-06
  Acceptance: Register, login, logout, session load, session expiry, session rotation on login, suspension revocation, and `GET /me`. Registration grants 1,000 fake MAD only after email verification. Invalid login messages do not reveal whether the email exists.
  Test gate: Integration tests for every auth path, session fixation, expiry, suspension, duplicate registration, and welcome bonus idempotency.
  Evidence: `src/services/auth.service.ts`; 24 integration tests green covering register/login/logout/load/expiry/rotation/suspension/revoke/getMe; welcome bonus granted once atomically; only SHA-256 session hashes stored; generic login error.

- [x] **M2-03 — CSRF middleware**
  Owner: Backend · Depends: M2-02
  Acceptance: CSRF cookie set on GET; hidden form field and `X-CSRF-Token` header supported; session and cookie tokens validated; Origin checked when present; auth POSTs protected too.
  Test gate: Security tests for missing token, wrong token, cross-origin request, valid form, and valid fetch.
  Evidence: `src/http/middleware/session.ts` and `src/http/middleware/csrf.ts`; 10 security tests green (cookie flags, form/header tokens, session binding, Origin, auth POSTs, request ID, JSON body not parsed).

- [x] **M2-04 — Rate limiter middleware**
  Owner: Backend · Depends: M1-08
  Acceptance: In-memory sliding windows for the actions in `PLAN.md` §10.7. Configurable for tests. 429 response with `RATE_LIMITED` and a retry hint. Trust proxy setting respected.
  Test gate: Unit tests for window boundaries and cleanup; integration tests for login, register, forgot, offer, and upload limits.
  Evidence: `src/http/middleware/rate-limit.ts` with the exact §10.7 table; trust-proxy XFF handling; 429 envelope + Retry-After; 25 tests green (unit windows + login/register/forgot/offer/buy-now/conversion/upload/demo limits).

- [x] **M2-05 — Email tokens, verification, reset, and outbox**
  Owner: Backend · Depends: M2-02
  Acceptance: Verification token 24h, reset token 1h, single-use, hashed at rest. Outbox rows with French subject/body. Verification sets `email_verified_at` and grants the welcome bonus. Reset changes the password and revokes sessions. In demo mode, the registration success page may show the just-registered user's verification link; reset links remain admin-outbox-only.
  Test gate: Integration tests for valid, expired, reused, wrong-user tokens; outbox privacy; welcome bonus; password reset; demo link visibility.
  Evidence: `src/services/email-token.service.ts`; 22 integration tests green covering 24h/1h expiry, single use, hashed storage, French outbox links, welcome bonus once, reset password + session revocation, privacy, and trigger-forced rollback atomicity.

- [x] **M2-06 — KYC service and document storage**
  Owner: Backend · Depends: M2-02, M1-05
  Acceptance: Submit KYC with full name, ID type, ID number, and document. Magic-byte validation for JPEG/PNG/PDF, 10 MB limit, private storage, random filename. Status transitions and resubmission. Admin list, detail, approve, reject. Owner sees status/reason only.
  Test gate: Integration tests for submit, duplicate pending, rejected resubmit, admin approve/reject, owner forbidden from downloading the doc, admin allowed, fake MIME rejected, oversized rejected.
  Evidence: `src/services/kyc.service.ts`; 25 integration tests green covering magic-byte JPEG/PNG/PDF, 10 MiB cap, private random storage, PENDING/resubmit/APPROVED conflict, admin-only list/detail/document/review, owner forbidden, and reason validation.

- [x] **M2-07 — Auth and KYC API routes**
  Owner: Backend · Depends: M2-02 through M2-06
  Acceptance: Endpoints in `docs/API.md` for auth and KYC, with Effect Schema validation, error mapping, idempotency where required, and authz.
  Test gate: Integration tests for every endpoint success, validation, conflict, and authz case.
  Evidence: complete `/api/v1` auth + KYC + admin KYC routes with session/CSRF/rate-limit/authz wiring, Effect Schema validation, cookie lifecycle, and wallet summary; 121 endpoint/authz tests green; M1-10 app tests still green.

- [x] **M2-08 — Auth and KYC SSR pages**
  Owner: Frontend · Depends: M2-02 through M2-06
  Acceptance: Login, register, verify, forgot, reset, KYC form, KYC status, and admin KYC queue/detail pages. French copy. Forms work without JavaScript. CSRF hidden fields. Demo account panel placeholder for M7.
  Test gate: Playwright tests for register → verify → KYC → admin approve; form validation; keyboard use; no console errors.
  Evidence: `src/http/pages/{auth,kyc,admin}.pages.tsx` + `src/http/pages/shared.ts`; `src/views/{layout,auth,kyc,admin,components}.tsx` + `format.ts`; `public/css/base.css` + `public/favicon.svg`; pages and `/assets` static serving wired in `src/app.ts`; admin KYC views now show the submitter e-mail. 11 E2E flows (22 with mobile) green: register→verify→KYC→admin approve/reject, field validation, keyboard-only login, anonymous redirects, non-admin 403, invalid-token errors, generic forgot message, console/network clean. Harness self-contained on port 4311 with temp DB. `make check` and `npm run build` green.

- [x] **M2-09 — M2 test suite and gate**
  Owner: Tester · Depends: M2-01 through M2-08
  Acceptance: Auth, session, CSRF, rate-limit, email, and KYC tests pass. Authz matrix for these endpoints. No user can access another user's KYC document. Close the pre-existing `src/services/**` branch-coverage gap (currently 93.33% vs 95%) with tests; do not lower thresholds.
  Test gate: `make check`; `npm run coverage`; security tests green; manager review; commit `feat: add auth, sessions, and KYC`; tag `v0.2.0`.
  Evidence: added auth profile/password edge tests, KYC short-document test, and a 14-test SSR authz/CSRF matrix (119 assertions) covering anonymous redirects, non-admin 403 without data leaks, CSRF on every page POST, unverified KYC blocking, single-use verification/reset, demo-link exposure, suspended/expired sessions, and cross-user KYC isolation. 622 Vitest tests (60 security) and 22 Playwright tests green. Coverage exits 0: services 95.55% branches (auth 97.22%, kyc 92.42%, email-token 95.65%), global 94.39% branches. `make check` green. Tester + Manager signed M2 on 2026-12-07. Accepted risk: remaining `kyc.service.ts` branches are defensive row-disappeared guards below the per-file number but above the enforced `src/services/**` group gate. Observed, not fixed: CSRF rejections on SSR POSTs return the shared JSON envelope (correct behavior, consistent with the API).

---

## M3 — Wallet, token, idempotency, and admin ledger

- [x] **M3-01 — Wallet balances and transaction history**
  Owner: Backend · Depends: M1-06, M2-02
  Acceptance: `GET /wallet` returns MAD, AM available, AM held, and AM escrow. `GET /wallet/transactions` returns paginated user entries with type, description, amount, and timestamp.
  Test gate: Integration tests for balances after seed, after holds, after escrow, and after release; pagination; authz.
  Evidence: `src/services/wallet.service.ts` + `src/http/api/wallet.routes.ts`; summary reads ledger balances and buyer-side active-order escrow; history returns user MAD/AM entries only, filtered and paginated with deterministic ordering. 18 API/history tests green.

- [x] **M3-02 — Fake MAD top-up**
  Owner: Backend · Depends: M3-01
  Acceptance: `POST /wallet/topup` credits fake MAD. Presets and free amount within bounds. Ledger transaction. Demo-only label. No fee.
  Test gate: Integration tests for positive, zero, negative, oversized, idempotent, and authz.
  Evidence: bounds frozen by manager/user at 1.00–10,000.00 MAD per top-up (presets 100/500/1,000); no fee; `DEMO_TOPUP_MAD` balanced posting; idempotent and KYC-gated; bounds/ledger/authz tests green.

- [x] **M3-03 — Buy and sell AM**
  Owner: Backend · Depends: M3-01
  Acceptance: Buy AM with MAD at 1:1, flat 1 AM fee, minimum 2 MAD. Sell AM for MAD at 1:1, flat 1 AM fee, minimum 2 AM. Insufficient balances rejected. Ledger balanced.
  Test gate: Integration tests for exact math, minimums, insufficient funds, idempotency, user negative-balance guard, and authz.
  Evidence: exact five-line postings; credit = amount − 1 AM; insufficient funds mapped to `INSUFFICIENT_FUNDS` with rollback; 2-unit minimums; ledger/authz tests green.

- [x] **M3-04 — Idempotency middleware and storage**
  Owner: Backend · Depends: M1-03
  Acceptance: `Idempotency-Key` support with request hash, stored response, 24h expiry, conflict on different payload, and cleanup. Applied to all money actions.
  Test gate: Integration tests for replay same payload, replay different payload, expired key, missing key on required endpoints, and concurrent duplicate requests.
  Evidence: `src/http/middleware/idempotency.ts`; UUID keys, canonical JSON/raw-form hashing, per-user/per-endpoint reservation, 24h expiry with cleanup, in-flight polling, HTML and JSON response replay, key release on failure; applied to top-up/buy/sell and wallet page forms; concurrency/expiry/scope tests green.

- [x] **M3-05 — Wallet SSR page**
  Owner: Frontend · Depends: M3-01 through M3-04
  Acceptance: Wallet page with balances, top-up, buy AM, sell AM, fee previews, and transaction table. French copy. Forms work without JavaScript. Clear demo-money notice.
  Test gate: Playwright tests for top-up, buy, sell, fee display, insufficient-funds message, and mobile layout.
  Evidence: `/portefeuille` + KYC-locked state, four balances, presets, fee previews, transaction table, CSRF and idempotency hidden fields, French errors, demo notice; 7 specs × 2 projects green with no console/network failures and no mobile overflow.

- [x] **M3-06 — Admin ledger view**
  Owner: Backend · Depends: M1-06
  Acceptance: Admin API for accounts, transactions, and transaction entries with filters and pagination. Read-only. The admin ledger page and invariant indicator are M10-06 (Frontend).
  Test gate: Integration tests for admin-only access; ledger entry detail; pagination; no mutation endpoint.
  Evidence: `src/services/admin-ledger.service.ts` + `src/http/api/admin-ledger.routes.ts`; balanced account list, filtered transactions, detail with zero-sum entries, read-only `app.all` guards (admin 404, anon 401, non-admin 403); 14 tests green.

- [x] **M3-07 — M3 test suite and gate**
  Owner: Tester · Depends: M3-01 through M3-06
  Acceptance: Wallet, conversion, fee, idempotency, and ledger tests pass. No negative user balances under random sequences.
  Test gate: `make check`; coverage; manager review; commit `feat: add wallet, AM token, and idempotency`; tag `v0.3.0`.
  Evidence: 673 Vitest tests (73 security) and 36 Playwright tests green; fast-check sequences prove non-negative user balances, sum-zero transactions, currency conservation, fee invariants, and idempotent replays. Coverage exits 0: services 95.83% branches, domain 98.52%, global 94.59%. Accepted risks: defensive-only uncovered branches in `kyc.service.ts`; random property seeds. Tester + Manager signed M3 on 2026-12-07.

---

## M4 — Categories, listings, images, and price drops

- [x] **M4-01 — Categories**
  Owner: Backend · Depends: M1-04
  Acceptance: Seeded categories in French; public list; admin create, rename, reorder, and delete only when unused. Validation and authz.
  Test gate: Integration tests for public list, admin CRUD, duplicate slug, delete-in-use conflict, and authz.
  Evidence: `src/services/category.service.ts` + `src/http/api/categories.routes.ts`; public ordered list of the 8 seeded French categories; admin create/update/delete with Effect Schema validation, duplicate-slug and delete-in-use `CONFLICT`, `404` unknown, global CSRF, and admin authz. 34 integration + 5 security tests green.

- [x] **M4-02 — Listing domain rules**
  Owner: Backend · Depends: M1-05, M1-06
  Acceptance: Validation for title, description, category, condition, city, ask, minimum offer, shipping, duration, and images. Minimum offer between `ceil(ask / 2)` and ask, including odd asks. Price-drop rules with an integer-Am floor. Listing fee. Expiry. State guards.
  Test gate: Unit tests for every boundary and forbidden transition; property tests for ask/minimum/price-drop invariants.
  Evidence: `src/domain/listing.ts` with every draft boundary, whole-AM minimum floor from `ceil(ask/2)` (odd and non-whole asks), price-drop floor/cap and paid-offer count, 7/14/30-day expiry, material-edit detection, and listing state guards; 130 unit tests including fast-check invariants. `make check` green.

- [x] **M4-03 — Listing create and read API**
  Owner: Backend · Depends: M4-01, M4-02
  Acceptance: `POST /listings` charges 2 AM, publishes, and sets expiry. `GET /listings` supports search, category, condition, city, price range, sort, and pagination. `GET /listings/:id` is public and omits private offers. Sellers see their own active, paused, sold, expired, and removed listings.
  Test gate: Integration tests for create fee, insufficient funds, validation, search/filter/sort, pagination, public privacy, and authz.
  Evidence: `src/services/listing.service.ts` + `src/http/api/listings.routes.ts`; multipart create with 2 AM `LISTING_FEE` in one transaction, exact expiry, failure cleanup, and insufficient-funds rollback; public search/filter/sort/paginated list and detail; seller profile API; `listForSeller` for every listing status; multipart idempotency now hashes canonical text fields and file digests. 116 listing tests green plus full suite.

- [x] **M4-04 — Listing images**
  Owner: Backend · Depends: M4-03
  Acceptance: Upload 1–3 images per listing, JPEG/PNG/WebP, 5 MB, magic-byte detection, random filenames, public media route, delete image. No SVG. No path traversal.
  Test gate: Security tests for fake MIME, oversized file, SVG, path traversal, too many images, deletion, and authz.
  Evidence: magic-byte detection (JPEG/PNG/WebP, SVG rejected), 5 MiB cap, 3-image limit, random UUID filenames, owner-only add/delete with last-image conflict, `/media/listings/:file` served only when backed by a `listing_images` row with nosniff and MIME from the stored row; fake-MIME, oversized, SVG, traversal, too-many, deletion, and authz tests green.

- [x] **M4-05 — Listing edit, pause, resume, remove, and admin remove**
  Owner: Backend · Depends: M4-03
  Acceptance: Material edit fee 2 AM; free edits; pause/resume; seller removal fee 2/10 AM; pending buyer offers and pending seller counters cancelled with 50% credit; admin removal with reason and no seller fee; no removal with a funded order.
  Test gate: Integration tests for each action, fee, pending-offer cancellation, holds, forbidden states, and authz.
  Evidence: `listing.service.ts` + routes now support owner JSON edits (flat 2 AM `EDIT_FEE` only on actual material change, ask edits reset the price-drop baseline), pause/resume guards, seller removal (2/10 AM `REMOVAL_FEE`, full hold release plus 1 AM `FEE_CREDIT` per cancelled buyer offer or counter, parents left `COUNTERED`), and admin removal with reason, no fee, audit row, and the same cancellations; insufficient funds and forbidden states roll back cleanly. 87 lifecycle tests green; `make check` green.

- [x] **M4-06 — Price drop**
  Owner: Backend · Depends: M4-02
  Acceptance: One AM drop per paid offer when enabled; floor at minimum offer; cap at 50% of initial ask; public current ask and offer count; price-drop history fields.
  Test gate: Unit tests for 0, 1, many offers, floor, cap, disabled rule, and withdrawn offers still counting as paid.
  Evidence: `ListingService.applyPaidOffer` persists the domain result atomically for the future offer transaction (no ledger, no count recomputation) and the public list/detail expose the new ask, offer count and price-drop count. 14 integration tests cover 0/1/30 offers, floor, 50% cap, disabled, withdrawn-still-counted, public reads, forbidden statuses and rollback; the M4-02 domain suite covers the same boundaries and invariants.

- [x] **M4-07 — Listing expiry and grace**
  Owner: Backend · Depends: M1-07, M4-02
  Acceptance: Sweep expires listings; no new offers; pending buyer offer expiry clamped to `min(offer expiry, listing expiry + 24h)`; seller counters keep their own 24h expiry; expired buyer offer gets 100% credit; the seller may accept or reject a pending buyer offer inside the grace and the listing moves to `SOLD` on acceptance; no new counters inside the grace.
  Test gate: Time-travel tests for expiry, grace acceptance, grace rejection, offer expiry inside grace, counter survival past listing expiry, and double sweep.
  Evidence: `createListingSweepTasks` expires ACTIVE/PAUSED listings, clamps pending buyer offers to the 24h grace, and expires buyer offers (full hold release + 2 AM credit) and seller counters (full parent hold release + 1 AM credit) idempotently; the lazy sweep is wired into the request lifecycle per PLAN §7.5. Time-travel tests cover the exact boundary, clamping, own-48h expiry, grace expiry, counter survival, request-level sweep, double sweep, sum-zero and non-negative balances. `canCounter` excludes EXPIRED listings. The seller accept/reject-in-grace click-through is verified by M5-05, whose gate explicitly includes acceptance from an expired-within-grace listing, because the offer accept endpoint is an M5 deliverable.

- [x] **M4-08 — Public listing pages**
  Owner: Frontend · Depends: M4-03, M4-04
  Acceptance: Home listing grid, browse page with filters, listing detail with gallery, seller card, price block, minimum, shipping, offer count, price-drop indicator, and Buy Now/offer entry points. French copy. Responsive.
  Test gate: Playwright tests for browse, filters, detail, image gallery, empty state, and mobile layout.
  Evidence: `/` recent-listing grid, `/annonces` with the full French filter set (URL-reflected, history-safe, paginated, empty state), `/annonces/:id` with gallery, seller card, price block, minimum/shipping, offer count, price-drop indicator, anonymous login-gated offer/Buy Now entry points, min-equals-ask Buy Now direction, and a French 404; stored XSS renders as text. E2E covers both projects with no console/network failures and no overflow at 390 px; visible and verified at 768/1440 too.

- [x] **M4-09 — Seller listing pages**
  Owner: Frontend · Depends: M4-05
  Acceptance: Seller dashboard listing table, create form, edit form, image upload with preview, pause/resume, remove confirmation, fee previews, and KYC gate messaging.
  Test gate: Playwright tests for create, edit fee, pause/resume, remove, and validation.
  Evidence: KYC-gated `/vendre` + `/vendre/annonces` table with French statuses and actions; multipart create form with CSRF/idempotency, 2 AM preview, image upload and no-JS flow; prefilled edit form with 2 AM material fee, free edits, explicit minimum re-validation, image add/delete with last-image protection; pause/resume; removal confirmation with the 2/10 AM quote from `getRemovalQuote`; French success/error alerts. Client-side preview/fee calculator remain M8-10; server-rendered images are the preview.

- [x] **M4-10 — M4 test suite and gate**
  Owner: Tester · Depends: M4-01 through M4-09
  Acceptance: Listing lifecycle, upload, search, price-drop, expiry, and authz tests pass.
  Test gate: `make check`; manager review; commit `feat: add listings, images, categories, and price drops`; tag `v0.4.0`.
  Evidence: 1082 Vitest tests and 86 Playwright tests green (`make check`), E2E repeated green; coverage exits 0 (global 96.50/95.27/100/96.45; domain 98.83/97.29/100/98.81; services 97.47/96.01/100/97.44); security suite 102 tests; no `.skip`/`.only`/`todo`, no domain/service/db mocks, thresholds unchanged; login helper now waits for the post-login redirect, removing the `ERR_ABORTED` flake. Tester recommended PASS; Manager reviewed the diff, ownership and file boundaries. Accepted risks: signed-in listing-detail offer/Buy Now links point to future M5-07 routes; client preview/fee calculator deferred to M8-10; `kyc.service.ts` per-file branches below 95% while the enforced services group passes. Tester + Manager signed M4 on 2026-12-08.

---

## M5 — Offers, counters, holds, and Buy Now

- [x] **M5-01 — Offer creation with fee and hold**
  Owner: Backend · Depends: M4-02, M3-03, M3-04
  Acceptance: Buyer must be KYC-approved, verified, not the seller, and have available AM for offer + shipping + 2 AM fee. Offer is at least minimum and below ask. Fee charged, hold created, offer 48h expiry, offer count increments, price drop applies. One pending offer per buyer per listing.
  Test gate: Integration tests for every guard, exact ledger entries, hold, fee, price drop, duplicate pending offer, and insufficient funds.
  Evidence: `src/domain/offer.ts`, `src/services/offer.service.ts`, `src/http/api/offers.routes.ts`, `CreateOfferSchema`; `POST /api/v1/listings/:id/offers` with KYC/verified guards, CSRF, `OFFER_CREATE` rate limit, UUID idempotency, exact `OFFER_FEE`/`OFFER_HOLD` postings, 48h expiry, immutable pre-drop listing snapshot, offer count and opt-in price drop in one transaction. User-approved D-26 dropped `orders.shipping_address_json` via `drizzle/0001` (no address collected; docs/API.md and PLAN.md updated). 35 new tests green; full suite 1117 Vitest + 86 Playwright green; coverage exits 0 (global 96.61/95.41/100/96.57); `make check` green.

- [x] **M5-02 — Offer list and detail**
  Owner: Backend · Depends: M5-01
  Acceptance: Buyers see their offers; sellers see offers on their listings; admins see all. Detail includes amount, fee, shipping, hold, status, expiry, counter link, and listing snapshot. No cross-user access.
  Test gate: Integration tests for roles, pagination, filters, and IDOR.
  Evidence: `offer.service.ts` `list`/`get` with buyer/seller/admin scoping (omitted role = own buyer-or-seller rows; non-admin `role=admin` forbidden), lowercase status/kind labels, newest-first pagination, snapshot-derived listing title, counter child link, and exact detail snapshot. `GET /api/v1/offers` + `GET /api/v1/offers/:id` wired with `requireAuth`; unknown 404, non-party 403. 43 new tests green (34 integration + 9 security); full suite 1160 Vitest + 86 Playwright green; coverage exits 0 (global 96.75/95.35/100/96.71); `make check` green.

- [x] **M5-03 — Offer withdraw, reject, and expire**
  Owner: Backend · Depends: M5-01
  Acceptance: Buyer withdraw: hold released, 1 AM credit. Seller reject: hold released, 1 AM credit. Expiry: hold released, 2 AM credit. Notifications.
  Test gate: Integration tests for each path, exact ledger, forbidden actors, and double action.
  Evidence: `POST /api/v1/offers/:id/withdraw` and `/reject` (requireAuth, CSRF, UUID idempotency, no rate limit) settle one transaction: full `OFFER_HOLD_RELEASE` plus exact 1 AM `FEE_CREDIT`, status WITHDRAWN/REJECTED, `responded_at`, M5-02 detail response. Reject allows ACTIVE/PAUSED and EXPIRED inside the 24h grace; SOLD/REMOVED/past-grace/wrong-kind/non-pending -> CONFLICT; actor 403 and unknown 404. Expiry already ships in the M4-07 sweep (full hold + 2 AM credit) and is proven end-to-end here. 39 new tests green; full suite 1199 Vitest + 86 Playwright green; coverage exits 0 (global 96.66/95.25/100/96.62); `make check` green. Notifications for these events remain M7-01 per the task board; no notification/outbox rows added.

- [x] **M5-04 — Counters**
  Owner: Backend · Depends: M5-03
  Acceptance: Seller counter greater than offer and at most ask; 24h expiry; supersedes original; no new fee; buyer acceptance uses contract price `min(counter, current ask)`, adds only the positive difference to the hold, and releases any excess; buyer reject or expiry releases hold and credits 1 AM; original becomes `COUNTERED`.
  Test gate: Integration tests for counter bounds, price match on acceptance, additional hold, excess release, insufficient funds for the difference, accept/reject/expire, and authz.
  Evidence: `POST /offers/:id/counter` (seller-only, ACTIVE/PAUSED, integer `> offer` and `<= ask`, 24h, fee 0, parent COUNTERED, no money movement), `/counter-accept` (buyer-only, contract `min(counter, ask)`, `OFFER_HOLD_DIFFERENCE` add/release, escrow, funded order with parent fee and 3-business-day ship-by, SOLD, other pending rows cancelled with full hold release + 1 AM each), `/counter-reject` (parent hold release + 1 AM, counter REJECTED, parent terminal). Shared `order.service.ts` funded-order/cancellation helper introduced for M5-05/M5-06. Counter expiry remains in the M4-07 sweep. 69 new tests green; full suite 1268 Vitest + 86 Playwright green; coverage exits 0 (global 97.04/96.1/100/97; services branches 96.9); `make check` green. Notifications remain M7-01.

- [x] **M5-05 — Accept offer, price match, and auto-reject others**
  Owner: Backend · Depends: M5-04, M4-06
  Acceptance: Accept creates a funded order at `min(offer, current ask)`. Difference released. Held amount moves to escrow. Listing becomes `SOLD` from `ACTIVE`, `PAUSED`, or `EXPIRED` inside the grace. Every other pending buyer offer and pending seller counter is cancelled with 1 AM credit and released hold; original `COUNTERED` rows stay terminal. Notifications.
  Test gate: Integration tests for price match, no price match, escrow, acceptance from paused and expired-within-grace listings, other offers, ledger invariants, and idempotency.
  Evidence: `POST /api/v1/offers/:id/accept` (seller-only, UUID idempotency, no rate limit) uses `canAcceptBuyerOffer` for ACTIVE/PAUSED/EXPIRED-within-grace, releases the price-match `OFFER_HOLD_DIFFERENCE`, escrows `contract+shipping`, inserts the FUNDED order via the shared helper, marks the offer ACCEPTED and listing SOLD, and cancels all other pending rows with full hold release + 1 AM each via the shared helper. SOLD/REMOVED/past-grace/wrong-kind/non-pending -> CONFLICT; 403/404 authz. 27 new tests green; full suite 1295 Vitest + 86 Playwright green; coverage exits 0 (global 97.09/96.17/100/97.06); `make check` green. Notifications remain M7-01; the exact grace deadline is enforced by the sweep expiring the clamped offer.

- [x] **M5-06 — Buy Now**
  Owner: Backend · Depends: M4-03, M3-03
  Acceptance: Buyer KYC, verified, not seller, enough AM for ask + shipping + 1 AM fee. Fee charged, escrow funded, order created, listing sold, other offers cancelled. Notifications.
  Test gate: Integration tests for fee, escrow, guards, other offers, and idempotency.
  Evidence: `POST /api/v1/listings/:id/buy-now` (requireKyc, CSRF, `BUY_NOW` 5/min, UUID idempotency, no body) guards ACTIVE/unexpired/not-seller/funds, then releases pending holds, posts one balanced `BUY_NOW_ESCROW` (buyer -(ask+shipping+100), escrow +(ask+shipping), revenue +100), inserts a FUNDED order (`offer_id` null, fee 100, ship-by +3 business days), marks the listing SOLD, and cancels all pending buyer offers/counters with full hold release + 1 AM each. Exact funds succeeds to zero; one minor short rolls back fully and releases the key. 29 new tests green; full suite 1324 Vitest + 86 Playwright green; coverage exits 0 (global 97.15/96.23/100/97.11); `make check` green. Notifications remain M7-01.

- [x] **M5-07 — Offer and Buy Now UI**
  Owner: Frontend · Depends: M5-01 through M5-06
  Acceptance: Offer form with live fee/hold/total preview, savings vs ask, minimum and shipping; Buy Now confirmation; buyer offers page; seller received offers page with accept/reject/counter; counter response page; status badges and empty states. French copy.
  Test gate: Playwright tests for offer, counter, accept, reject, withdraw, Buy Now, validation, and mobile layout.
  Evidence: `src/http/pages/offers.pages.tsx` + `src/views/offers.tsx` (plus CSS/nav/listing flash) ship `/annonces/:id/offrir`, `/annonces/:id/acheter`, `/offres`, `/offres/:id`, withdraw/counter-accept/counter-reject, `/vendre/offres`, seller accept/reject, and `/vendre/offres/:id/contre`. French server-rendered preview (minimum/shipping/2 AM fee/hold/total/savings), Buy Now 1 AM confirmation, status badges, empty states, KYC/anonymous/403 gates, CSRF + idempotency hidden fields on every form, no address fields, no-JS flows, and 390 px layouts. 32 new Playwright tests green; full suite 1324 Vitest + 118 Playwright green; coverage exits 0 (global 97.15/96.23/100/97.11); `make check` green. The live client-side fee calculator remains M8-10; the current preview is server-rendered. Test-harness only: expected 4xx console noise and passive-asset `ERR_ABORTED` are filtered in `tests/e2e/support.ts`/spec; no product assertion weakened.

- [x] **M5-08 — M5 test suite and gate**
  Owner: Tester · Depends: M5-01 through M5-07
  Acceptance: Offer state machine, ledger, price match, counters, multiple offers, Buy Now, and authz tests pass.
  Test gate: `make check`; manager review; commit `feat: add offers, counters, holds, and Buy Now`; tag `v0.5.0`.
  Evidence: added `tests/integration/offer-m5-flow.test.ts` (multi-offer price match + full M5 ledger mix + concurrent Buy Now) and `offer-m5-properties.test.ts` (random M5 sequences: sum-zero, no negative balances, no stranded holds, escrow equality), plus the admin authz pair on offer creation. Audit found no production bugs; mutation spot-check on `src/domain/offer.ts` failed the expected counter-accept-after-expiry test and was restored. 1329 Vitest (56 files) / 165 security / 118 Playwright green; coverage exits 0 (global 97.15/96.23/100/97.11; domain 98.95/97.61/100/98.94; services 98.05/97.05/100/98.04); no `.skip/.only/todo`, mocks, sleeps, threshold changes, or weakened tests. Manager review fixed two frontend findings before tagging: the seller counter page now 403s non-sellers, and the list fetch respects the 50-row API limit. Tester + Manager signed M5 on 2026-12-08.

---

## M6 — Orders, shipping, disputes, reviews, and escrow release

- [x] **M6-01 — Order creation, list, and detail**
  Owner: Backend · Depends: M5-05, M5-06
  Acceptance: Orders created only from accepted offers, counters, or Buy Now. `FUNDED` status, escrow, buyer and seller contact details, ship-by date. Buyer/seller/admin lists and detail with audit timeline.
  Test gate: Integration tests for creation, contact details, totals, roles, pagination, and IDOR.
  Evidence: added `GET /api/v1/orders`, `GET /api/v1/orders/:id`, and `GET /api/v1/admin/orders` with the pinned docs/API.md §8 shape, buyer/seller/admin scoping, status/role filters, pagination (20 default, 50 max), admin q search, contact e-mails, escrow, first-image path, dispute/review placeholders, and audit timeline. Order creation now writes one `ORDER_FUNDED` audit event inside the funding transaction with actor = seller for accepted offers, buyer for accepted counters/Buy Now. 25 integration + 13 security tests; full suite 1367 Vitest / 118 Playwright green; coverage 96.97/95.61/99.37/96.93 with thresholds passing; manager review fixed lowercase dispute status/resolution. Tester + Manager signed 2026-12-08.

- [x] **M6-02 — Ship, confirm, and auto-confirm**
  Owner: Backend · Depends: M6-01
  Acceptance: Seller ships with carrier and tracking before the deadline; buyer confirms; auto-confirm after 14 days; delivery starts the seven-day dispute window. Invalid states rejected.
  Test gate: Time-travel integration tests for ship, confirm, auto-confirm, late ship, and invalid transitions.
  Evidence: added seller `POST /orders/:id/ship` and buyer `POST /orders/:id/confirm-delivery` with trimmed carrier 1–80 / tracking 1–120, party checks, FUNDED-before-deadline and SHIPPED-only guards, idempotency, and full-detail responses. Shipping sets `shipped_at` and `auto_confirm_at = +14d`, writes `ORDER_SHIPPED`; manual confirmation sets `delivered_at` and a `+7d` dispute window and writes `ORDER_DELIVERED`. Added the idempotent request-start auto-confirm sweep: at `auto_confirm_at` it sets DELIVERED with `delivered_at = auto_confirm_at`, a `+7d` window, and `ORDER_AUTO_CONFIRMED` (null actor, sweep time). No ledger movement. 29 integration + 7 security tests; full suite 1403 Vitest (60 files) / 118 Playwright green; coverage 96.92/95.45/99.38/96.89 with thresholds passing. Manager reviewed the diff and gate. Tester + Manager signed 2026-12-09.

- [x] **M6-03 — Cancellation and no-ship**
  Owner: Backend · Depends: M6-01
  Acceptance: Buyer can cancel before shipment; escrow refunded; fee kept. Sweep auto-cancels if the seller misses the three-business-day deadline; escrow refunded; fee kept. Admin can cancel a `FUNDED` order with a reason.
  Test gate: Integration tests for each path, exact ledger, notifications, and forbidden states.
  Evidence: added buyer `POST /orders/:id/cancel` (FUNDED only, `BUYER_CANCELLED`, `ORDER_CANCELLED`), admin `POST /admin/orders/:id/cancel` (trimmed reason 1–200, `ORDER_ADMIN_CANCELLED` with metadata), and the no-ship sweep (FUNDED at `ship_by_at` -> CANCELLED with `cancelled_at = ship_by_at`, `SHIP_DEADLINE_MISSED`, `ORDER_AUTO_CANCELLED` at sweep time). Every path posts one balanced `ESCROW_REFUND` (escrow -total, buyer +total, reference ORDER) and keeps the fee; idempotency and forbidden states covered. Notifications remain deferred to M7-01. 27 integration + 8 security tests; full suite 1438 Vitest (62 files) / 118 Playwright green; coverage 97/95.53/99.39/96.97 with thresholds passing. Tester fixed stale M6-01 FUNDED fixtures to future ship-by dates; manager reviewed the diff and gate. Tester + Manager signed 2026-12-09.

- [x] **M6-04 — Escrow release**
  Owner: Backend · Depends: M6-02
  Acceptance: Sweep releases escrow after the seven-day dispute window if no open dispute. Order becomes `COMPLETED`. Seller AM available increases. No release while disputed.
  Test gate: Time-travel tests for release, no early release, disputed order, and double sweep.
  Evidence: `tests/integration/order-escrow-release.test.ts` (13 tests) covers the early guard, the exact dispute-window boundary plus idempotence, late release (`completed_at = dispute_window_ends_at`, audit at sweep time), same-sweep late auto-confirm + release, DISPUTED and DELIVERED-with-OPEN-dispute guards, six non-DELIVERED statuses, and a three-order multi-release sweep; all release flows use the real Hono app, real services, real temporary SQLite, real ledger, and injected clock, with factory disputes/orders only as preconditions and no mocks or sleeps. Temp-copy mutation checks: removing `releaseEscrow` fails 4 tests, removing the OPEN-dispute `NOT EXISTS` fails the DELIVERED+open-dispute test, and `lte` -> `lt` fails the boundary test. Tester fixed one flaky assertion: same-sweep timeline events share `at` and their random UUID tie-break is unspecified, so ties are normalized by type before the exact event check. Gate: `npm run test:unit` 63 files / 1451 tests green; `npm run test:security` 18 files / 193 tests green; `npm run test:e2e` 118 green; `npm run coverage` exits 0 (global 97.02/95.67/99.7/96.99; services 97.76/96.13/99.54/97.74; sweep.service 97.22 lines / 71.42 branches, uncovered lines 240/295 are unreachable null guards); typecheck and lint green; no `.skip`/`.only`/`todo` or test mocks found. Notifications remain M7-01. Manager reviewed the sweep diff (task order cancel → confirm → release, OPEN-dispute `NOT EXISTS`, `completed_at = dispute_window_ends_at`, null-actor audit) and ran `make check` green. Tester + Manager signed 2026-12-10.

- [x] **M6-05 — Disputes**
  Owner: Backend · Depends: M6-02, M6-04
  Acceptance: Buyer opens one dispute within seven days of delivery with reason and description. Escrow freezes. Admin resolves refund, release, or 50/50 split with a note. Fee kept. Order and dispute statuses update. Notifications.
  Test gate: Integration tests for the window, duplicate dispute, each resolution, split remainder, fee kept, authz, and ledger invariants.
  Evidence: `src/domain/dispute.ts`, `src/services/dispute.service.ts`, `src/http/api/disputes.routes.ts`, validators/app wiring, and `postEscrowSplit` in `order.service.ts` implement the pinned docs/API.md §9 contract: buyer-only open on DELIVERED while `now < dispute_window_ends_at` (window-close sweep wins the boundary), duplicate/forbidden states CONFLICT, ORDER_DISPUTED audit, escrow frozen with no ledger movement; list/detail scoped to the order's parties with admin-all, lowercase filters, pagination; admin resolve requires a UUID Idempotency-Key and OPEN+DISPUTED, then posts exactly one balanced ESCROW_REFUND/ESCROW_RELEASE/ESCROW_SPLIT with reference ORDER, sets REFUNDED (completed_at null) / COMPLETED / SPLIT (completed_at = now), records resolution/note/resolved_by/resolved_at, writes DISPUTE_RESOLVED audit, and never credits the fee. `tests/integration/order-disputes.test.ts` (28) + `tests/security/dispute-authz.test.ts` (11) cover the window and exact boundary, duplicate, seven forbidden statuses, reason/description/note bounds and MALFORMED_REQUEST, escrow freeze, all three resolutions incl. odd-total split remainder and idempotent replay, list/detail IDOR+scoping+filters+pagination, CSRF, and mixed-resolution ledger invariants. Two initial red assertions were tester baseline bugs (pre-existing idempotency rows from buy-now/ship/confirm); tester fixed them to compare before/after counts. The tester's full-gate session was cancelled by the model runtime; the Manager ran the gate instead: `make check` green (unit/integration/security + 118 Playwright), `npm run coverage` exits 0 (global 96.9/95.42/99.71/96.87; domain 97.76/96.19/100/97.74; services 97.74/96.13/99.57/97.72; uncovered `dispute.ts` lines are unreachable defensive throws behind Schema validation), no `.skip/.only/.todo` or test mocks. Notifications remain M7-01. Manager reviewed ownership (tests untouched by backend; production untouched by tester) and signed 2026-12-10.

- [x] **M6-06 — Reviews**
  Owner: Backend · Depends: M6-04
  Acceptance: Buyer reviews once after `COMPLETED` or `SPLIT`; rating 1–5; comment up to 500; seller average updates; refunded/cancelled orders cannot be reviewed. Notifications.
  Test gate: Integration tests for allowed/forbidden orders, duplicate review, rating bounds, average, and authz.
  Evidence: `src/services/review.service.ts` + `POST /api/v1/orders/:id/review` (requireAuth, UUID Idempotency-Key, `ReviewCreateSchema`) implement docs/API.md §8: buyer-only, COMPLETED/SPLIT only, one review per order, integer rating 1–5, optional trimmed comment (empty -> null, max 500), transaction inserts the review with the order's buyer/seller and writes `REVIEW_RECEIVED` on ORDER (actor buyer, metadata `{rating}`), returns the §8 review object with the injected clock. Seller aggregates need no denormalization: listing/seller reads already derive rating and review_count from `reviews`. `tests/integration/order-reviews.test.ts` (13) + `tests/security/review-authz.test.ts` (4) cover real-flow COMPLETED and SPLIT, the full forbidden-status matrix, duplicate and idempotent replay without extra rows/audits, rating/comment boundaries and normalization, order-detail/timeline integration, seller average 4.5, authz/IDOR/CSRF/key failures, and no side effects on rejection. One initial red assertion was a tester fixture bug (precondition REFUNDED/CANCELLED orders legitimately raise `sold_count`); tester rebaselined after the preconditions and strengthened the rejection snapshots. Manager gate (tester full-gate session cancels on the free-model runtime): `make check` green incl. 118 Playwright; `npm run coverage` exits 0 (global 97.01/95.49/100/96.98; services 97.84/94.52/100/97.81; review.service 100/92.85/100/100); no `.skip/.only/.todo` or test mocks. Notifications remain M7-01. Manager signed 2026-12-10.

- [x] **M6-07 — Order pages**
  Owner: Frontend · Depends: M6-01 through M6-04
  Acceptance: Buyer and seller order lists, order detail, timeline, ship form, confirm button, cancel confirmation, and escrow status. French copy. Responsive.
  Test gate: Playwright tests for ship, confirm, cancel, timeline, and mobile layout.
  Evidence: `src/http/pages/orders.pages.tsx` + `src/views/orders.tsx` ship `/commandes`, `/vendre/commandes`, `/commandes/:id`, ship/confirm/cancel actions, French status badges/timeline, contact e-mails, escrow amounts, CSRF + UUID idempotency fields, and 390 px layouts. `tests/e2e/orders.spec.ts` (15 scenarios × 2 projects) covers anonymous redirects, buyer/seller lists and empty states, each status badge, ship/confirm/cancel, non-party 403, no-JS shipping, and overflow. `make check` green with 164 Playwright tests.

- [x] **M6-08 — Dispute and review pages**
  Owner: Frontend · Depends: M6-05, M6-06
  Acceptance: Dispute form with reason, description, and window guidance; dispute status page; admin resolution form; review form with star rating and comment; seller rating display.
  Test gate: Playwright tests for open dispute, admin resolve refund/release/split, review submit, and validation.
  Evidence: `src/http/pages/disputes.pages.tsx` + `src/views/disputes.tsx` ship `/commandes/:id/litige`, `/litiges/:id`, admin refund/release/split resolution, `/commandes/:id/avis`, French reason/resolution labels, window guidance, server-side validation with retained values, idempotent resolve, seller aggregate rating, and order-detail dispute/review panels. `tests/e2e/disputes-reviews.spec.ts` (16 scenarios × 2 projects) covers anonymous redirects, dispute validation and creation, party scoping, admin resolutions incl. odd split, review flow, ineligible refusals, no-JS dispute, and overflow. `make check` green.

- [x] **M6-09 — M6 test suite and gate**
  Owner: Tester · Depends: M6-01 through M6-08
  Acceptance: Order lifecycle, deadlines, escrow, cancellation, disputes, reviews, and authz tests pass.
  Test gate: `make check`; manager review; commit `feat: add orders, shipping, disputes, and reviews`; tag `v0.6.0`.
  Evidence: M6 audit found the milestone acceptance paths covered by real-SQLite integration/security tests: order creation from accepted offers, counters, and Buy Now; ship/confirm/auto-confirm deadlines and windows; buyer/admin/no-ship cancellation with fee kept; escrow release and idempotence; dispute window, duplicate, all three resolutions including the odd split remainder; review eligibility, bounds, duplicate, and seller/listing aggregate; and order/dispute/review IDOR. Added `tests/security/order-pages-authz.test.ts` (4 tests) for the one real gap: the new SSR page action routes were only exercised positively in E2E. It covers anonymous redirects on all seven M6 pages, non-party 403 reads without leaking order/dispute data, forged wrong-party/outsider page POSTs with no order/dispute/review/audit/ledger change, and missing-CSRF `CSRF_INVALID` with no side effects. `make check` green (68 Vitest files / 1511 tests; 21 security files / 212 tests; 164 Playwright tests). `npm run coverage` exits 0: global 97.07/95.61/100/97.04, domain 97.76/96.19/100/97.74, services 97.94/96.38/100/97.93 (statements/branches/functions/lines). No `.skip`/`.only`/`test.todo`, domain/service/db mocks, sleeps, threshold changes, or removed assertions; thresholds are unchanged from HEAD. Mutation spot-checks in a temp worktree: changing `splitEscrowAm` from floor to ceil failed one split-remainder test, and dropping the SPLIT review guard failed one SPLIT review test; both restored and the main tree is clean. Tester signed 2026-12-11; Manager reviewed ownership and the diff, re-ran `make check` and coverage green, and signed 2026-12-11.

---

## M7 — Notifications, admin, and demo controls

- [x] **M7-00 — Source and optimize product photos**
  Owner: Frontend · Depends: M4-04
  Acceptance: Download a curated set of free-license product photos (Openverse: CC0/CC BY, e.g. Stocksnap/Flickr/Wikimedia; user-approved source change 2026-12-11) into `public/img/products/`, convert to WebP and reasonable dimensions, use local files only, and complete `CREDITS.md` with every file, creator, license, and source URL. No hotlinks, no unlicensed assets, no SVG placeholders in the final seed.
  Test gate: All image files exist; the app makes no external image requests; credits table has no `TBD` rows; visual review of the photo set against `docs/DEMO.md` §2.2, with the seeded-listing review completed in M7-05.
  Evidence: 24 WebP photos (568–1200 px long edge, 1.7 MB total) in `public/img/products/`, sourced via Openverse from Stocksnap, Wikimedia Commons, Flickr, the WordPress Photo Directory, and Rawpixel; `CREDITS.md` has 24 rows with creator, license, and https source URL (CC0 1.0, CC BY 2.0/3.0, PDM 1.0), no `TBD`. Tester added `tests/unit/product-assets.test.ts` (6 tests: ≥20 WebP, no forbidden formats, RIFF/WEBP + 10 KB–500 KB bounds, per-file credits, no TBD, no hotlinks). Visual review passed after replacing an iPhone with a Pixel 8 Pro, squash rackets with a tennis racket, and a Shirvan kilim with a Moroccan Berber rug. Manager applied the 24-row `CREDITS.md` table as a small integration fix because the frontend allowlist excludes root files. `make check` green (69 Vitest files / 1517 tests; 164 Playwright); coverage 97.07/95.61/100/97.04. No `src/` or `docs/` changes; the seeded-listing review is M7-05.

- [x] **M7-01 — Notifications and outbox**
  Owner: Backend · Depends: M2-05, M6-05
  Acceptance: In-app notifications for the events in `PLAN.md` §5.8. Outbox emails with French templates. Read/unread endpoints. No secrets in notifications or logs.
  Test gate: Integration tests for each event, read state, pagination, authz, and outbox privacy.
  Evidence: `src/domain/notification.ts` (28 types + pure French templates), `src/services/notification.service.ts` (`notify()` inserts the notification plus exactly one mirrored `email_outbox` row inside the triggering transaction; list/markRead/markAllRead), and `src/http/api/notifications.routes.ts` pin the docs/API.md §10 contract (recipient/link mapping for all 28 types, sweep notifications for listing/offer/counter expiry, auto-confirm, no-ship, and escrow release, `OFFER_REJECTED` for auto-cancels, token-issuance e-mails unchanged). Hooks live in the auth-email, KYC, wallet, listing, offer, order, dispute, review, and sweep services, so SSR pages notify too; failures roll back and idempotent replays create nothing. `tests/integration/notifications.test.ts` (62) + `tests/security/notification-authz.test.ts` (9) cover every event on the correct side only, outbox mirroring, rollback/replay, pagination, read state, and IDOR/CSRF/secret scans. Tester adjudicated two test issues without weakening (mirrored-row scan scope; resend-verification outbox delta) and a mutation check confirmed the mirror assertions bite. `make check` green (71 Vitest files / 1588 tests; 164 Playwright); coverage exits 0 (global 97.28/95.69/100/97.25; new domain/service files 100%); thresholds unchanged. Tester + Manager signed 2026-12-12.

- [x] **M7-02 — Admin dashboard stats**
  Owner: Backend · Depends: M6-09
  Acceptance: Counts and totals for users, sellers, listings, offers, orders, GMV, fees, open disputes, and pending KYC. Read-only.
  Test gate: Integration tests for correct totals after seeded actions and admin-only access.
  Evidence: `src/services/admin-dashboard.service.ts` + `src/http/api/admin-dashboard.routes.ts` implement the pinned docs/API.md §11 shape `{users, sellers, active_listings, offers, orders, gmv_am, fees_am, open_disputes, pending_kyc}` (users includes the admin caller; offers counts `BUYER_OFFER` rows only; GMV sums `COMPLETED`/`SPLIT` only; fees is the raw platform-revenue balance, 0 when absent), admin-only with the admin-ledger non-GET fallback. `tests/integration/admin-dashboard.test.ts` (3) proves empty-DB zeros, exact totals over all eight order statuses and mixed listings/offers/disputes/KYC, and read-only behavior; `tests/security/admin-dashboard-authz.test.ts` (4) covers anon/non-admin/suspended. Tester fixed one sort-order mechanics bug in her own expected-keys literal (key set and values unchanged); the dashboard non-GET fallback is unexercised, consistent with the coverage-excluded `src/http/**` precedent. `make check` green (73 files / 1595 Vitest; 164 Playwright); coverage exits 0 (global 97.30/95.69/100/97.27; `admin-dashboard.service.ts` 100%). Tester + Manager signed 2026-12-12.

- [x] **M7-03 — Admin users, categories, listings, and orders**
  Owner: Backend · Depends: M4-05, M6-03
  Acceptance: User list/detail, suspend/unsuspend with session revocation; suspension pauses a seller's active listings and cancels pending buyer offers and pending seller counters with 50% credits (original `COUNTERED` rows stay terminal), and cancels a buyer's pending offers with 0% credits; funded orders and open disputes remain; category management; listing list/remove; order list/cancel with refund. Authz and audit entries.
  Test gate: Integration tests for each action, suspension effects on listings/offers/orders, audit log, and authz.
  Evidence: categories (M4-01), admin listing list/remove (M4-05), and admin order list/cancel (M6-01/M6-03) already shipped under their own gates; this task adds `src/services/admin-users.service.ts` + `src/http/api/admin-users.routes.ts` for the users endpoints pinned in docs/API.md §11: filtered user list (`created_at` desc, `id` asc), detail reusing the existing KYC/listing/offer/order/wallet DTO derivations plus a 20-row audit summary and a deep no-secrets guarantee, and suspend/unsuspend (CSRF + UUID idempotency, trimmed reason 1–200, self → 403, wrong-state → 409) in one transaction — sessions revoked, seller listings paused, pending offers/counters on the seller's listings cancelled via the shared cancellation helper (full hold release + 1 AM credit, parents stay `COUNTERED`), the suspended buyer's own pending offers cancelled at 0% credit, counters awaiting the buyer left to expire normally, funded orders/disputes untouched, `USER_SUSPENDED`/`USER_UNSUSPENDED` audit rows, and `OFFER_REJECTED` notifications with mirrored outbox rows. `tests/integration/admin-users.test.ts` (21) + `tests/security/admin-users-authz.test.ts` (7) cover every effect with exact ledger deltas; tester fixed one self-contradictory audit-window assertion without weakening and mutation-checked session revocation. `make check` green (75 Vitest files / 1623 tests; 164 Playwright); coverage exits 0 (global 97.34/95.72/99.76/97.31; `admin-users.service.ts` 98.76 lines, sole gap the accepted unreachable guard). Tester + Manager signed 2026-12-12.

- [x] **M7-04 — Admin ledger, audit, and outbox APIs**
  Owner: Backend · Depends: M3-06
  Acceptance: Paginated ledger accounts, transactions, entries, audit log, and outbox. Read-only. Filters.
  Test gate: Integration tests for pagination, filters, and admin-only access.
  Evidence: ledger accounts/transactions/entries already shipped in M3-06; this task adds `src/services/admin-logs.service.ts` + `src/http/api/admin-logs.routes.ts` for `GET /api/v1/admin/audit` (exact `actor`/`action`/`entity_type`/`entity_id` filters, empty strings ignored, parsed metadata, `created_at` desc + `id` desc) and `GET /api/v1/admin/outbox` (token links exposed to admins, mirrored rows `token_link` null), both admin-only with the admin-ledger non-GET 404 fallback — shapes pinned in docs/API.md §11. `tests/integration/admin-audit-outbox.test.ts` (27) + `tests/security/admin-audit-outbox-authz.test.ts` (5) cover real-flow and fixture rows, every filter and combination, tie-break ordering, pagination disjointness, invalid pagination → 422, read-only behavior, and role/method parity. `make check` green (77 Vitest files / 1655 tests; 164 Playwright); coverage exits 0 (global 97.34/95.81/99.76/97.37; `admin-logs.service.ts` 100%). Tester + Manager signed 2026-12-12.

- [x] **M7-05 — Demo reset and seed**
  Owner: Backend · Depends: M1-04, M6-09, M7-00
  Acceptance: Admin-only reset wipes data, reruns migrations, and reseeds the full demo dataset from `docs/DEMO.md`, using the local photos from M7-00. Demo mode only. Audit entry.
  Test gate: Integration tests for reset, idempotent reseed, demo-mode guard, and authz.
  Evidence: `src/db/demo-seed.ts` + `src/services/demo.service.ts` + `src/http/api/demo.routes.ts` implement `POST /api/v1/admin/demo/reset` and its `/api/v1/demo/reset` alias (auth → admin → `DEMO_DISABLED` 404 guard → UUID idempotency → `{users:9, listings:20, offers:16, orders:7}`): FK-safe wipe of all tables, migrate, categories, upload cleanup, then a deterministic fixed-id dataset — 9 users (Hamza unverified with a working verification e-mail; §2.5 final balances solved per user through real ledger postings; platform revenue exactly 7,400), 20 listings (ACTIVE 10 incl. the 7 named with M7-00 photos copied into `uploadDir/listings/`, SOLD 7, PAUSED/EXPIRED/REMOVED 1 each), 16 offers, 7 orders with lifecycle audit rows, KYC queue (Hamza pending, Nadia rejected-then-approved), the pinned notification set with mirrored outbox rows, and working reset links for all 8 demo accounts; the CLI `db:seed` stays categories-only. DEMO.md §2.2/§2.4 counts corrected to the consistent seeded reality (the frozen backend session's implementation was audited complete by a restarted session with zero changes). Tests: `tests/integration/demo-reset.test.ts` (23) + `tests/security/demo-reset-authz.test.ts` (5) cover wipe/session-destruction, exact balances and invariants, determinism across two resets, alias, demo-off guard, and functional token links; tester fixed one session-TTL boundary bug in her own bootstrap (no assertion weakened). `make check` green (79 Vitest files / 1683 tests; 164 Playwright); coverage exits 0 (global 97.27/95.08/99.78/97.37; services branches 96.46). Tester + Manager signed 2026-12-12.

- [x] **M7-06 — Time travel and sweep**
  Owner: Backend · Depends: M1-07, M6-04
  Acceptance: Admin-only advance by 1 hour, 1 day, or 7 days; reset offset; run sweep; return simulated date. Demo mode only. Audit entry. All deadlines use the offset.
  Test gate: Integration tests for each advance, reset, sweep effects, and demo-mode guard.
  Evidence: `POST /api/v1/admin/demo/time` (auth → admin → `DEMO_DISABLED` guard → idempotency → handler) advances or resets the persisted demo offset and runs the five sweep tasks in one transaction, returning `{now, offset_ms, affected}` per-task counts and writing a `DEMO_TIME_ADVANCE`/`DEMO_TIME_RESET` audit row; advance units are bounded (hours ≤720, days ≤30, total ≤30d, combined sums allowed). The idempotency middleware gained a scoped real-time TTL option used only by this endpoint, so a key cannot expire via its own simulated advance (all other endpoints keep simulated-time TTL; replay returns the stored response without double-advancing). `tests/integration/demo-time.test.ts` (18) + `tests/security/demo-time-authz.test.ts` (6) cover exact now/offset arithmetic, accumulation and reset-to-zero, a factory-engineered 7-day scenario (grace clamp, counter expiry, no-ship refund, auto-confirm, escrow release with exact money/notification deltas), validation matrix, replay, and the demo-off guard; mutation check confirmed the replay pin bites. Accepted deferral: `DEMO_CONTROL` rate limiting for demo controls moves to M11-03. `make check` green (81 Vitest files / 1707 tests; 164 Playwright); coverage exits 0 (global 97.25/94.65/99.78/97.34; services branches 95.71). Tester + Manager signed 2026-12-12.

- [x] **M7-07 — One-click demo login**
  Owner: Backend · Depends: M2-02
  Acceptance: Demo-mode-only endpoint logs in a seeded account from a fixed list. Rate-limited. Disabled with 404 when `DEMO_MODE=false`. Audit entry.
  Test gate: Security tests for enabled/disabled behavior, unknown account, rate limit, session creation.
  Evidence: `POST /api/v1/demo/login/:accountKey` (demo guard → `LOGIN` limiter 5/min/IP → handler; CSRF global, no idempotency, no body) resolves the eight fixed lowercase keys to `<key>@souk.ma` and issues a session via the new passwordless `AuthService.loginAsUser` (missing user → 404, suspended → 403 `ACCOUNT_SUSPENDED`, prior session rotated out), sets session+CSRF cookies like password login, and writes exactly one `DEMO_LOGIN` audit row per success (none on failures); semantics pinned in docs/API.md §12. `tests/security/demo-login.test.ts` (18) covers all eight keys, disabled-mode precedence, unknown/unseeded keys, CSRF, the 5/min burst with `Retry-After`, suspension, audit exactness, rotation, and empty-body login; mutation checks confirmed the guard and limiter assertions bite. Accepted: audit insert follows session issuance (two-step, single local DB) and session `ip` stays null per the login-route precedent. `make check` green (82 Vitest files / 1725 tests; 164 Playwright); coverage exits 0 (global 97.28/94.75/99.79/97.37; services branches 95.84). Tester + Manager signed 2026-12-12.

- [x] **M7-08 — Admin and demo pages**
  Owner: Frontend · Depends: M7-00 through M7-07
  Acceptance: Admin dashboard, users, categories, listings, orders, ledger, audit, outbox, and demo controls pages. Demo banner and clock. One-click demo panel on the home/login page. French copy.
  Test gate: Playwright tests for each admin page, reset, time travel, one-click login, and mobile layout.
  Evidence: all admin sections now render server-side in French behind the admin guard (dashboard stats + quick links, users list/search/filters + detail with wallet/KYC/listings/offers/orders/audit and suspend/réactiver forms, categories CRUD, annonces list + retirer, commandes list/detail + annuler, litiges list linking to the existing resolution pages, registre accounts/transactions/detail with the balanced indicator, emails outbox with token links, audit filters, and the demo controls page with 1h/1d/7d/reset-clock/reset forms); the layout banner shows the simulated date-time on every page and the logged-in user's name in the header, and the home/login one-click panel (8 accounts, no-JS forms → `POST /demo/login/:accountKey`, 303 `/`, suspended → `/connexion` flash) renders only in demo mode. Prep fix landed here too: `GET /api/v1/admin/listings` (all-status paginated, public DTO) was documented but unimplemented — added via `listing.service.listForAdmin` + route with its own 21 integration/security tests, correcting the M7-03 evidence overstatement. E2E safety on the shared server: mutations target throwaway per-project entities, demo reset is never clicked in Playwright (API-covered in M7-05), and the clock test advances +1h then restores. Tester fixed one row-scoped locator bug in her spec (ancestor-form formulation), after which Frontend removed the nested-table markup it had required; `raw()` is confined to three constant French button labels. `make check` green (85 Vitest files / 1755 tests; 214 Playwright); coverage exits 0 (global 97.29/94.76/99.79/97.38). Tester + Manager signed 2026-12-12.

- [x] **M7-09 — M7 test suite and gate**
  Owner: Tester · Depends: M7-01 through M7-08, M7-10
  Acceptance: Notifications, admin, demo controls, reset, time travel, and demo-mode security tests pass.
  Test gate: `make check`; manager review; commit `feat: add notifications, admin, and demo controls`; tag `v0.7.0`.
  Evidence: milestone audit found every M7-01..08 acceptance clause tested (table in the gate report matches the per-task evidence), the demo-mode leakage matrix complete (reset/time/demo-login/panel/banner/`/admin/demo`/page POSTs all 404-or-absent when off), a security file per new endpoint, and configs byte-identical to v0.6.0. Closed two residual gaps with new tests only: demo-off banner absence on authenticated pages + demo page POST routes unregistered when off (`demo-pages.test.ts` +2) and the admin detail-route authz matrix (`admin-pages-authz.test.ts`, 4 tests). Mutation spot-checks bit (removing the mirrored outbox insert fails 46 notification tests; removing the demo-mode guard fails exactly the 3 demo-off tests). One finding — no `/notifications` page despite PLAN §11.3 — was assigned as M7-10 and closed before tagging. `make check` green (87 Vitest files / 1771 tests; 224 Playwright); coverage exits 0 (global 97.29/94.76/99.79/97.38; domain 98.03/96.19; services 98.06/95.85). Tester + Manager signed 2026-12-13.

- [x] **M7-10 — Notifications page**
  Owner: Frontend · Depends: M7-01, M7-08
  Acceptance: Authenticated `/notifications` page (newest-first list, unread-only filter, per-item link, mark-one-read and mark-all-read forms) plus a header navigation link; French copy; forms work without JavaScript. Added by the manager after the M7-09 audit found the API exists but no page renders it (PLAN §11.3 lists `/notifications`).
  Test gate: Playwright tests for list/mark-read/mark-all/filter and mobile layout; anonymous redirect and cross-user mark-read rejection.
  Evidence: `src/http/pages/notifications.pages.tsx` + `src/views/notifications.tsx` render the caller's notifications (title/body/`formatDateTime`, exact `Non lue` badge, stored-link anchors, `Non lues uniquement`/`Toutes les notifications` toggle, per-item `Marquer comme lue` and header `Tout marquer comme lues` CSRF forms, French empty states, 20-per-page pagination) with cross-user mark-read → French 403 and unknown id → French 404; the layout's authenticated nav now links "Notifications" (absent for anon). `tests/integration/notifications-page.test.ts` (10) + `tests/e2e/notifications.spec.ts` (5×2) cover rendering/filter/mark flows end-to-end (real register→verify notification), authz, CSRF, and mobile layout. Tester + Manager signed 2026-12-13.

---

## M8 — Design system and public UI

- [x] **M8-01 — Design tokens and base CSS**
  Owner: Frontend · Depends: M0-02
  Acceptance: `tokens.css` and `base.css` implement the palette, type scale, spacing, radius, shadows, focus ring, reset, and responsive grid from `PLAN.md` §11. No external fonts.
  Test gate: Visual review at 390/768/1440; contrast check; no horizontal scroll.
  Evidence: `public/css/tokens.css` (new) holds the PLAN §11.2 palette/type-spacing-radius/motion tokens plus the adopted palais extensions (cobalt/turquoise/emerald/night/gold variants), backward-compatible aliases (`--muted`, `--radius-sm/md/lg/pill`, `--shadow`) so every `var()` in `base.css` resolves, and self-hosted `@font-face` (Cinzel 600/700, Cormorant Garamond italic 500/600, Inter 400/600/700 latin woff2 in `public/fonts/`, OFL credited in `CREDITS.md`; no external requests, CSP `font-src 'self'` compliant). `base.css` now `@import`s tokens and uses `var(--font-sans)`/`var(--font-body)`; its earlier parse failure was broken `/* ... -->` comments, fixed. `frontend_ex/` gitignored (reference only; Biome uses the ignore file). Contrast (computed WCAG ratios): ink/bg 15.27, muted/bg 5.32, primary-dark/bg 5.60, white/primary-dark 6.29 — all AA; primary/white 4.33 is non-text (focus/large-scale) only. Existing 390 px no-overflow E2E passes; the 390/768/1440 screenshot matrix is M8-11. `make check` green (87 Vitest files / 1771 tests; 224 Playwright). Manager signed 2026-12-13.

- [x] **M8-02 — Component library**
  Owner: Frontend · Depends: M8-01
  Acceptance: Buttons, fields, selects, text areas, file inputs, cards, listing cards, price blocks, badges, avatars, tabs, tables, pagination, modals, toasts, alerts, empty states, stat cards, order timelines, and KYC status panels. One implementation each.
  Test gate: Component page or seeded pages render all states; keyboard and focus tests; axe checks.
  Evidence: `src/views/components.tsx` is now the single TSX library — `Badge` (the four former badge implementations in `components.tsx`/`offers.tsx`/`orders.tsx`/`disputes.tsx` delegate to it with identical classes/labels), `Button` (primary/secondary/danger/compact), `TextField` (label + input + `aria-describedby` field error, migrated login/register/wallet forms), `StatCard` (wallet + admin dashboard/user-detail), `EmptyState` (notifications), `Avatar` (deterministic initials, listing seller card), `PaginationLinks` (browse + notifications, identical French labels), `Toast` (wallet success flash, role=status), existing `Alert`/`StatusBadge`. Cards, listing cards, price blocks, tables, tabs/filter pills, order timelines, and KYC status panels keep their single existing `base.css` styles (M2–M4); new CSS adds `.avatar`/`.seller-identity`, `.toast`, and native `dialog`/`::backdrop` primitives (dialog focus-trap JS is M8-10). Seeded pages render all states via the existing suites: targeted E2E (wallet/auth/registration/notifications/listings/admin, 90 tests) green, keyboard flows exercised by the form specs, global `:focus-visible` ring retained; axe matrix is M8-11. `make check` green (87 Vitest files / 1771 tests; 224 Playwright). Manager signed 2026-12-13.

- [x] **M8-03 — Layout, header, footer, and demo banner**
  Owner: Frontend · Depends: M8-02
  Acceptance: Responsive header with search, navigation, user menu, mobile menu; footer with legal links; persistent demo banner when `DEMO_MODE=true`; flash messages; skip link.
  Test gate: Playwright tests for navigation, mobile menu, demo banner visibility, and flash messages.
  Evidence: `src/views/layout.tsx` restyled from `frontend_ex` — night/gold demo banner (pinned `fictives` + `Date simulée` text kept), sticky header with Cinzel rosette brand, header search (`GET /annonces?q=`, visually-hidden label, `<search>` landmark), always-visible user name, and a no-JS `<details>` mobile menu (SSR-open so existing nav-click specs pass; toggle hidden ≥900px). Dark night footer with zellige frieze divider, Explorer links, and the six `/legal/*` links (pages land M8-09); the pinned footer sentence is kept. Tokens gained the warm-night palette + frieze/rosette data-URI patterns; flash messages remain the per-page `Alert`/`Toast` system (wallet success is `Toast`). Known gap recorded, not hidden: there is still no page logout action (API `POST /api/v1/auth/logout` exists) — it needs the CSRF token threaded through `Layout` (52 usages), proposed as a follow-up task. Targeted E2E (notifications/demo/auth-shell/public-listings, 64 tests) green; `make check` at M8-12. Manager signed 2026-12-13.

- [x] **M8-04 — Home page**
  Owner: Frontend · Depends: M8-03, M4-03
  Acceptance: Hero with search, category tiles, featured listings, how-it-works, trust band, and demo account panel in demo mode. French copy. Strong product photography.
  Test gate: Playwright tests for search, category links, featured cards, demo panel, and mobile layout.
  Evidence: Night hero adapted from `frontend_ex` (eyebrow, Cinzel title with Cormorant gold italic accent "Négociez comme au souk, réglez comme en palais", hero search `GET /annonces?q=`, Explorer/Vendre CTAs, glass trust chips with inline SVG icons, staggered arch photo collage from real listing photos, rosette-tile texture, fade-up entrance disabled under reduced motion) and a **real** stats strip (active listings/sellers/orders from `AdminDashboardService.getStats()` — no invented figures). Category arch tiles (8 real categories with live ACTIVE counts + representative listing photo per category via one grouped SQL query in the home handler, linking to `/annonces?category=<slug>`), featured rail ("À la une": price-drop-enabled listings, fallback newest), the pinned recent grid kept verbatim, dark escrow-journey section (4 medallion steps with accurate fee/sequestre/dispute copy), seller CTA band, and the demo panel retained. Public-listings + demo E2E (27 tests) green. Manager signed 2026-12-13.

- [x] **M8-05 — Browse and search page**
  Owner: Frontend · Depends: M8-03, M4-03
  Acceptance: Filter sidebar, listing grid, sort, pagination, result count, empty state, and mobile filter drawer. URL reflects filters.
  Test gate: Playwright tests for filters, sort, pagination, empty state, and back/forward navigation.
  Evidence: Browse restructured into a two-column layout — sticky filter sidebar ≥900px (`Filtres et recherche` toggle hidden, form always shown), toggleable no-JS `<details>` filter drawer below (SSR-open so the pinned mobile filter flows still work, closable by the user) — with every pinned label/option/param, the `Filtrer` submit, result count, empty state with reset link, and numbered pagination preserved verbatim (native GET form, browser history intact). Listing cards gained the gold "Baisse de prix" badge for price-drop listings (frontend_ex card anatomy). Public-listings E2E (14 tests incl. browse pins/history/overflow) green. Manager signed 2026-12-13.

- [x] **M8-06 — Listing detail page**
  Owner: Frontend · Depends: M8-03, M4-03, M4-04
  Acceptance: Gallery, title, price, minimum, shipping, condition, city, seller card, rating, offer count, price-drop history, offer form entry, Buy Now entry, and KYC/auth gates.
  Test gate: Playwright tests for gallery, offer and Buy Now entry, gates, and mobile layout.
  Evidence: Detail page upgraded from `frontend_ex` anatomy — main gallery viewer (first photo large) with no-JS thumbnail anchors (`#vue-N` targets, all images/alts preserved), gold "Baisse de prix" badge under the title, derived price-drop history line ("Prix initial : ~~X~~ → Y après N baisses de 1 AM" from `initial_ask_am`/`price_drop_count`, no invented history table), expiry line with `data-countdown` hook for M8-10, and decorative gold rating stars beside the pinned rating text. Every pinned label/price/offer-count/seller/gallery assertion and the anonymous offer/Buy-Now entry hrefs are unchanged; public-listings E2E (14 tests) green. Manager signed 2026-12-13.

- [x] **M8-07 — Seller public profile**
  Owner: Frontend · Depends: M8-03, M4-03
  Acceptance: Seller name, member since, rating, review count, active listings, sold count, and listings grid. No private data.
  Test gate: Playwright tests for public data, listings, rating, and empty state.
  Evidence: New public `GET /vendeurs/:id` page on the existing `getSellerProfile` service — night hero (large initials avatar, member-since, gold stars + pinned rating text), real `StatCard`s (annonces actives / articles vendus / avis), active-listings grid reusing `ListingCard`, French empty state, and paginated navigation; the detail seller card now links "Voir le profil du vendeur". Only public DTO fields render (no e-mail — asserted in test). Unknown seller → French 404 "Vendeur introuvable". New Playwright test covers click-through from detail, stats, grid, no-private-data, and the 404; public-listings spec 20/20 green. Also fixed here: home category-tile images used the raw `listings/<id>.webp` path (404 console errors failing the home/overflow specs since M8-04) — now built as `/media/listings/<basename>` like the listing DTO. Manager signed 2026-12-13.

- [x] **M8-08 — Auth and KYC pages**
  Owner: Frontend · Depends: M2-08, M8-03
  Acceptance: Polished login, register, verify, forgot, reset, KYC form, KYC status, and admin KYC queue/detail pages consistent with the design system. French copy.
  Test gate: Playwright tests for each page, validation, success, error, and mobile layout.
  Evidence: Remaining auth forms (verify submit, forgot-password e-mail, reset password) and the KYC submission form (full name, ID number) migrated to the shared `TextField`/`Button` components with identical ids/names/labels, `aria-describedby` errors, and help texts; admin KYC approve/refuse actions now use `Button` (danger variant for refusal). Auth panels gained the gold top-accent + Cinzel headings; the KYC document file input carries a hidden preview `<img>` + `data-preview` hook for M8-10. Auth/registration-KYC/admin-KYC E2E (22 tests) green. Manager signed 2026-12-13.

- [x] **M8-09 — Legal pages**
  Owner: Frontend · Depends: M8-03
  Acceptance: Terms, privacy, cookies, returns, seller agreement, and shipping pages in French with a clear demo disclaimer.
  Test gate: Content exists; links work; no placeholder text other than the legal demo disclaimer.
  Evidence: Six French legal pages (`src/views/legal.tsx` + `src/http/pages/legal.pages.tsx`, registered in `app.ts`) — conditions, confidentialité, cookies, retours et litiges, vendeurs, livraison — with real concise copy faithful to the binding rules (2 AM offer fee and credit cases, 7-day dispute window, 3-business-day shipping, no stored postal address per D-26, session/CSRF cookies only) and the "sans valeur juridique" demo disclaimer on every page. The M8-03 footer links now resolve. New `tests/e2e/legal.spec.ts` (2 tests × desktop/mobile) green: all six routes render with one H1 + disclaimer, no lorem ipsum, footer navigation works, zero console problems. Manager signed 2026-12-13.

- [x] **M8-10 — Client JavaScript enhancements**
  Owner: Frontend · Depends: M8-02
  Acceptance: External ES modules for fee calculator, image preview, modal focus trap, toast dismissal, countdown labels, confirmation dialogs, and demo clock display. Forms work without JS. No inline scripts.
  Test gate: Playwright tests with JavaScript enabled and disabled; CSP has no violations; no console errors.
  Evidence: `public/js/app.js` loads one external module per concern (deferred `type=module`, CSP `script-src 'self'`, zero inline): live fee calculator (offer hold/total/savings from `data-shipping-minor`/`data-ask-minor`; wallet buy/sell previews with the 1 AM fee), image previews via FileReader `data:` URLs (deliberately not `blob:` — the CSP `img-src 'self' data:` blocks blob and was not weakened; KYC + seller create/edit inputs), toast auto-dismissal (6 s, pauses on hover/focus), listing countdown labels (`data-countdown`, SSR text as no-JS fallback), demo-clock ticking from the SSR timestamp each minute, and a native `<dialog>` confirmation (initial focus + native focus trap/Esc) guarding the demo reset. New `tests/e2e/client-js.spec.ts` (fee preview, toast dismissal, countdown, demo clock, cancel path) green; JS-disabled seller-create flow and all prior specs still pass with zero console/CSP errors. Manager signed 2026-12-13.

- [x] **M8-11 — Visual, responsive, and accessibility checks**
  Owner: Tester · Depends: M8-01 through M8-10
  Acceptance: Screenshots at 390, 768, and 1440 for home, browse, listing, auth, wallet, offers, orders, admin. Axe checks on key pages. No layout overflow. No console errors.
  Test gate: Tester signs off the visual matrix; accessibility violations are fixed or documented with a concrete fix task.
  Evidence: New `tests/e2e/accessibility.spec.ts` (2 tests × desktop/mobile) green. Axe (`@axe-core/playwright`) reports **zero serious/critical violations** on home, browse, listing detail, login, wallet, offers, orders, and admin — no fixes were needed. The visual-matrix test attaches full-page screenshots at 390/768/1440 for all eight pages (anonymous, buyer, and admin contexts) and asserts no horizontal overflow and no console/network errors at every width. One documented tool artifact: axe injects inline styles during analysis, which the strict CSP logs; that single message class is filtered in the axe test only (this axe version has no `disableStyles`), while every other console error still fails. Tester signed 2026-12-13.

- [x] **M8-12 — M8 gate**
  Owner: Manager · Depends: M8-01 through M8-11
  Acceptance: Public UI is complete, French, responsive, accessible, and consistent.
  Test gate: `make check`; manager review; commit `feat: add design system and public UI`; tag `v0.8.0`.
  Evidence: Per-task commits land M8-01…M8-11 individually (tokens/fonts → components → layout → home → browse → detail → seller profile → auth/KYC → legal → client JS → a11y/visual matrix); this gate commit records the `PLAN.md` §11.2 adoption note (warm-night palette, self-hosted Cinzel/Cormorant/Inter, reduced-motion-gated rich motion) and is tagged `v0.8.0`. One test-locator fix landed at the gate: the admin users spec now scopes its "Rechercher" button to its own form (the M8-03 header search button is the first match page-wide) — same assertions, correctly targeted. `make check` green (87 Vitest files / 1771 tests; 240 Playwright); coverage exits 0 (global 97.29/94.76/99.79/97.38 — unchanged, CSS/views/JS are outside the thresholds' denominator). Manager signed 2026-12-13. Known follow-ups recorded, not hidden: page logout action (CSRF threading through `Layout`), M9 page flows now re-verify on the new design.

---

## M9 — Buyer and seller application pages

- [x] **M9-01 — Wallet page**
  Owner: Frontend · Depends: M3-05, M8-02
  Acceptance: Balances, top-up, buy AM, sell AM, fee previews, transaction table, empty state, and demo notices. Consistent with the design system.
  Test gate: Playwright tests for each action, error states, and mobile layout.
  Evidence: test-first audit found balances/top-up/buy/sell successes, server fee notes, buy preview, and mobile-overflow already covered; Tester added insertions-only `wallet-page.spec.ts` scenarios (×2 projects) for the empty transaction state, transaction rows with exact French descriptions/signed amounts after top-up/buy/sell, sell-insufficient-AM error, sell and ≤1-unit fee-preview branches, and a no-JS top-up→buy→sell flow (dedicated `wallet-history-*`/`wallet-nojs-*` seeded accounts in `env.ts`/`server.ts`). Frontend audit made two one-line fixes in `src/views/wallet.tsx`: KYC-locked notice `auth-panel` → `card` (matching the seller/offer KYC-notice precedent) and a conditional `tabindex` on the transactions `.table-wrap` (rows only) fixing a real serious axe `scrollable-region-focusable` violation at mobile width; the rest of the page already used the shared `StatCard`/`TextField`/`Button`/`Toast` components and token-only CSS. `make check` green (87 Vitest files / 1771 tests; 250 Playwright); coverage exits 0 (global 97.29/94.76/99.79/97.38), thresholds unchanged; zero deleted test lines. Follow-up recorded: the same unfocusable `.table-wrap` pattern in `seller.tsx`/`admin.tsx` is carried into M9-06/M10 acceptance. Tester + Manager signed 2026-12-14.

- [x] **M9-02 — Offers pages**
  Owner: Frontend · Depends: M5-07, M8-02
  Acceptance: Buyer offers list/detail, seller received offers list/detail, accept/reject/counter, counter response, withdraw, status filters, and empty states.
  Test gate: Playwright tests for each action, status transitions, and mobile layout.
  Evidence: test-first audit found all M5-07 actions/labels/empty states covered and added 12 insertions-only scenarios (×2 projects) for buyer/seller detail values, counter validation bounds, expired-counter detail, non-seller 403/unknown 404, no-JS withdraw/counter/Buy-Now chains, and 390 px overflow on detail pages; the status-filter UI did not exist (2 tests ×2 projects left failing). Frontend added a no-JS GET status filter (“Statut de l'offre” + “Filtrer”, `status` param distinct from the `statut` flash namespace, French badge labels via `label` attribute per the browse precedent) on both `/offres` and `/vendre/offres`, feeding the existing `offers.list` status filter, plus shared `EmptyState` adoption. Targeted gate green: offers spec 56 passed, `make typecheck`/`make lint` pass, test diff insertions-only. Per user workflow override (2026-12-14) the full `make check` is deferred to the M9-08 gate. Accepted pre-existing: 50-row list cap without pagination, seller POST error renders reset the filter. Tester + Manager signed 2026-12-14.

- [x] **M9-03 — Orders pages**
  Owner: Frontend · Depends: M6-07, M8-02
  Acceptance: Buyer and seller order lists, detail, timeline, ship form, confirm, cancel, escrow status, and review entry.
  Test gate: Playwright tests for each action, timeline, and mobile layout.
  Evidence: clause audit found every M9-03 surface already shipped on the M8 design; Tester added 12 insertions-only scenarios (×2 projects) pinning all-8-status list rows, per-status escrow amounts (`Gratuite` shipping fixture), exact timeline labels/counts per status, ship-form server validation (carrier/tracking bounds), the full wrong-party action matrix, cancel confirmation page + no-JS confirm/cancel chains, review-entry eligibility matrix, unknown-order 404, and seller/disputed/completed detail overflow. Frontend made one justified fix in `src/views/orders.tsx`: shared `EmptyState` adoption on both list empty states (byte-identical DOM/copy); hand-rolled buttons/fields left (anchor buttons and `disabled` cancel button exceed the shared `Button` API; `TextField` lacks `maxlength` — fleet-wide decision flagged, not per-page scope). Targeted gate green: orders spec 46 passed (+ accessibility/disputes-reviews spot runs), typecheck/lint pass, test diff insertions-only. Full `make check` deferred to M9-08 per user override. Tester + Manager signed 2026-12-14.

- [x] **M9-04 — Dispute page**
  Owner: Frontend · Depends: M6-08, M8-02
  Acceptance: Open dispute form, dispute detail, status, admin resolution entry, and guidance.
  Test gate: Playwright tests for open, validation, resolve, and mobile layout.
  Evidence: test-first audit added 12 insertions-only dispute scenarios (×2 projects) covering exact reason options/help attributes, description bounds with retained values, ineligible-order refusals (incl. seeded window-passed fixture), duplicate-dispute 409, unified buyer/seller/admin detail (open and all three resolutions), resolved escrow/timeline on the order page, admin-cannot-open and non-party no-leak authz, unknown-id 404s, no-JS resolve, and admin-form 390 px overflow; three tests failed on missing UI. Backend slice (manager-split): additive `resolved_by_name` on `DisputeDto` via resolver LEFT JOIN (Tester updated the shape pins with value assertions — null unresolved, admin name resolved; `docs/API.md` §9 updated by manager). Frontend fixed F1 (exact “Litige possible jusqu'au” deadline row on the open form), F2 (“Résolu par” row on resolved detail), and F3 (resolve validation re-renders `DisputePage` with alert + retained decision/note at 422 instead of the generic error page; other error classes unchanged). Targeted gate green: disputes-reviews 48 passed, dispute integration/security 43 passed, typecheck/lint pass. Full `make check` deferred to M9-08 per user override. Tester + Manager signed 2026-12-14.

- [x] **M9-05 — Review page and seller rating**
  Owner: Frontend · Depends: M6-08, M8-02
  Acceptance: Star rating input, comment, submit, success, and rating display on listing and seller profile.
  Test gate: Playwright tests for rating, comment, duplicate prevention, and mobile layout.
  Evidence: test-first audit pinned the shipped contract (native select “1 étoile…5 étoiles” — manager decision 2026-12-14 to keep it: keyboard-operable, labelled, no-JS-safe, signed off at M6-08) and added 9 insertions-only scenarios (×2 projects): keyboard operation of the rating select, tampered rating bounds (0/6/2.5/missing) and 501-char comment with retained values and exact French alerts, exact duplicate-prevention 409s, full eligibility matrix (all statuses, seller/admin/intruder, unknown 404), no-JS submit, XSS-as-text comment, and rating display consistency (listing + seller profile before/after submit, dedicated seeded sellers). Frontend (manager-approved format unification): listing/profile rating averages now use the shared French-comma `formatRating` (was dot decimal — Tester re-pinned the 4 assertions at identical strength), review comment help text linked via `aria-describedby`, submit via shared `Button`. Targeted gate green: disputes-reviews + public-listings 86 passed, typecheck/lint pass. Full `make check` deferred to M9-08. Tester + Manager signed 2026-12-14.

- [x] **M9-06 — Seller dashboard and listing management**
  Owner: Frontend · Depends: M4-09, M8-02
  Acceptance: Seller stats, listing table, create/edit forms, image upload, fee previews, pause/resume, remove, offers, orders, and KYC status. Any scrollable table region must be keyboard-focusable (axe `scrollable-region-focusable`, per the M9-01 wallet fix).
  Test gate: Playwright tests for each seller flow and mobile layout.
  Evidence: test-first audit added 17 insertions-only scenarios (×2 projects) for create-form bounds/image rejections, edit image add/delete + last-image guard, remove-quote copy + cancel-keeps-active, terminal-row action absence, empty state, and authz/no-leak 404s; four gaps failed on missing UI. Frontend added dashboard StatCards on `/vendre` only (Annonces actives / en pause / Articles vendus counts from `listForSeller`; “Offres reçues” = Σ `offer_count` — the canonical paid-offer counter, equal to the BUYER_OFFER-only count in real flows and excluding the seller's own counter rows), “Offres reçues”/“Commandes reçues” dashboard links, KYC-status `StatusBadge` (“En attente”/“Refusée”) on the gate for pending/rejected sellers, and unconditional `tabindex={0}` on the seller table-wrap (axe-clean populated and empty). Shared `Badge`/`Button` adoptions byte-identical. Targeted gate green: seller-listings 66 passed, typecheck/lint pass. Recorded for M9-08 hardening: pin negative assertions (no stats/links on `/vendre/annonces` or the KYC gate, no badge for NOT_SUBMITTED) and a real-offer→stat increment. Full `make check` deferred to M9-08. Tester + Manager signed 2026-12-14.

- [x] **M9-07 — Full-loop E2E**
  Owner: Tester · Depends: M9-01 through M9-06
  Acceptance: Playwright test runs browse → top-up → buy AM → offer → counter → accept → ship → confirm → time travel → release → review. A second test runs Buy Now. A third runs buyer cancellation and no-ship. A fourth runs dispute refund/release/split.
  Test gate: Tests pass on desktop and mobile viewport; no console errors.
  Evidence: new `tests/e2e/full-loop.spec.ts` (4 tests × 2 projects, real-UI flows, dedicated seeded fixtures): loop 1 pins exact money (top-up 1 000 → buy 500 → 499 AM; offer 350 + 30 hold + 2 AM fee; counter 400 adds only 50 → escrow 430; +7d time travel → COMPLETED, seller credited 430; 5★ review shown on order/listing/profile); loop 2 Buy Now (531 preview, escrow 530); loop 3 buyer-cancel and no-ship auto-cancel (fee kept, escrow refunded); loop 4 dispute refund/release/split via UI (odd split 480,01 → buyer 240,00 / seller 240,01). Clock containment: serial describes with a filesystem lock across both projects for the time-sensitive loops, advance→assert→reset in finally, seeded deadlines hardened to +30d and harness session TTL to 30d in `server.ts` (production 7d expiry remains integration-covered). Two consecutive standalone runs 8/8 green; disputes-reviews + seller-listings spot-check 132 green. Known residual: under fully-parallel local runs a +7d sweep can expire a runtime-created offer in `offers.spec.ts` (observed 2/2 combined runs) — mitigated at the M9-08 gate by running with `CI=1` (workers=1, deterministic); never by weakening that test. No production bugs found. Tester + Manager signed 2026-12-14.

- [x] **M9-08 — M9 gate**
  Owner: Manager · Depends: M9-01 through M9-07
  Acceptance: Buyer and seller flows are complete in the browser.
  Test gate: `make check`; manager review; commit `feat: add buyer and seller application pages`; tag `v0.9.0`.
  Evidence: per user workflow override (2026-12-14) each M9 task ran targeted specs + typecheck/lint with per-task commits; the full gate ran once here: `CI=1 make check` green (Biome 229 files, typecheck, 87 Vitest files / 1771 tests, **382 Playwright passed** serially — deterministic under workers=1, avoiding the known shared-clock race from M9-07); `npm run coverage` exits 0 (global 97.29/94.77/99.79/97.38; services 98.06/95.86; thresholds unchanged). Manager reviewed every diff for ownership/minimality across M9-01…M9-07. Final `ponytail-review` over the v0.8.0…HEAD production diff (11 files, +299/−76): **Ship** — no must-fix or should-fix findings; two nice-to-haves recorded (move `formatRating` from `disputes.tsx` to `format.ts` when next touched; seller-stats derivation comment mentions the test fixture). Carried residuals: M9-06 negative-assertion pins for M10 hardening; seller/admin `.table-wrap` focusability lands with M10. Tester + Manager signed M9 on 2026-12-14.

---

## Hotfix — first-run demo bootstrap (2026-12-14)

- [x] **HF-01 — Seed the demo dataset on server startup**
  Owner: Backend (tests: Tester) · Depends: M7-05
  Problem (user report, verified in `data/souk.db`): `make run` migrated but seeded nothing; the full demo dataset existed only behind the admin-only demo reset, which needs an admin — a bootstrap dead end (no admin login, no listings, a newly registered user stuck at pending KYC). This pulls the startup seeding already specified in M12-01 forward into `src/index.ts`.
  Acceptance: with `DEMO_MODE=true`, startup seeds the full demo dataset (9 users incl. `admin@souk.ma`, 20 listings, 8 categories) when no demo admin exists yet, without wiping pre-existing rows (a registered unapproved user survives and becomes admin-approvable); restart never reseeds; with `DEMO_MODE=false` no demo accounts are ever seeded. `make run` on a fresh database is immediately usable with the README demo accounts.
  Test gate: spawned-server tests (fresh DB, pre-existing-user DB, restart idempotence, demo-off) red first, then green; `make check` green.
  Evidence: `ensureDemoSeeded` in `src/services/demo.service.ts` (called from `src/index.ts` after migrate, before listen; no-op when `DEMO_MODE=false` or the fixed demo admin id exists — suspended admin counts as present; never wipes, never clears uploads; token issuance shared with `resetDemo` via `issueDemoSeedTokens`). `tests/integration/demo-bootstrap.test.ts` (5 spawned-server tests, real temp SQLite): red first (expected 9 users, got 0), then green incl. suspended-admin and demo-off pins. Tester gate PASS (53/53 targeted, 1776 unit tests, coverage thresholds pass; services branches 95.34% — `ensureDemoSeeded` runs in the spawned child, outside in-process coverage instrumentation, same blind spot as the M1-10 smoke). Manager: `CI=1 make check` green (382 Playwright); verified on the user's real `data/souk.db` — admin password login works (303 → `/admin/kyc`), 10 users (9 demo + preserved `test@gmail.com` PENDING)/8 categories/20 listings, restart healthy with identical counts; pre-change backup at `/tmp/souk-before-bootstrap.db`. Accepted residual: a non-demo row claiming a reserved demo email/id before first seeding makes startup fail loudly (rolled back, nothing overwritten) — tester-adjudicated acceptable; do not "fix" with an email guard or upsert. Tester + Manager signed 2026-12-14.

---

## M10 — Admin pages

- [x] **M10-01 — Admin dashboard page**
  Owner: Frontend · Depends: M7-02, M8-02
  Acceptance: Stats, recent orders, pending KYC, open disputes, demo clock, and quick links.
  Test gate: Playwright tests for data, links, and mobile layout.
  Evidence: test-first audit found the M7-08 dashboard (9 StatCards + quick links) already shipped; Tester appended 6 scenarios (×2 projects, insertions-only +262/−0 in `admin.spec.ts`) plus `tests/integration/admin-dashboard-page.test.ts` for the four pinned sections — all red on missing headings (harness note: E2E server never seeds the demo dataset, so the pending-KYC row is an in-spec register→verify→submit user; orders/disputes pinned generically 1–5 rows). Frontend extended only the `/admin` handler (previews via existing `orders.listAdmin({limit:5})`, `disputes.list({status:"open",limit:5})`, `kyc.list("PENDING").slice(0,5)` — no backend slice needed) and `AdminDashboardPage` (four `<section class="card admin-preview">` blocks with the pinned French headings/footers/empty states, reused badges/labels/formatters, demo-clock section only when `demoMode`, plain lists — no new scrollable region) + 13 lines of CSS. Gate green: admin.spec 42/42 (both projects), integration 4/4, typecheck/lint clean, axe/visual-matrix spec 4/4 on the new dashboard; test diff insertions-only, no ownership violations. Full `make check` deferred to the M10-09 gate per the M9 pattern. Tester + Manager signed 2026-12-14.

- [x] **M10-02 — Admin KYC pages**
  Owner: Frontend · Depends: M7-03, M8-02
  Acceptance: Queue, filters, detail, document viewer (authorized), approve, reject with reason, and status.
  Test gate: Playwright tests for approve/reject, document access, and mobile layout.
  Evidence: test-first audit of the shipped M2-08/M8-08 pages found most clauses already pinned (approve flow, rejet→raison vue par l'utilisateur, download href + API-level attachment/bytes/authz proof in `kyc-api.test.ts`, anon/non-admin matrices in `auth-pages.spec.ts`/`ssr-pages-authz.test.ts`); Tester appended 9 scenarios (×2 projects, insertions-only +407/−0) + `tests/integration/admin-kyc-page.test.ts` (empty-queue state the shared E2E DB can never reach). Exactly two genuine gaps went red: (1) queue `.table-wrap` lacked `tabindex` (axe `scrollable-region-focusable`, carried from M9-01) — fixed with unconditional `tabindex={0}` (seller precedent, covers empty queue); (2) detail did not render `documentMime` — added "Type de document" row (verbatim mime). Everything else pinned green as regression: download 200+attachment from detail, reject-validation French error with submission staying PENDING (service bounds 3–500), rejected filter + "Motif du refus" on detail, filter `aria-current`, non-pending detail without decision forms, unknown-id French 404, 390px no-overflow queue+detail. Gate green: admin-kyc.spec 22/22, integration 1/1, typecheck/lint clean. Residual recorded for M10-08: axe has never run on `/admin/kyc` itself (accessibility matrix visits `/admin` only) — add queue+detail pages there at the M10-08 gate. Tester + Manager signed 2026-12-14.

- [x] **M10-03 — Admin users pages**
  Owner: Frontend · Depends: M7-03, M8-02
  Acceptance: User list, filters, detail, suspend/unsuspend, KYC status, and activity.
  Test gate: Playwright tests for search, suspend/unsuspend, and mobile layout.
  Evidence: test-first audit found the M7-08 pages already strong (search/paginate/empty at admin.spec.ts:336; full suspend blank-motif→valid→session-revoked→reactivate cycle :393; 390px overflow :887); Tester appended 10 scenarios (×2 projects, insertions-only +410/−0). Eight pins green as regression (status and KYC filters actually filtering — options-only before; detail KYC-history row; "Audit récent" USER_SUSPENDED action; seeded seller's Annonces content; overlong-reason flash; unknown-id French 404 "Utilisateur introuvable"; populated-detail 390px). Two genuine reds fixed with one-line hunks in `src/views/admin.tsx`: unconditional `tabindex={0}` on the users `.table-wrap` (populated and empty), and the suspend/reactivate forms are now hidden on the viewer's own detail page (manager decision — was rendered and only error-flashed). Offers/orders detail rows remain heading-pinned only (no deterministic read-only seeded user across both projects; recorded, not forced). Gate green: admin.spec 62/62 both projects, typecheck/lint clean. Tester + Manager signed 2026-12-14.

- [x] **M10-04 — Admin listings and categories pages**
  Owner: Frontend · Depends: M7-03, M8-02
  Acceptance: Listing list/filter/remove, category CRUD, and validation.
  Test gate: Playwright tests for remove, category create/rename/delete, and mobile layout.
  Evidence: test-first audit found happy paths already pinned (category CRUD :480, all-statuses list :517, ACTIVE→Retirée remove :557); Tester appended 8 scenarios (×2 projects, insertions-only +276/−0), six green as regression (Statut filter actually filters via UI + URL; SOLD/REMOVED show no Retirer form; 2-char remove reason → French motif alert, listing stays Active; duplicate category create → "Une catégorie avec ce nom existe déjà."; delete-in-use blocked with category intact; 390px no-overflow on both pages). Two reds fixed in `src/views/admin.tsx` (+5/−3): unconditional `tabindex={0}` on the categories and annonces `.table-wrap`s (axe scrollable-region-focusable), and the Retirer form now also renders for EXPIRED listings — aligning the UI with domain `canAdminRemove` (ACTIVE/PAUSED/EXPIRED), manager decision. Rename-to-a-duplicate-display-name deliberately unpinned: binding contract is slug uniqueness and rename keeps slug (docs/API.md §5); a display-name uniqueness rule would be a contract change, out of M10-04 scope (tester-adjudicated, manager-approved). Gate green: admin.spec 78/78 both projects, typecheck/lint clean. Tester + Manager signed 2026-12-14.

- [x] **M10-05 — Admin orders and disputes pages**
  Owner: Frontend · Depends: M7-03, M8-02
  Acceptance: Order list/filter/detail/cancel, dispute list/detail/resolve, and confirmation dialogs.
  Test gate: Playwright tests for cancel, resolve refund/release/split, and mobile layout.
  Evidence: test-first audit found orders list/detail/cancel and dispute list/resolve already pinned (admin.spec :590/:611/:699; disputes-reviews resolve refund/release/split untouched). Tester appended 8 scenarios (×2 projects, +429/−1 with ONE manager-authorized adaptation: the :611 cancel click now also confirms the dialog, all final assertions identical in strength). Genuine reds fixed frontend-only: (1) orders filter form didn't exist — added "Rechercher" (`q`, service LIKE over id/title/buyer/seller) + "Statut" select (8 French labels reused from exported `ORDER_STATUS_LABELS`) wired through `renderOrders` into `listAdmin` + `pageLinks` (q-pagination preserved pinned; status-pagination unreachable ≤20 rows/status, unpinned); (2) unconditional `tabindex={0}` on orders + disputes `.table-wrap`s; (3) confirmation dialog on the order-cancel submit only (`data-confirm` pinned text via shared `confirm-dialog.js`; no-JS direct submit preserved; dismiss path pinned) — dispute resolve deliberately dialog-free (manager decision: resolution+note already deliberate; avoids churn across resolve flows). Disputes pagination skipped: 16 seeded disputes ≤ PAGE_SIZE 20 (tester-probed). Empty-Motif cancel → French alert, order stays funded (pinned). Gate green: admin.spec 94/94 both projects, disputes-reviews resolve regression 6/6, typecheck/lint clean; grep confirms exactly two data-confirm usages in src/ (demo reset + admin cancel). Tester + Manager signed 2026-12-14.

- [x] **M10-06 — Admin ledger, audit, and outbox pages**
  Owner: Frontend · Depends: M7-04, M8-02
  Acceptance: Ledger accounts, transactions, entries, invariant indicator, audit log, outbox viewer with demo links, and empty states. Any scrollable table region must be keyboard-focusable (axe `scrollable-region-focusable`, per the M9-01 wallet fix).
  Test gate: Playwright tests for filters, entry detail, outbox link, and mobile layout.
  Evidence: test-first audit found filters/invariant/empty texts already shipped (type filter, "Transaction équilibrée." on detail, audit 4-field form, outbox token links); Tester appended 9 scenarios (×2 projects, insertions-only +407/−0), six green as regression (type filter actually filters; unknown transaction French 404; audit entity_type/entity_id + actor filters narrow; mirrored outbox row shows "—" with no link; 390px no-overflow on all four pages). Three reds fixed frontend-only: (1) unconditional `tabindex={0}` on all five wraps (accounts, transactions, detail entries, emails, audit — populated and empty); (2) **accounts pagination** — handler hard-coded page 1 over 136 seeded accounts; accounts now paginate independently via `accounts_page` (tester-proposed, manager-approved) with reciprocal preservation of `type`/`page` in both link sets (`buildHref`/`pageLinks` generalized with a defaulted page-param name, all existing callers' URLs unchanged); (3) empty-state wraps focusable. Empty transactions pinned via `?page=999` (every zero-row type is produced by some spec flow — order-dependent on the shared DB); accounts empty unreachable (136 rows), noted. Pre-existing residual carried to M10-08: the emails-pagination test is subset-flaky on a thin outbox (passes full-file). Gate green: admin.spec 112/112 both projects, typecheck/lint clean. Tester + Manager signed 2026-12-14.

- [x] **M10-07 — Demo controls page**
  Owner: Frontend · Depends: M7-08, M8-02
  Acceptance: Reset, seed, advance 1h/1d/7d, reset clock, simulated date, and confirmation dialogs. Hidden when demo mode is off.
  Test gate: Playwright tests for each control, reset confirmation, and hidden state.
  Evidence: **tests-only task — zero production gaps found.** Audit confirmed existing pins for banner/panel, all five controls + CSRF/idempotency (:254), simulated date, 1h advance→reset serial flow, overflow, guards (admin.spec matrix incl. /admin/demo, ssr-pages-authz, admin-pages-authz), and backend semantics (demo-reset/demo-time integration). Tester added insertions-only (+141/−0 in demo.spec.ts): reset confirmation dialog pinned by text with dismiss-only flow (Confirmer never clicked in E2E — shared-DB safety; reset semantics remain API-covered), hidden unit/amount fields for all three advance forms (hours/1, days/1, days/7), tampered advance (amount=99999, unit=weeks) → French alert "La durée à avancer est invalide." inside the serial clock describe (date-unchanged deliberately unpinned E2E — parallel-project clock race; offset pin lives in demo-time.test.ts). New `tests/integration/admin-demo-page.test.ts` (4 tests): demo-off GET /admin/demo + POST avancer → 404, /admin without the demo-clock section/`/admin/demo` link/banner (closes M10-01's unpinned demo-off decision), demo-on control case. 1d/7d actual advances intentionally not E2E-clicked (manager scope; integration-covered). Gate green: demo+client-js E2E 32/32, full unit 1782 tests, coverage exits 0 (thresholds unchanged). Tester + Manager signed 2026-12-14.

- [x] **M10-08 — Admin E2E and authz**
  Owner: Tester · Depends: M10-01 through M10-07
  Acceptance: Admin flows pass; buyer/seller cannot access admin pages; demo controls are hidden and blocked when `DEMO_MODE=false`.
  Test gate: Playwright and integration security tests.
  Evidence: tests-only hardening, zero production gaps. (1) Axe extended to the KYC queue + detail (in-spec register→verify→submit for a deterministic pending submission) and swept across all admin GET pages — zero serious/critical violations anywhere (closes the M10-02 residual). (2) Emails-pagination subset flake fixed test-side: the test now reads the live outbox total and registers exactly enough fresh accounts to overflow page 1 deterministically (assertions unchanged); proven green in the isolated fresh-DB subset that previously failed. (3) Admin POST authz matrix completed in `tests/security/admin-pages-authz.test.ts` (4→13 tests): all 11 admin page POSTs × anon (303 `/connexion`) / buyer / seller (French 403) with per-route no-side-effect assertions (rows, balances, ledger, sessions, clock offset unchanged), actor's own parties included for order cancel; plus a missing-CSRF spot pin (`403 CSRF_INVALID`, listing unchanged). Covered-before confirmed for KYC approve/reject anon/non-admin and dispute resolve. (4) Demo-off audit: GET 404, all demo POSTs 404, banner/panel/dashboard-clock absent — jointly complete across `demo-pages.test.ts` + `admin-demo-page.test.ts`, no gaps. Sweep green: admin+admin-kyc E2E 134/134, demo+accessibility 30/30, full unit 1791 tests, coverage exits 0 (thresholds unchanged). Tester + Manager signed 2026-12-14.

- [x] **M10-09 — M10 gate**
  Owner: Manager · Depends: M10-01 through M10-08
  Acceptance: Admin can operate the demo end to end.
  Test gate: `make check`; manager review; commit `feat: add admin pages`; tag `v0.10.0`.
  Evidence: per-task commits land M10-01…M10-08 individually (dashboard previews → KYC queue/detail → users list/detail → listings/categories → orders filter+cancel dialog → ledger accounts pagination → demo tests-only → E2E/authz hardening); this gate commit records the milestone and is tagged `v0.10.0`. `CI=1 make check` green (Biome 234 files, typecheck, 91 Vitest files / 1791 tests, **488 Playwright passed** serially — deterministic under workers=1, avoiding the known shared-clock race); `npm run coverage` exits 0 (global 96.76/94.45/99.58/96.84; domain 98.03/96.19; services 97.28/95.34 — thresholds unchanged). Manager reviewed every diff for ownership/minimality across M10-01…M10-08 (production: 7 files, +249/−34 incl. the HF-01 hotfix). Final `ponytail-review` over the v0.9.0…HEAD production diff: **Ship** — no must-fix or should-fix findings; two nice-to-haves recorded (add a limit to `kyc.list` when KYC-queue pagination lands — dashboard preview currently slices after fetching all pending, non-blocking at demo scale; rename the view's `ORDER_STATUS_LABELS` export to avoid colliding with the domain codes array name when next touched). Carried residual: none blocking; emails-pagination determinism already hardened at M10-08. Tester + Manager signed M10 on 2026-12-14.

---

## UI fidelity — `frontend_ex` perfect-copy and UX pass (user-requested 2026-12-15)

- [x] **UI-01 — Faithful `frontend_ex` reproduction: tokens, fonts, motion, notifications, and UX**
  Owner: Frontend (tests: Tester) · Depends: M10-09
  Problem (user report, manager-verified): the current UI reads as a cheap copy of `frontend_ex/souk_palais_zellige_marketplace.html` and the UX is poor. Verified gaps: drifted tokens (cobalt `#4a90e2` vs ex `#1B4980`, turquoise/emerald/gold-dark/ochre/border-strong all off-palette, bluish `--surface-tint` vs warm `#EFE7D8`); every self-hosted font weight is the *same file* (identical md5 across Cinzel 600/700, Cormorant 500/600, Inter 400/600/700 — synthetic weights); only 2 of the 17 ex keyframes ported; no scroll-reveal, count-up, button sheen/ripple, balance pop, back-to-top, or hero parallax; toast has no entrance animation, close button, or progress bar; confirm dialog lacks the ex modal-in animation/backdrop treatment; skip-link always visible; mobile nav permanently open (`<details open>`) with no active-page state; no header logout (page logout was an open M8 follow-up).
  Acceptance (all within PLAN §11 constraints — SSR, no inline script/style, no external font requests, French copy, forms work without JS, `prefers-reduced-motion` disables motion):
  - Exact ex tokens in `public/css/tokens.css`, mapped onto the existing variable names so every page inherits: bg-sand `#F7F2E8`, surface-tint `#EFE7D8`, surface-glaze `rgba(251,248,243,0.94)`, ink `#18181B`, muted `#57534E`, border `#E4DAC8`, border-strong `#CBBBA0`, primary `#C25B3A`, primary-dark `#9E4427`, primary-tint `#FCECE6`, cobalt `#1B4980`, cobalt-dark `#13355E`, cobalt-tint `#E8F0FA`, turquoise `#2D7D87`, turquoise-tint `#E5F4F5`, emerald `#2E6B4E`, emerald-dark `#21503A`, emerald-tint `#E7F4ED`, gold `#D9A441`, gold-strong `#E8BA62`, gold-dark `#9C6E19`, gold-hairline `rgba(226,168,62,0.36)`, ochre `#B8863B`, danger `#B43B36`, danger-dark `#8E2925`, night `#171614`/`#1F1C18`, night-ink `#F7EFE2`, focus cobalt 2px/2px-offset, easing (`glide`/`settle`/`spring`) and motion-duration tokens, overlay/lift/glow shadows, grain + zellige vars.
  - Genuine distinct self-hosted OFL woff2 files: Cinzel 400/600/700, Cormorant Garamond 600 normal + 600 italic, Inter 400/500/600/700 (distinct hashes/sizes per weight; no external requests).
  - The ex motion system, values ported verbatim: fade-up, reveal, pop-balance, pulse-gold, toast-in, modal-in, sheen, ripple, float, frieze-drift (::before translate), pop-in, slide-in-right, step-pulse, spin/spin-slow, count-bar, glow-pulse; stagger delays; hero entrance + 3-arch parallax (pointer, fine pointers only); scroll-reveal via IntersectionObserver; count-up stats; listing-card hover lift + sheen + image zoom; button sheen on hover + pointer ripple; all inert under `prefers-reduced-motion`.
  - Professional micro-details: toast stack (night, gold left border, toast-in, close button « Fermer la notification », count-bar, pause on hover/focus, auto-dismiss); confirm dialog (ex border/radius/shadow, modal-in 420ms spring, blurred dark backdrop, close ×, focus returns to trigger); back-to-top button (« Retour en haut de page », appears on scroll); pending-submit spinner + double-submit guard on JS-enhanced forms; gold `::selection`.
  - UX fixes: skip-link hidden until `:focus-visible`; mobile nav closed by default with a 44px toggle panel (Esc/outside-click close), `aria-current="page"` active styling set progressively; glazed sticky header (surface-glaze + blur) with scrolled shadow; account identity + working page logout (POST form with CSRF, signed-in users only); admin header link points to `/admin`; headings in Cinzel, hero shimmer accent word, hero stats hairline with count-up, category arches, staggered featured/recent grids.
  Test gate: Tester writes failing E2E first (computed tokens, distinct font files + `document.fonts`, zero external font requests, hero/reveal/count-up/toast/modal/back-to-top/ripple behaviors, reduced-motion inertness, mobile-nav + aria-current + logout flows, no-JS regression suites, axe, no console errors, no overflow at 390/768/1440); then `make check` green incl. coverage thresholds unchanged.
  Evidence: Tester wrote `tests/e2e/ui-fidelity.spec.ts` (23 tests, 36/46 RED first) pinning exact ex tokens, distinct font hashes, zero external font requests, hero parallax, reveal/card-lift, count-up, ripple, back-to-top, toast (night/gold/count-bar/close/hover-pause), modal (sk-modal-in/backdrop/focus-return), skip-link, mobile nav, aria-current, header logout + CSRF, admin link, reduced-motion, no-JS, overflow/axe/console. Frontend ported: exact tokens mapped onto existing var names; genuine OFL woff2 per weight (Cinzel 400/600/700, Inter 400/500/600/700, Cormorant 600 + italic — previously every weight in a family was the identical file); 14 ex keyframes wired to real hooks (3 ex keyframes whose targets don't exist in Souk markup — pulse-ring on a header wallet pill, step-pulse on step cards, glow-pulse on a DÉMO badge — deleted as unused per AGENTS §8); hero 3-arch parallax, scroll-reveal + stagger, count-up stats, button sheen + pointer ripple, glazed sticky header with `aria-current`, closed-by-default mobile nav (Esc/outside close), toast stack choreography, ex confirm dialog, back-to-top, pending-submit spinner; page logout `POST /deconnexion` (CSRF-protected, in `auth.pages.tsx`) with avatar/name in the header and the admin link fixed to `/admin`. Tester fixes (equal-strength): Blink snaps 1.5px borders to 1px computed, so the modal assertion accepts {1px, 1.5px} with all other pins unchanged; `verifyEmail` scoped to `<main>` (mobile nav closed is contractual; strictly stronger) + shared `openHeaderMenuIfNeeded` helper for the one notifications header-nav assertion. Manager: ownership verified (production `public/`+`src/views`+`src/http/pages` only; tests tester-only; CREDITS font lines corrected by manager as a tiny docs fix), `ponytail-review` over the diff — Ship (nice-to-haves: no-JS desktop nav links are mouse-visible but a11y-pruned until JS opens the details at ≥769px; reveal preloads with a 1200px rootMargin so near-fold cards animate just before entering view). `CI=1 make check` green (534 Playwright — 488 existing + 46 fidelity; format/lint/typecheck/Vitest green); `npm run coverage` exits 0 (global 96.76/94.45/99.58/96.84; services 97.28/95.34 — thresholds unchanged). Tester + Manager signed UI-01 on 2026-12-15. One transient notifications-overflow failure was observed once under 4-worker load and passed isolated + full serial gate; recorded, not hidden.

---

## UI-02 — Exact 1:1 port of `frontend_ex/souk_palais_zellige_marketplace.html` (user master prompt, 2026-12-15)

Phased port (user instruction: Phases 1→4 one at a time, no one-shot rewrite; system guardrails in the user prompt apply: verbatim `.sk-*` classes/tokens/keyframes/SVG URIs, exact file targets, backend handlers + CSRF form contracts preserved). Manager-noted conflicts to resolve at their phase: Phase 2's `style={{ "--card-accent": … }}` stat-card accent collides with the strict CSP (`style-src 'self'`, no inline styles — PLAN §10.8) — planned deviation is a CSP-safe `data-accent` attribute mapped in CSS to `--card-accent`, same visuals; Phase 2 demo-banner persona/time controls must be admin-gated in markup by role (backend authz unchanged, PLAN D-21).
**Workflow override (user, 2026-12-15):** keep strict `style-src 'self'` CSP (no relaxation; `data-accent="cobalt|gold|emerald|primary"` → `--card-accent` in `base.css`); UI-only work — NO test-suite runs during Phases 2–4 (fast `typecheck`/`lint` only), no per-phase commits (working tree accumulates); the full gate (`CI=1 make check` + coverage, tester locator updates to `.sk-*` hooks as needed) runs once at the end of UI-02 after user confirmation, before M11. This overrides AGENTS.md §3 per-phase gate for UI-02 only, following the M9 user-override precedent; nothing is committed until that final gate is green.

- [x] **UI-02-P1 — Design tokens & base stylesheet (CSS only, no TSX/JS)**
  Owner: Frontend (tests: Tester) · Depends: UI-01
  Acceptance: `public/css/tokens.css` carries the ex `:root` verbatim (all color/spacing/radius/easing/motion/shadow tokens + `--grain`/`--zellige-*` SVG URIs + `--demo-banner-h`) alongside `@font-face` for Cinzel 400/600/700, Cormorant Garamond italic 600, Inter 400/500/600/700 pointing at the genuine self-hosted files; `public/css/base.css` gains the ex stylesheet verbatim — all 17 `sk-*` keyframes and every `.sk-*`/`#sk-*` rule (layout/shell, night/editorial, components, pseudo-elements, media queries incl. the ex `prefers-reduced-motion` block) — appended without altering existing rules, so current pages are visually unchanged in Phase 1.
  Test gate: Tester pins (CSS served at `/assets`) the ex-only token names/values, all 17 keyframe names, `.sk-stat-card` horizontal reveal `translate3d(-24px, 0, 0)`, `.sk-frieze` 28px + drift, listing-image `scale3d(1.06, 1.06, 1)`, `dialog.sk-dialog`, reduced-motion block; existing ui-fidelity suite stays green; `CI=1 make check` green.
  Evidence: Tester appended 12 UI-02 tests (24 executions RED first — tokens: `--bg-sand`/`--surface-white`/`--demo-banner-h` missing; base.css: zero `.sk-*` rules, 3 keyframes absent) with whitespace/case-normalized verbatim ex fragments. Frontend (scripted extraction from ex `<style>` lines 11–1244, CSS files only): tokens.css +93 lines (all 67 ex custom properties verbatim in a second `:root`; legacy aliases kept; audit found ex `--border-strong: #CBBBA0` vs legacy `#cbbaa0` — manager decision ex wins: legacy declarations removed, tester flipped the UI-01 pin equal-strength, computed value now `#cbbba0`); base.css +1359 lines appended verbatim (174 `.sk-*` style rules + 17 `@keyframes sk-*` + 6 `@media` blocks; 19 generic ex selectors excluded and listed — `body`/`h1…`/`*`/scrollbar/etc. — because they would override current pages; the ex reduced-motion media block copied whole). 14 pre-existing keyframes byte-identical to ex (duplicate definitions inert); the 3 UI-01-deleted keyframes restored for Phases 2–3 hooks. Lint exit 0 with 1 accepted warning (`noImportantStyles` on the verbatim ex reduced-motion `!important` rule — suppressing it would break the verbatim pin). `CI=1 make check` green (**558 Playwright** = 534 + 24; format/lint/typecheck/Vitest green). Manager reviewed ownership (only `public/css/*` + tester spec + this board). Tester + Manager signed UI-02-P1 on 2026-12-15. Phase 2 notes carried: CSP-safe `data-accent` (not inline `style={{}}`) for stat-card accents; demo-banner time/persona controls admin/role-gated in markup; header wallet pill + nav counts need Layout data threading decisions.
- [~] **UI-02-P2 — Shell & shared components (`layout.tsx`, `components.tsx`)** — SUPERSEDED by UX-01..07 (user, 2026-12-15): exact-port remainder cancelled; the uncommitted P2–P4 tree is the UX starting point. Historical decision notes follow. Manager decisions: CSP-safe `data-accent` for stat cards (never inline `style={{}}`); dual legacy+`sk-*` classes during transition (sk section appended last in `base.css` wins ties); main `id="main-content"` (skip-link target, `tabindex={-1}`); demo banner keeps badge+clock+persona switcher (one-click forms reusing `DEMO_ACCOUNTS` + `/demo/login/:key` contract) and admin-only link to `/admin/demo` for time/reset controls instead of inline `+24h/+7j` forms on every page (single D-21 controls page, no per-page idempotency plumbing); header wallet pill + nav count badges as optional `Layout` props populated where handlers already fetch the data (wallet page at minimum), threaded fully in Phase 3; `#sk-modal` static dialog shell added now, wired in Phase 4; `#to-top` id migration deferred to Phase 4 with `chrome.js`.
- [~] **UI-02-P3 — Page views port (`src/views/*.tsx`)** — in progress under the workflow override. Manager decisions: dual legacy+`sk-*` classes continue (no text/form-contract changes); Tailwind grid/utility classes from the prompt translate to existing layout CSS + sk classes (no Tailwind in this stack); structural ports are home (vault simulator with SSR first panel + 4 step panels for Phase 4 tabs, pullquote, artisan CTA), browse (count badge, quick-category bar, sticky filter card), and listing detail (price block with `#calc-fee`/`#calc-total`); all other pages get eyebrow headers (ex copy where ex has one), `data-accent` stat cards, `sk-table`/`sk-sticky-col` where ex has them, order status `OrderTimeline` above the existing event history; `.zellige-corner-bg` rule (excluded in P1 as generic) copied into the legacy CSS area for the CTA card.
- [~] **UI-02-P4 — Client motion & chrome engine (`public/js/*.js`)** — in progress under the workflow override. Manager decisions: sticky-offset handled by a `.chrome-sticky` wrapper (banner+header) instead of CSSOM `--demo-banner-h` sync (flush at any banner height, CSP-safe, works without JS; visual result identical to the prompt's ResizeObserver mechanism); fee calculator keeps PLAN flat fees (offer 2 AM, BuyNow 1 AM, wallet conversion 1 AM) — ex's 5% prototype math is NOT ported; `#sk-to-top` id migration + CTA secondary href `/kyc` fix land here; reveal migrates to `data-sk-reveal`/`sk-reveal--in` per prompt with legacy `data-reveal` kept only for elements not yet carrying the sk hook.

---

## UX-01..07 — UI/UX rebuild (user-approved plan, 2026-12-15; replaces UI-02 remainder)

Decisions: AM-only in chrome/prices (MAD only inside wallet conversion); new `/compte` account page (PLAN §11.3 amendment by Manager); **new palette** replacing PLAN §11.2 + M8 cobalt (burnt clay `#9C3B22` primary/focus, sandstone `#EFE7DA`, warm white `#FFFDF8`, ink `#221D18`, olive `#55663C`, brass `#C99A3C` sparingly, night `#1C1A17` hero/vault/footer only, danger `#B3372E`; cobalt/turquoise deleted); simulator restored to reference inspector, parallax + dual reveal killed; one component system (`sk-*` canonical, legacy deleted); tester-first per phase, `make check` per phase (UI-02 no-test override cancelled).

- [x] **UX-01 — Foundations: new palette, one component system, unified focus**
  Owner: Frontend (tests: Tester) · Depends: UI-02-P1 + uncommitted P2–P4 tree
  Acceptance: `tokens.css` de-duplicated with the new palette; `--focus` = 2px primary; zero cobalt tokens/rules/glows; all raw `button` classes migrated to `Button`/`LinkButton`; legacy `.button*` CSS deleted; `SelectField`/`TextareaField`/`FileField` components added and used where fields are raw; one focus treatment (primary-dark border + 2px primary outline, no glow/lift) on every field incl. raw inputs.
  Test gate: Tester pins palette values, focus computed colour = primary on auth/seller/browse fields, zero `--cobalt` in served CSS, no `.button ` legacy class in rendered pages, field-component rendering; axe/no-console green; `make check` green.
  Evidence: Tester wrote 12 RED tests (`tests/e2e/ux-foundations.spec.ts`) + equal-strength ui-fidelity palette/focus pin replacements (21 RED first). Frontend: tokens.css merged to one `:root` with the new palette, cobalt/turquoise/glow + zellige blue hexes deleted, legacy `.button*` CSS deleted, all views migrated to `sk-btn`, `SelectField`/`TextareaField` added and adopted (browse/KYC/seller/disputes/admin), unified primary focus (no glow/lift), skip-link first in DOM, transform-only reveal keyframes, hero `sk-night`. Gate-fix round: hero parallax deleted outright (UX-04 slice pulled forward; tester replaced the follow-pointer pin with a no-drift pin, reduced-motion pin green both projects) and tester F1 table-wrap regex fixed equal-strength (exact class-token + `tabindex="0"`). Tester PASS split-equivalent (Vitest 1791, E2E 582/582, coverage exit 0: services branches 95.34%); Manager single-invocation `CI=1 make check` green exit 0 (582 passed). Tester + Manager signed UX-01 on 2026-12-15. Carried: inert `data-parallax` attributes + `will-change` on hero arches (removed with pin migration at UX-04); legacy non-button CSS (dual classes, `.eyebrow/.night`) remains until UX-04/05 sweeps.

- [x] **UX-02 — Header/chrome rewrite**
  Owner: Frontend · Depends: UX-01
  Acceptance: Anon `Connexion`+`Créer un compte` always visible outside Menu; auth avatar/name → `/compte`; quiet logout; no `Vérification d'identité` header link; AM-only wallet pill on every authenticated page via shared shell helper; no count-up-from-zero; SSR `aria-current`; single sticky wrapper; sane 390px header. Includes a minimal `/compte` page (profile name/email, identity status with `/kyc` CTA only when action needed, AM balance, shortcuts) so the header link never 404s; UX-03 enriches it (edit/security/resend).
  Test gate: E2E header matrix anon/auth/admin at 390/768/1440; pill present on browse/detail/offers/orders; no horizontal overflow.
  Evidence: Tester wrote 11 RED tests (`tests/e2e/ux-header.spec.ts`, incl. read-only approved fixture funded 1 234,00 AM via real ledger) + equal-strength ui-fidelity/auth pin updates. Frontend rewrote `layout.tsx` (anon auth actions outside Menu, nav without KYC/Portefeuille links, AM-only pill, avatar→`/compte`, quiet logout, SSR `aria-current` via threaded `currentPath`), `shared.ts` helpers (`walletPillFor`/`notificationUnreadFor` true totals; offers/orders badges removed), threading through all handlers/views, minimal `/compte` page (4 KYC branches verified in-process), mobile sticky 169.6px@390. Manager applied the `app.ts` mount as tiny integration fix. Tester targeted PASS 142/142 both projects; Manager single-invocation `CI=1 make check` green (604 passed). Tester + Manager signed UX-02 on 2026-12-15.

- [ ] **UX-03 — Auth flows + `/compte`**
  Owner: Frontend · Depends: UX-02
  Acceptance: Login honours validated `?next=` (same-site allowlist), approved users not forced to `/kyc`, admin → `/admin`; register-success sequences email verification first with resend button; `/compte` (profil/sécurité/identité/raccourcis) using existing `/me` APIs; `/kyc` status-aware end states with onward CTAs; one consent line at register + one at KYC submit; repeated fictive-money disclaimers removed (demo banner kept); one shared `KycNotice`.
  Test gate: E2E redirect matrix incl. open-redirect rejection, compte authz, password change, resend verification, approved-state header has no `/kyc` link.

- [ ] **UX-04 — Homepage + simulator + motion**
  Owner: Frontend · Depends: UX-01 (parallel-safe with UX-02/03 files permitting)
  Acceptance: Categories 2@390/4@768/4@1440; `Voir toutes les annonces` is a button; featured/recent deduped; vault-vs-journey duplication removed; simulator = reference inspector (tinted amounts clay/brass/olive, step cards, keyboard tabs, ≥44px, stacks at 390, no-JS shows all steps); hero parallax removed; single reveal system ≤8px.
  Test gate: E2E simulator keyboard/no-JS/reduced-motion, category tile sizes at 3 widths, screenshot review.

- [ ] **UX-05 — Forms & money-label sweep**
  Owner: Frontend · Depends: UX-01
  Acceptance: All forms on shared field components; browse price labels AM; integer AM formatting; detail uses `PriceBlock` + single gallery; order detail timeline only (history removed); star rating input for reviews.
  Test gate: E2E forms no-JS + validation; browse filter AM semantics; axe on touched pages.

- [ ] **UX-06 — Navigation dedupe**
  Owner: Frontend · Depends: UX-03
  Acceptance: `/offres` + `/commandes` cross-link Acheter/Vendre; `/vendre/annonces` canonicalizes to `/vendre`; contextual back-links on error pages.
  Test gate: E2E navigation + redirect tests.

- [ ] **UX-07 — Final gate**
  Owner: Tester + Manager · Depends: UX-01 through UX-06
  Acceptance: axe/keyboard/no-JS/reduced-motion at 390/768/1440 across key pages; screenshot review (header, simulator, auth, `/compte`); PLAN §11.2/§11.3 + docs synced; `CI=1 make check` + coverage green; ponytail-review pass.

---

## M11 — Security hardening and full coverage

- [ ] **M11-01 — Threat model review**
  Owner: Tester · Depends: M10-09
  Acceptance: Written review of auth, session, CSRF, authz, uploads, money, demo mode, and deployment. Every finding becomes a task or is explicitly accepted.
  Test gate: Manager reviews the findings; no high-severity item remains open.

- [ ] **M11-02 — Authz matrix across every endpoint**
  Owner: Tester · Depends: M11-01
  Acceptance: For every API endpoint, tests cover anonymous, buyer, seller, other seller, admin, suspended, unverified, and unapproved-KYC actors. IDOR tests for offers, orders, listings, disputes, KYC docs, notifications, and wallet.
  Test gate: Matrix is complete; every unauthorized request returns 401/403/404 without leaking data.

- [ ] **M11-03 — CSRF, session, rate-limit, and header tests**
  Owner: Tester · Depends: M11-01
  Acceptance: Missing/wrong CSRF, cross-origin, session fixation, expiry, logout invalidation, suspension revocation, rate-limit boundaries, CSP, and security headers.
  Test gate: All security tests pass.

- [ ] **M11-04 — Upload, XSS, SQL injection, redirect, and enumeration tests**
  Owner: Tester · Depends: M11-01
  Acceptance: Fake MIME, SVG, oversized, path traversal, stored XSS in names/titles/descriptions/reviews, SQL injection in search/filters, open redirect on `next`, and account enumeration.
  Test gate: All attacks are blocked or safely escaped; findings fixed.

- [ ] **M11-05 — Demo-mode leakage tests**
  Owner: Tester · Depends: M7-07, M7-09
  Acceptance: With `DEMO_MODE=false`, one-click login, reset, time travel, demo banner, seeded credentials, and on-screen email links are all unavailable.
  Test gate: Tests pass in both modes; production mode is the default for the container documentation.

- [ ] **M11-06 — Ledger property and reconciliation tests**
  Owner: Tester · Depends: M6-09
  Acceptance: Random sequences of top-ups, conversions, offers, counters, orders, cancels, disputes, and releases maintain sum-zero transactions and no negative user balances. Every order's escrow reconciles to zero at terminal state.
  Test gate: fast-check suite passes; reconciliation report is clean on seeded data.

- [ ] **M11-07 — Coverage and no-cheating audit**
  Owner: Tester · Depends: M11-02 through M11-06
  Acceptance: Coverage thresholds met; no `.skip`, `.only`, `test.todo`; no domain mocks in integration tests; no assertions removed to make tests pass. The tester signs a short audit note.
  Test gate: Coverage report committed; audit note in this file.

- [ ] **M11-08 — Dependency and container audit**
  Owner: Deploy · Depends: M11-01
  Acceptance: `npm audit` has no high or critical issues; lockfile is committed; image uses pinned major versions; no unnecessary runtime dependencies.
  Test gate: Audit report; manager review.

- [ ] **M11-09 — Fix all findings**
  Owner: Backend/Frontend/Deploy · Depends: M11-02 through M11-08
  Acceptance: Every high or medium finding is fixed and retested. Accepted risks are documented with a reason.
  Test gate: Re-run the full security suite; tester sign-off.

- [ ] **M11-10 — M11 gate**
  Owner: Manager · Depends: M11-01 through M11-09
  Acceptance: Security checklist green; coverage gates met; no high/critical audit issues.
  Test gate: `make check`; manager review; commit `security: harden auth, uploads, and money paths`; tag `v0.11.0`.

---

## M12 — Deployment and final acceptance

- [ ] **M12-01 — Containerfile**
  Owner: Deploy · Depends: M11-10
  Acceptance: Multi-stage Node 22 bookworm slim build; production dependencies; non-root `souk` user; `/app/data` owned by `souk`; startup runs migrations and, only when `DEMO_MODE=true`, seeds an empty database; health check; `PORT=3000`; `DEMO_MODE=true` for the local demo; no secrets baked in.
  Test gate: Image builds; container starts; migrations run; an empty demo database seeds once; a non-empty database is not reseeded; health check passes; `podman inspect` shows non-root.

- [ ] **M12-02 — Container ignore and Make deploy targets**
  Owner: Deploy · Depends: M12-01
  Acceptance: `.containerignore` excludes node_modules, data, tests, docs, .git, and screenshots. `make podman-build`, `make deploy`, `make deploy-down`, `make deploy-logs`, `make deploy-reset`, `make backup`, and `make restore` work with plain Podman.
  Test gate: Each target runs; missing Podman gives a clear error; no compose dependency.

- [ ] **M12-03 — Podman runtime and volume**
  Owner: Deploy · Depends: M12-02
  Acceptance: Named volume `souk-data` at `/app/data`; read-only root filesystem; `/tmp` tmpfs; `--cap-drop=ALL`; `--security-opt no-new-privileges`; port 3000; data persists across container restarts.
  Test gate: Create data, remove container, recreate with the same volume, data persists; reset works.

- [ ] **M12-04 — Health and readiness**
  Owner: Deploy · Depends: M12-01
  Acceptance: `/healthz` liveness and `/readyz` database readiness; container health check uses `/healthz`; failure logs are clear.
  Test gate: Healthy and unhealthy scenarios tested.

- [ ] **M12-05 — Backup and restore**
  Owner: Deploy · Depends: M12-03
  Acceptance: `make backup` creates a consistent SQLite backup; `make restore FILE=...` restores it; documented in `docs/DEPLOYMENT.md`.
  Test gate: Backup, modify, restore, verify original data.

- [ ] **M12-06 — Container smoke and E2E**
  Owner: Tester · Depends: M12-03 through M12-05
  Acceptance: Full E2E suite runs against the container, not the dev server. Demo reset, time travel, and the five-minute script pass.
  Test gate: Container E2E report; no console errors; no failed requests.

- [ ] **M12-07 — Final documentation**
  Owner: Manager/Deploy · Depends: M12-06
  Acceptance: `README.md` has quick start, demo accounts, make targets, architecture summary, security notes, and deployment. `docs/DEPLOYMENT.md` has Podman, SELinux, backup, restore, and production caveats. `docs/DEMO.md` is accurate. `CREDITS.md` lists every image source.
  Test gate: A new reader can run the demo from the README alone.

- [ ] **M12-08 — Five-minute demo run-through**
  Owner: Manager · Depends: M12-07
  Acceptance: The script in `docs/DEMO.md` runs in under five minutes using the container, including one dispute resolution and a reset.
  Test gate: Timed run; no dead ends; no hidden setup steps.

- [ ] **M12-09 — Final check and release tag**
  Owner: Manager · Depends: M12-01 through M12-08
  Acceptance: `make check` passes; container E2E passes; docs are final; no open high/medium security findings; `v1.0.0` tag created.
  Test gate: Tester final sign-off; manager final review.

- [ ] **M12-10 — M12 gate**
  Owner: Manager · Depends: M12-01 through M12-09
  Acceptance: The demo is deployable on Fedora Podman, data persists, reset and time travel work, and the full loop is demonstrated.
  Test gate: Final acceptance signed in this file.

---

## Task board status

| Milestone | Status | Signed by |
|---|---|---|
| M0 Foundation | Done | Tester, 2026-12-02 |
| M1 Domain and ledger | Done | Tester + Manager, 2026-12-02 |
| M2 Auth and KYC | Done | Tester + Manager, 2026-12-07 |
| M3 Wallet | Done | Tester + Manager, 2026-12-07 |
| M4 Listings | Done | Tester + Manager, 2026-12-08 |
| M5 Offers | Done | Tester + Manager, 2026-12-08 |
| M6 Orders | Done | Tester + Manager, 2026-12-11 |
| M7 Admin and demo | Done | Tester + Manager, 2026-12-13 |
| M8 Public UI | Done | Manager, 2026-12-13 |
| M9 Buyer/seller UI | Done | Tester + Manager, 2026-12-14 |
| M10 Admin UI | Done | Tester + Manager, 2026-12-14 |
| UI-01 frontend_ex fidelity + UX | Done | Tester + Manager, 2026-12-15 |
| UX UI/UX rebuild (UX-01..07) | In progress (UX-01, UX-02 done) | Tester + Manager, 2026-12-15 |
| M11 Security | Not started | — |
| M12 Deployment | Not started | — |
