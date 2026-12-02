# Souk — Test Strategy and Quality Gates

The tester is independent. It writes tests from `PLAN.md` and `docs/API.md`, not from the implementation. It never edits production code. It can reject a task.

A green `make check` is required before any commit. A skipped test is a failed gate.

---

## 1. Tools

| Tool | Purpose |
|---|---|
| Vitest | Unit, integration, and security tests |
| @vitest/coverage-v8 | Coverage thresholds |
| Playwright | Browser E2E, responsive checks, screenshots |
| @axe-core/playwright | Accessibility checks |
| fast-check | Property tests for money, ledger, fees, state machines |
| Biome | Format and lint |
| TypeScript | Static type checking |
| npm audit | Dependency audit |

No other test framework is added without manager approval.

---

## 2. Test layers

### 2.1 Unit tests

Pure functions and domain rules:

- Money parsing, formatting, bounds, and integer behavior.
- Fee calculation for every fee and fee credit.
- Price-drop math, floor, cap, and offer count.
- Minimum-offer validation.
- Business-day math.
- Ledger account selection and transaction construction.
- State-machine guards and transitions.
- Effect Schema validation edge cases.
- Error code mapping.

Unit tests may use pure test data. They must not touch the database or HTTP.

### 2.2 Integration tests

Real Hono app, real services, real temporary SQLite file, real migrations, real sessions, real CSRF, and real ledger. Test doubles are allowed only for:

- Clock, to control time.
- Email outbox, to inspect messages.
- File storage root, to use a temporary directory.
- Rate limiter, to reset windows.

Rules:

- No mocked repositories.
- No mocked ledger.
- No in-memory fake database.
- Each test file gets its own temporary database.
- Tests can run in parallel without interference.
- Every test cleans up its database and upload directory.

### 2.3 Security tests

Adversarial integration tests:

- Authz matrix.
- IDOR.
- CSRF.
- Rate limits.
- Session handling.
- Upload attacks.
- XSS.
- SQL injection.
- Open redirect.
- Account enumeration.
- Demo-mode leakage.
- Security headers and CSP.
- Ledger invariants under abuse.

### 2.4 E2E tests

Playwright against a real server and a fresh seeded database:

- Desktop Chromium and a mobile viewport.
- Full buyer/seller/admin loops.
- JavaScript disabled on at least one core flow to prove progressive enhancement.
- Console errors and failed requests fail the test.
- Axe checks on key pages.
- Screenshots at 390, 768, and 1440 px for visual review.

### 2.5 Property tests

fast-check sequences:

- Random money operations preserve ledger invariants.
- Random offers, counters, cancels, and disputes never produce a negative user balance.
- Price drops never go below the minimum or 50% of the initial ask.
- Every terminal order has zero escrow.
- Every terminal rejected/withdrawn/expired offer has zero hold.
- Fee credits never exceed the fee paid.

---

## 3. Test harness

The tester owns `tests/helpers/` and provides:

- `createTestDb()` — temporary SQLite file with migrations.
- `createTestApp()` — Hono app with test layers.
- `createUser()` — verified/KYC/suspended/admin variants.
- `createListing()`, `createOffer()`, `createOrder()`, `createDispute()`.
- `signIn()` — returns session cookie and CSRF token.
- `api()` — request helper that attaches cookies, CSRF, and idempotency keys.
- `advanceClock()` — moves the demo clock and runs the sweep.
- `getBalances()` — sums ledger entries for a user.
- `getOutbox()` — reads simulated emails.
- `assertLedgerBalanced()` — sum-zero check for every transaction.
- `assertNoNegativeUserBalances()`.

Factories must create valid data through the real services where the behavior matters. Direct inserts are allowed only for setting up preconditions that are not the subject of the test, and must still respect constraints.

---

## 4. Coverage gates

| Scope | Lines | Branches | Functions | Statements |
|---|---:|---:|---:|---:|
| `src/domain/**` | 95% | 95% | 95% | 95% |
| `src/services/**` | 95% | 95% | 95% | 95% |
| `src/**` overall | 85% | 85% | 85% | 85% |

Additional requirements:

- 100% of exported state-transition guards and handlers exercised.
- 100% of ledger transaction types exercised.
- Every API endpoint has at least one success test and one failure test.
- Every role/endpoint pair in the authz matrix has a test.
- Every error code is produced by at least one test.
- Coverage cannot be lowered to make a gate pass.

The tester commits the coverage report summary to the task board at each milestone.

---

## 5. Authz matrix

For every endpoint, the tester covers:

- Anonymous.
- Authenticated buyer.
- Authenticated seller.
- Another seller who does not own the resource.
- Admin.
- Suspended user.
- Unverified email.
- KYC not approved.
- Owner, where ownership matters.

Expected results:

- Missing session: `401 UNAUTHENTICATED`.
- Wrong role or ownership: `403 FORBIDDEN` or `404 NOT_FOUND` where hiding the resource is safer.
- Unverified email: `403 EMAIL_NOT_VERIFIED`.
- KYC missing: `403 KYC_REQUIRED`.
- Suspended: `403 ACCOUNT_SUSPENDED`.

Critical IDOR cases:

- Read/withdraw/accept/reject/counter another user's offer.
- Read/ship/cancel/confirm/dispute/review another user's order.
- Read another user's dispute.
- Read another user's KYC document.
- Read another user's notifications.
- Read another user's wallet transactions.
- Edit/remove another seller's listing.
- Remove a listing that has a funded order.
- Resolve a dispute as a non-admin.
- Access admin pages or APIs as a buyer or seller.
- Access the outbox as a non-admin.
- Access the ledger as a non-admin.

---

## 6. Security test list

### 6.1 Authentication and sessions

- Password hash format and timing-safe verification.
- Login error does not reveal whether the email exists.
- Session token is not stored in plaintext.
- Session fixation is prevented by rotation on login.
- Logout invalidates the session.
- Suspension invalidates all sessions.
- Seller suspension pauses active listings and cancels pending buyer offers and pending seller counters with the correct 50% credits; original `COUNTERED` rows stay terminal; buyer suspension cancels pending offers with 0% credits; funded orders and open disputes remain.
- Expired session is rejected.
- Cookie flags: HttpOnly, SameSite=Lax, Secure in production, correct path.
- Session cookie cannot be set by a non-HTTPS origin in production mode.

### 6.2 CSRF

- Missing token rejected.
- Wrong token rejected.
- Token from another session rejected.
- Cross-origin POST rejected.
- Valid form token accepted.
- Valid fetch token accepted.
- Auth POSTs protected.
- Demo login protected.

### 6.3 Rate limits

- Login per IP and per email.
- Registration per IP.
- Forgot password per email and per IP.
- Offer creation per user.
- Buy Now per user.
- Top-up/conversion per user.
- Upload per user.
- Demo reset/time travel per admin.
- `429` includes `Retry-After`.
- Rate limit windows reset correctly.
- `TRUST_PROXY=false` ignores forwarded headers.

### 6.4 Uploads

- JPEG, PNG, WebP accepted for listings.
- PDF accepted for KYC.
- SVG rejected for listings.
- Fake extension with wrong magic bytes rejected.
- Oversized listing image rejected.
- Oversized KYC document rejected.
- Path traversal filename is neutralized.
- More than three listing images rejected.
- KYC document is not reachable through the public media path.
- KYC document download requires admin.
- `Content-Disposition: attachment` on KYC documents.
- `nosniff` on media responses.

### 6.5 XSS

Stored XSS payloads in:

- User name.
- Listing title.
- Listing description.
- City.
- Offer message or review comment.
- Dispute description.
- Admin rejection reason.
- Category name.

All must render escaped. No `dangerouslySetInnerHTML`. No script execution in Playwright.

### 6.6 SQL injection

Payloads in:

- `q` search.
- Category filter.
- City filter.
- Sort parameter.
- Pagination parameters.
- Admin search.

All must be parameterized. The database must remain intact.

### 6.7 Open redirect and enumeration

- `next`/return URLs must be relative and same-origin.
- External `next` is rejected.
- Forgot-password response is identical for existing and missing emails.
- Login response is identical for unknown email and wrong password.
- Registration may reveal an existing email because the user needs to know; this is documented and accepted.
- Verification/reset tokens are not leaked in logs or public pages when `DEMO_MODE=false`.

### 6.8 Demo mode

With `DEMO_MODE=false`:

- One-click login returns `404`.
- Reset returns `404`.
- Time travel returns `404`.
- Demo banner is absent.
- Seeded demo accounts are not created.
- On-screen verification links are absent.
- On-screen reset links are never shown to unauthenticated visitors in either mode; reset links are admin-outbox-only.
- Admin outbox still exists but is admin-only and does not expose links on public pages.

With `DEMO_MODE=true`:

- One-click login works only for the fixed account list.
- Reset and time travel require admin and CSRF.
- Actions are audit-logged.
- The demo banner is visible.

### 6.9 Headers and CSP

- CSP is present and strict.
- No inline scripts or styles.
- `X-Content-Type-Options: nosniff`.
- `X-Frame-Options: DENY`.
- `Referrer-Policy`.
- `Permissions-Policy`.
- `Cross-Origin-Opener-Policy`.
- `Cross-Origin-Resource-Policy`.
- HSTS only in production.
- No `X-Powered-By`.

### 6.10 Money and ledger abuse

- Negative amounts rejected.
- Zero amounts rejected where a minimum exists.
- Oversized amounts rejected.
- Duplicate idempotency key with different payload rejected.
- Double accept/reject/counter rejected.
- Double ship/confirm/cancel/dispute/review rejected.
- Offer fee charged exactly once.
- Hold released exactly once.
- Escrow released exactly once.
- Split remainder correct.
- No user balance goes negative under random sequences.
- Every transaction sums to zero.

---

## 7. Domain test list

### 7.1 Money and fees

- AM/MAD parse and format.
- Integer minor units.
- 1 AM = 1 MAD.
- Listing fee 2 AM.
- Material edit fee 2 AM.
- Removal fee 2 AM or 10 AM.
- Offer fee 2 AM.
- Buy Now fee 1 AM.
- Top-up fee 1 AM.
- Redemption fee 1 AM.
- Minimums and maximums.
- Fee credits 0%, 50%, 100% per the binding table.

### 7.2 Ledger

Every transaction type in `PLAN.md` §8.2:

- Welcome bonus.
- Demo top-up.
- Buy AM.
- Sell AM.
- Listing fee.
- Edit fee.
- Removal fee.
- Offer fee.
- Offer hold.
- Hold release.
- Hold difference.
- Hold to escrow.
- Buy Now escrow.
- Escrow release.
- Escrow refund.
- Escrow split.
- Fee credit.

For each: exact accounts, exact signed amounts, sum zero, user balance guard.

### 7.3 Listings

- Ask bounds.
- Minimum offer `ceil(ask / 2)`–ask, including odd asks.
- Minimum equal to ask disables offers.
- Shipping bounds.
- Duration 7/14/30.
- Condition enum.
- Price-drop floor and cap.
- Price drop after paid offer.
- Price drop with disabled rule.
- Expiry and 24-hour grace.
- Pause/resume.
- Material vs free edit.
- Removal with and without pending offers.
- Removal with funded order rejected.
- Admin removal.

### 7.4 Offers and counters

- Offer at minimum accepted.
- Offer below minimum rejected.
- Offer at or above ask rejected.
- One pending offer per buyer per listing.
- Buyer cannot be seller.
- KYC and verification gates.
- Offer fee and hold.
- Withdraw, reject, expiry credits.
- Counter bounds.
- Counter additional hold and excess release.
- Counter price match against the current ask.
- Counter accept, reject, expiry.
- Counter survives listing expiry for its own 24-hour window.
- Price match on offer acceptance.
- Accept from an expired listing inside the grace moves it to `SOLD`.
- Accept auto-rejects other offers.
- Buy Now auto-rejects offers.
- Listing removal cancels offers.

### 7.5 Orders

- Funded order totals.
- Ship before deadline.
- Ship after deadline rejected.
- Confirm delivery.
- Auto-confirm at 14 days.
- Dispute window at 7 days.
- Buyer cancel before shipment.
- Buyer cancel after shipment rejected.
- No-ship auto-cancel.
- Admin cancel funded only.
- Escrow release after window.
- No release while disputed.
- Review only after completed/split.
- One review per order.

### 7.6 Disputes

- Open only within 7 days.
- One dispute per order.
- Refund, release, and split outcomes.
- Split remainder.
- Fee kept.
- Escrow zero after resolution.
- Review allowed after split, not after refund.

---

## 8. E2E scenarios

### 8.1 Full loop

1. Open home.
2. One-click login as buyer.
3. Top up fake MAD.
4. Buy AM and see the 1 AM fee.
5. Browse a listing.
6. Submit an offer and see the hold and total.
7. Log in as seller.
8. Counter the offer.
9. Log back in as buyer.
10. Accept the counter.
11. Log in as seller.
12. Ship with tracking.
13. Log in as buyer.
14. Confirm delivery.
15. Log in as admin.
16. Advance 7 days.
17. Verify escrow release and completed order.
18. Log in as buyer.
19. Leave a review.
20. Verify the review appears on the seller profile and listing.

### 8.2 Buy Now

- Login as buyer, Buy Now a listing, verify fee, escrow, order, listing sold, other offers cancelled.

### 8.3 Cancellation and no-ship

- Buyer cancels a funded order before shipment; verify refund and fee kept.
- Advance past the ship-by deadline; verify auto-cancel and refund.

### 8.4 Dispute

- Deliver an order.
- Open a dispute.
- Admin resolves as refund.
- Repeat for release and split.
- Verify ledger and statuses.

### 8.5 Admin

- Approve KYC.
- Reject KYC with reason and resubmit.
- Suspend and unsuspend a user.
- Remove a listing.
- Cancel a funded order.
- View ledger, audit, outbox.
- Reset the demo.
- Advance time.

### 8.6 Responsive and accessibility

- Home, browse, listing, wallet, offers, orders, admin at 390, 768, 1440.
- No horizontal overflow.
- Axe checks pass on key pages.
- Keyboard-only navigation through login, offer form, and admin resolution.
- Focus visible.
- Reduced motion respected.

### 8.7 Progressive enhancement

- Disable JavaScript.
- Register, login, browse, offer, accept, ship, confirm, review.
- All must work.

---

## 9. Test data

- Use deterministic factories with fixed seeds where randomness is needed.
- Never use real personal data.
- Use `@example.com` emails except seeded demo accounts.
- Use small amounts and one large amount to test bounds.
- Use French characters and long strings to test encoding and layout.
- Use malicious strings only in security tests.
- Clean up every temporary database and upload directory.

---

## 10. No-cheating rules

The tester must enforce all of these:

1. No `.skip`, `.only`, `test.todo`, or commented-out tests.
2. No test removed or weakened to make the suite pass.
3. No assertions replaced with `expect(true).toBe(true)`.
4. No integration test that mocks the domain, services, or database.
5. No test that only checks a status code when the behavior involves money, status, or ownership.
6. No test that depends on execution order.
7. No test that depends on the developer's local database.
8. No test that leaves data behind.
9. No coverage threshold lowered.
10. No snapshot-only tests for critical flows.
11. No direct SQL updates used to set up the exact behavior under test.
12. No hidden sleeps used instead of clock control.
13. No test that passes with the feature removed.
14. Mutation spot-check: for critical domain files, the tester breaks one branch and confirms at least one test fails, then restores the file.

If an implementer asks to change a test, the tester inspects the reason. If the test is wrong, the tester fixes the test and records why. If the implementation is wrong, the implementation changes.

---

## 11. Commands

| Command | Runs |
|---|---|
| `make test-unit` | Vitest unit, integration, and security |
| `make test-e2e` | Playwright |
| `make test-security` | Security subset |
| `make coverage` | Vitest with coverage and thresholds |
| `make check` | Format check, lint, typecheck, full test suite |
| `make audit` | npm audit |

`make check` is the only merge gate. A developer may run a subset during work; the manager runs the full gate before committing.

---

## 12. Milestone sign-off

The tester signs each milestone in `TASKS.md` only when:

- The milestone's tests pass.
- Coverage gates pass.
- The security checks for the milestone pass.
- No cheating rule is violated.
- The tester has run the tests on a clean database and a fresh build.
- The tester has no unresolved high-severity finding for the milestone.

The manager does not tag a milestone without the tester's sign-off.
