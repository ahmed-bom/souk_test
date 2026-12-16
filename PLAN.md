# Souk — Master Plan

**Status:** Approved 2026-12-02. M0 and M1 complete and signed off; M2 next.  
**Date:** 2026-12-02  
**Product:** Souk, a paid-offer contract marketplace with escrow and the A-Money (AM) token  
**Market:** Morocco, French UI, MAD, Africa/Casablanca  
**Deliverable:** A deployable local demo with fake money, fake users, and fake data  
**Rule:** No product code is written until this plan is approved.

---

## 0. How to read this plan

This is the binding source of truth. It is not a phase-one sketch. It defines the complete product, every money rule, every state transition, the architecture, the security model, the test gates, the agent team, the delivery order, and the deployment.

Supporting documents:

- `TASKS.md` — the ordered backlog. Every task has an owner, dependencies, acceptance criteria, and a test gate.
- `AGENTS.md` — how the manager and the four sub-agents work together.
- `docs/API.md` — the HTTP contract.
- `docs/TESTING.md` — the test strategy, security matrix, and coverage gates.
- `docs/DEPLOYMENT.md` — Podman deployment, volumes, backups, and runbook.
- `docs/DEMO.md` — demo accounts, seed data, and the five-minute script.
- `README.md` — quick start and project map.

If a document conflicts with this plan, this plan wins. A change to any binding rule requires the user's approval and a new entry in the decision log.

---

## 1. What we learned from the two attempts

### A-Shop

- The specification grew to 2,080 lines and covered more than the implementation could deliver.
- The backend was only a partial slice of the specification.
- The taste-skill workflow consumed a large amount of time on UI perfection before the product was complete.
- Tests were narrow compared with the feature surface.

**Correction in Souk:** one binding scope, one task board, a lightweight design system, and an independent tester whose gate cannot be skipped.

### SMCshop

- The Phase 1 marketplace was broad and well documented, but it used a different stack and a different product direction.
- The UI was functional but visually average.
- The paid-offer and token model was isolated as a demo, not the product.

**Correction in Souk:** Hono, TypeScript, Effect, and the contract marketplace are the product from the first commit. The visual system is defined before implementation, not after.

### Both

- There was no single source of truth connecting product rules, API, tests, and delivery.
- Work started before the product's money rules and failure paths were settled.

**Correction in Souk:** this plan settles the money rules and state machines first. The task board and test matrix are derived from them.

---

## 2. Product definition

### 2.1 One sentence

Souk is a Moroccan marketplace where sellers list a single item at an asking price and a public minimum offer, buyers pay a flat fee to submit a binding offer backed by escrow, sellers accept, reject, or counter, and the platform holds the money until delivery and the dispute window are complete.

### 2.2 Actors

- **Visitor** — browses public listings, seller profiles, and legal pages.
- **User** — a registered account. A user can buy and sell; selling requires KYC approval.
- **Seller** — a user with KYC approval who has published at least one listing.
- **Buyer** — a user with KYC approval who submits offers or uses Buy Now.
- **Admin** — reviews KYC, removes listings, resolves disputes, views the ledger, and controls the demo.
- **Platform** — marketplace facilitator and escrow agent. It is not a party to the sale.

### 2.3 Demo promise

A visitor can open the app, use one-click demo accounts, and complete the full loop in under five minutes:

browse → top up fake MAD → buy AM → make an offer → seller counter → buyer accepts → seller ships → buyer confirms → time travel past the dispute window → escrow releases → buyer reviews.

The demo also opens with seeded offers, orders, disputes, and payouts in every important state, so the product can be inspected without clicking through everything.

### 2.4 Non-goals

The following are explicitly out of scope for this build:

- Real money, real cards, real bank accounts, or a real payment service provider.
- Real KYC providers, real identity documents, or real personal data.
- Crypto, P2P token transfers, trading, speculation, or yield.
- Multi-currency, multi-country, or VAT/tax calculation.
- Multi-quantity listings, variants, or stock management.
- Auto-accept thresholds.
- Promotion pool, referral credits, or paid promotions.
- Returns shipping workflow; disputes are admin-resolved only.
- Carrier label generation or carrier APIs.
- Email delivery over SMTP; the outbox is simulated locally.
- SMS, OTP, mobile apps, recommendations, fraud scoring, or analytics.
- Background job infrastructure; deadlines are processed by a lazy sweep.
- Horizontal scaling; SQLite is single-instance by design.

---

## 3. Binding decision log

Each decision is normative. The IDs are used in tasks and tests.

| ID | Decision |
|---|---|
| **D-01** | The product is the paid-offer contract marketplace (Model B), not the original seller-guarantee or prize-pool model. |
| **D-02** | Scope is the core contract marketplace: auth, single-tier KYC, AM wallet, listings, offers, counters, price drops, escrow orders, shipping, basic disputes, reviews, admin, notifications, and demo controls. |
| **D-03** | The deliverable is a deployable local demo with SQLite, fake users, fake data, and fake money. It is not a production payment system. |
| **D-04** | Market is Morocco. UI copy is French. Currency is MAD. 1 AM = 1 MAD. Time zone is Africa/Casablanca. |
| **D-05** | Stack: Node 22 LTS, TypeScript, Hono, Hono JSX server-side rendering, Effect (pragmatic), Effect Schema, Drizzle ORM, better-sqlite3, SQLite. |
| **D-06** | The frontend is server-rendered Hono JSX with progressive enhancement and hand-written CSS. No React, Vue, Svelte, Tailwind, or SPA router. |
| **D-07** | Tests: Vitest for unit, integration, and security; Playwright for browser E2E; fast-check for ledger and domain invariants; axe-core for accessibility. |
| **D-08** | Deployment uses plain Podman commands, a named volume, a non-root container user, and a health check. No podman-compose dependency. |
| **D-09** | KYC is a single simulated tier. Email verification and KYC approval are required before any transaction. |
| **D-10** | Fee schedule is flat: listing 2 AM, material edit 2 AM, removal 2 AM or 10 AM with pending offers, offer 2 AM, Buy Now 1 AM, token top-up 1 AM, token redemption 1 AM. |
| **D-11** | Fee credits: seller rejects 50%; seller ignores or offer expires 100%; buyer withdraws 50%; buyer rejects or ignores a counter 50%; offers auto-rejected by another sale or listing removal 50%; buyer cancels before shipment 0%; seller fails to ship 0%; dispute refund, split, or release 0%. In every order failure, the platform keeps the fee; escrow is refunded, split, or released according to the resolution. |
| **D-12** | An offer holds the offer amount plus shipping. The offer fee is charged immediately. A counter adds only the positive difference between the contract price and the original offer to the hold, and releases any excess; the fee does not change. |
| **D-13** | Escrow reaches the seller only after the seven-day dispute window closes. There is no separate 24-hour payout hold. |
| **D-14** | Disputes resolve as refund, release, or 50/50 split. The offer fee is never returned. |
| **D-15** | If the seller does not ship within three business days, the order auto-cancels, the buyer is refunded the escrow, and the platform keeps the fee. |
| **D-16** | Listings auto-publish after KYC approval. Admins can remove listings; there is no pre-publication moderation queue. |
| **D-17** | Price drop is opt-in per listing: 1 AM per paid offer, never below the public minimum, capped at 50% of the initial ask. |
| **D-18** | Token conversion is 1:1 with a flat 1 AM fee per top-up and per redemption. |
| **D-19** | Reviews are buyer-to-seller only, one per order, allowed after the order is completed or split. |
| **D-20** | Notifications are in-app plus a local email outbox. |
| **D-21** | Demo controls: reset, seed, time travel, and one-click login. All are disabled when `DEMO_MODE=false`. |
| **D-22** | Planning documents are `PLAN.md`, `TASKS.md`, `AGENTS.md`, and the `docs/` set. |
| **D-23** | Product images are new free-license photos downloaded locally, with a credits file. |
| **D-24** | The new project lives in a fresh `souk/` directory. A-Shop and SMCshop remain untouched as reference. |
| **D-25** | No open questions after approval. New work that is not in this plan requires explicit user approval. |
| **D-26** | No shipping address is stored. Buyer and seller arrange shipping directly using the counterparty contact e-mail shown on the order. The shipping fee, carrier, tracking, and deadlines remain part of the order. |

---

## 4. Money rules

### 4.1 Units

- All internal amounts are integer minor units. AM and MAD both have two decimals.
- 1 AM = 1 MAD.
- The database stores integers only. No floating-point money.
- Display uses `Intl.NumberFormat('fr-MA')` for MAD and a French AM format.
- User AM accounts must never go negative. System and platform accounts may go negative; they represent issuance and revenue.

### 4.2 Fee table

| Fee | Amount | Paid by | When | Refundable |
|---|---:|---|---|---|
| Listing fee | 2 AM | Seller | On publish | No |
| Material edit fee | 2 AM | Seller | On edit | No |
| Removal fee, no pending offers | 2 AM | Seller | On removal | No |
| Removal fee, pending offers | 10 AM | Seller | On removal | No |
| Offer fee | 2 AM | Buyer | On offer submission | Partial credits per D-11 |
| Buy Now fee | 1 AM | Buyer | On Buy Now | No |
| Token top-up fee | 1 AM | User | On MAD → AM | No |
| Token redemption fee | 1 AM | User | On AM → MAD | No |

Material edit fields: asking price, minimum offer, shipping fee, category, condition, and price-drop toggle.  
Free edit fields: title, description, images, and city.

### 4.3 Fee credits

| Event | Credit | Escrow |
|---|---:|---|
| Seller rejects an offer | 1 AM (50%) | Hold released |
| Seller ignores an offer until it expires | 2 AM (100%) | Hold released |
| Listing expires and the 24-hour grace ends without a seller decision | 2 AM (100%) | Hold released |
| Buyer withdraws a pending offer | 1 AM (50%) | Hold released |
| Buyer rejects or ignores a seller counter | 1 AM (50%) | Hold released |
| Seller accepts one offer; all other pending buyer offers and pending seller counters are auto-rejected | 1 AM (50%) each | Holds released |
| Listing is removed or admin-removed with pending offers | 1 AM (50%) each | Holds released |
| Buyer cancels before shipment | 0 | Escrow refunded |
| Seller fails to ship | 0 | Escrow refunded |
| Dispute resolved as refund | 0 | Escrow refunded |
| Dispute resolved as split | 0 | Escrow split |
| Dispute resolved as release | 0 | Escrow released |

Fee credits are paid from platform revenue to the buyer's AM available balance.

### 4.4 Escrow and payout

1. On offer submission, the buyer's AM available balance is debited by `offer + shipping` into the buyer's held balance, and by `2 AM` into platform revenue.
2. On counter acceptance, the contract price is `min(counter, current ask)`. The buyer's held amount is adjusted to `contract price + shipping`: add the positive difference between the contract price and the original offer, or release the excess. The fee does not change.
3. On acceptance, the held amount `contract price + shipping` moves to platform escrow. The contract price is `min(offer, current ask)` when the price dropped.
4. If the price dropped below the offer, the difference `offer - contract price` is released from held to the buyer's available balance before the escrow move.
5. On rejection, expiry, withdrawal, or cancellation before a contract, the hold is released to the buyer's available balance.
6. On order cancellation or refund, escrow returns to the buyer's available balance.
7. On order completion, escrow moves to the seller's available balance.
8. On a split, escrow is divided 50/50. The buyer receives the floor half; the seller receives the remainder.
9. The platform keeps every offer fee and Buy Now fee in all failure cases listed in D-11.

### 4.5 Worked examples

**Top-up and conversion**

- The user adds 1,000 fake MAD. MAD balance: 1,000.
- The user buys 500 AM. AM credited: 499 AM. Platform revenue: +1 AM. MAD balance: 500.
- The user sells 100 AM. MAD credited: 99 MAD. Platform revenue: +1 AM. AM balance decreases by 100.

**Listing and offer**

- Ask: 500 AM. Minimum offer: 250 AM. Shipping: 30 AM. Price drop enabled.
- Buyer offers 400 AM. Fee: 2 AM. Hold: 430 AM. Total if accepted: 432 AM.
- Seller accepts. Contract price: 400 AM. Escrow: 430 AM. Seller receives 430 AM after the dispute window. Platform keeps 2 AM.
- Buyer's total is 432 AM. The ask plus shipping plus Buy Now fee would have been 531 AM. The saving is 99 AM.

**Price drop and price match**

- Ask 500 AM, ten paid offers arrive. The ask drops 1 AM per offer to 490 AM, never below 250 AM.
- An offer of 495 AM was submitted before the drop. At acceptance, the contract price is `min(495, 490) = 490`. Five AM are released to the buyer. Escrow is 520 AM. The seller receives 520 AM. The fee is unchanged.

**Counter**

- Buyer offers 400 AM; hold is 430 AM. Seller counters 450 AM.
- The buyer accepts. The additional hold is 50 AM. Total held: 480 AM. Escrow: 480 AM. Fee remains 2 AM. Buyer total: 482 AM.

**Rejected offer**

- Offer 400 AM; fee 2 AM; hold 430 AM. Seller rejects.
- Hold 430 AM returns. Fee credit 1 AM. Buyer's net fee loss is 1 AM.

**Ignored offer**

- Offer 400 AM; fee 2 AM; hold 430 AM. Seller does not respond for 48 hours.
- Hold 430 AM returns. Fee credit 2 AM. Buyer's net fee loss is 0.

**No shipment**

- Order escrow 480 AM. Seller misses the three-business-day deadline.
- Order auto-cancels. Buyer receives 480 AM. Platform keeps the 2 AM fee.

**Dispute**

- Order escrow 480 AM. Buyer opens a dispute within seven days of delivery.
- Refund: buyer receives 480 AM; platform keeps 2 AM.
- Release: seller receives 480 AM; platform keeps 2 AM.
- Split: buyer receives 240 AM; seller receives 240 AM; platform keeps 2 AM.

**Buy Now**

- Ask 500 AM; shipping 30 AM; fee 1 AM. Buyer pays 531 AM.
- Escrow 530 AM. Seller receives 530 AM after the dispute window. Platform keeps 1 AM.

---

## 5. Marketplace rules

### 5.1 Accounts, verification, and KYC

- Registration requires a name, a valid email, and a password of at least 8 characters with at least one letter and one digit.
- Registration signs the user in, sends a verification email to the outbox, and grants 1,000 fake MAD when the email is verified.
- New users may log in before verification, but every transaction endpoint requires a verified email.
- KYC requires a full name, an ID type (CIN or passport), an ID number, and one document image or PDF.
- KYC submissions are `PENDING` until an admin approves or rejects them. Rejected users may resubmit.
- A user must have an approved KYC to top up, buy AM, sell AM, offer, Buy Now, or publish a listing.
- A suspended user cannot log in. Suspension revokes all sessions.
- Suspension effects:
  - Seller: all `ACTIVE` listings become `PAUSED`; pending and countered offers are cancelled with a 50% credit each and their holds are released; funded orders remain and follow the normal deadlines; the seller must be unsuspended and resume listings manually.
  - Buyer: pending offers are cancelled with a 0% credit and their holds are released; counters awaiting the buyer expire with a 50% credit as normal; funded orders remain and follow the normal deadlines; open disputes stay with the admin.
  - Admin: unsuspending restores login; it does not automatically resume listings or reopen offers.
- A user can both buy and sell. There is one marketplace account per user.

### 5.2 Listings

- One item per listing. No quantity or variants.
- Required: title (5–120 characters), description (20–5,000 characters), category, condition, city, asking price, minimum offer, shipping fee, duration, and 1–3 images.
- Asking price: 10–500,000 AM.
- Minimum offer: between `ceil(asking price / 2)` and the asking price, integer AM. It is public. If it equals the asking price, offers are disabled and the UI directs buyers to Buy Now.
- Shipping fee: 0–500 AM. Free shipping is allowed.
- Duration: 7, 14, or 30 days.
- Conditions: `NEUF`, `COMME_NEUF`, `BON_ETAT`, `USAGE`.
- Cities: a fixed seeded list of Moroccan cities used by the listing form and filters. Cities are not admin-managed in this demo.
- Publishing charges the 2 AM listing fee.
- The seller must have enough AM available for the listing fee, material edit fee, or removal fee. Otherwise the action is rejected with `INSUFFICIENT_FUNDS`; the listing state does not change.
- Listings auto-publish after KYC approval. Admins can remove a listing with a reason. Admin removal does not charge the seller a removal fee; it is audit-logged and cancels pending buyer offers and pending seller counters with the normal 50% credits; original `COUNTERED` rows remain terminal.
- A seller can pause and resume a listing. Pausing blocks new offers; pending offers remain and can be accepted or rejected.
- A seller can edit a listing while it is `ACTIVE` or `PAUSED`. Material edits cost 2 AM. Existing offers remain valid; new offers must satisfy the new minimum.
- A seller can remove a listing while it is `ACTIVE` or `PAUSED`. The fee is 2 AM with no pending offers and 10 AM with pending offers. Removal cancels pending buyer offers and pending seller counters with a 50% fee credit each and releases their holds; original `COUNTERED` rows remain terminal.
- A listing cannot be removed if it has a funded order.
- Price drop is opt-in. When enabled, every paid offer drops the current ask by 1 AM, never below the public minimum, capped at 50% of the initial ask (rounded up to the next integer AM). Because the minimum offer is already at least `ceil(initial ask / 2)`, the minimum is the effective floor. The drop applies after the offer is successfully submitted.
- The current ask is public. Individual offer amounts are private. The number of paid offers is public.
- Expired listings cannot receive new offers. Pending buyer offers get a 24-hour grace; their expiry is clamped to `min(offer expiry, listing expiry + 24h)`. If the seller does not decide within the grace, the offer expires with a 100% fee credit. During the grace the seller may accept or reject pending buyer offers but may not create new counters. Accepting during the grace moves the listing to `SOLD`.
- Seller counters keep their own 24-hour expiry even if the listing expires. The buyer may accept or reject the counter within that window, and acceptance moves the expired listing to `SOLD`.

### 5.3 Offers and counters

- Offers are private. There is no public bid ladder.
- An offer must be at least the public minimum and strictly below the current ask. At or above the ask, the buyer must use Buy Now.
- An offer is valid for 48 hours.
- The offer fee is 2 AM and is charged at submission.
- The hold is `offer + shipping`.
- The buyer can withdraw a pending offer before the seller responds. The hold is released and 1 AM is credited.
- The seller can accept, reject, or counter a pending offer.
- Rejection releases the hold and credits 1 AM.
- Acceptance creates an order at `min(offer, current ask)` plus shipping. The difference from the offer is released if the price dropped.
- A counter must be greater than the original offer and at most the current ask. It is valid for 24 hours. It supersedes the original offer. No new fee is charged. On acceptance, the contract price is `min(counter amount, current ask)`; the buyer adds only the positive difference between that contract price and the original offer to the hold, or receives a release if the contract price is lower.
- The buyer can accept or reject a counter. Rejection or expiry releases the hold and credits 1 AM.
- Accepting an offer, accepting a counter, or using Buy Now closes the listing and auto-rejects every other pending buyer offer and pending seller counter with a 50% credit each. Original `COUNTERED` rows remain terminal historical records.
- The seller cannot make an offer on their own listing. The buyer cannot be the seller.
- A buyer cannot have two pending offers on the same listing.

### 5.4 Buy Now

- Buy Now is always available while the listing is `ACTIVE` and the buyer is not the seller.
- The price is the current ask plus shipping.
- The fee is 1 AM.
- Buy Now creates a funded order immediately and closes the listing.
- Other pending buyer offers and pending seller counters are auto-rejected with a 50% credit each; original `COUNTERED` rows remain terminal.

### 5.5 Orders and shipping

- An order is created from an accepted offer, an accepted counter, or Buy Now.
- At creation, the order is `FUNDED`; escrow already covers the item price plus shipping.
- No shipping address is stored. The buyer and seller arrange shipping directly using the contact e-mail shown on the order.
- The seller must ship within three business days. Business days are Monday–Friday in Africa/Casablanca; holidays are ignored.
- Shipping requires a carrier name and a tracking number.
- The buyer may confirm delivery at any time after shipment.
- If the buyer does not confirm, the order auto-confirms 14 days after shipment.
- Delivery starts a seven-day dispute window.
- If no dispute is opened, escrow releases to the seller when the window closes and the order becomes `COMPLETED`.
- The buyer may cancel before shipment. Escrow is refunded; the fee is kept.
- If the seller misses the shipping deadline, the order auto-cancels. Escrow is refunded; the fee is kept.
- An admin can cancel a `FUNDED` order with a reason. Escrow is refunded; the fee is kept.
- An order that is cancelled or refunded does not return the listing to `ACTIVE`; the seller must create a new listing.

### 5.6 Disputes and reviews

- The buyer can open one dispute per order within seven days of delivery.
- The dispute freezes escrow.
- The admin resolves as refund, release, or 50/50 split.
- The offer fee is never returned.
- The buyer can review the seller once the order is `COMPLETED` or `SPLIT`.
- A review has a rating from 1 to 5 and a comment of up to 500 characters.
- A refunded or cancelled order cannot be reviewed.
- The seller's rating is the average of all reviews and is shown on listings and the public profile.

### 5.7 Deadlines

| Event | Deadline | Processing |
|---|---|---|
| Offer expiry | 48 hours after submission | Lazy sweep, 100% credit |
| Counter expiry | 24 hours after counter | Lazy sweep, 50% credit |
| Listing expiry | Seller-selected 7/14/30 days | No new offers; buyer offer expiry clamped to a 24-hour grace; counters keep their own 24 hours |
| Ship by | 3 business days after funding | Lazy sweep auto-cancels and refunds |
| Auto-confirm | 14 days after shipment | Lazy sweep marks delivered |
| Dispute window | 7 days after delivery | Lazy sweep releases escrow |
| Email verification | 24 hours | Token rejected after expiry |
| Password reset | 1 hour | Token rejected after expiry |
| Session | 7 days | Session rejected after expiry |

The sweep runs inside a transaction at the start of each request and after demo time travel. It is idempotent and safe to run repeatedly.

### 5.8 Notifications

In-app notifications and outbox emails are created for:

- Email verification and password reset.
- KYC submitted, approved, and rejected.
- Wallet top-up, AM purchase, and AM redemption.
- Listing published, paused, resumed, removed, expired, and sold.
- Offer received, accepted, rejected, countered, withdrawn, and expired.
- Order funded, shipped, delivered, completed, cancelled, and disputed.
- Dispute resolved.
- Review received.

Notifications never contain passwords, session tokens, or document contents. Email links contain single-use tokens. The outbox is admin-only. In demo mode, the registration success page may show the verification link for the just-registered user; password reset links remain admin-only.

---

## 6. State machines

### 6.1 User

```
ACTIVE --suspend--> SUSPENDED
SUSPENDED --unsuspend--> ACTIVE
```

KYC status:

```
NOT_SUBMITTED --submit--> PENDING
PENDING --approve--> APPROVED
PENDING --reject--> REJECTED
REJECTED --resubmit--> PENDING
```

### 6.2 Listing

```
ACTIVE --pause--> PAUSED
PAUSED --resume--> ACTIVE
ACTIVE --order created--> SOLD
PAUSED --order created--> SOLD
EXPIRED --pending offer accepted in grace--> SOLD
ACTIVE --expire--> EXPIRED
PAUSED --expire--> EXPIRED
ACTIVE --remove--> REMOVED
PAUSED --remove--> REMOVED
ACTIVE --admin remove--> REMOVED
PAUSED --admin remove--> REMOVED
EXPIRED --admin remove--> REMOVED
```

Rules:

- `SOLD` and `REMOVED` are terminal. `EXPIRED` is terminal after the grace and any seller counters resolve; accepting a pending offer or counter during the window moves it to `SOLD`.
- No new offers in `PAUSED`, `SOLD`, `EXPIRED`, or `REMOVED`.
- Pending buyer offers remain valid in `PAUSED` and during the expiry grace. Seller counters keep their own 24-hour window.
- Removal cancels pending buyer offers and pending seller counters.
- A listing with a funded order cannot be removed.

### 6.3 Offer

Buyer's original offer:

```
PENDING --withdraw--> WITHDRAWN
PENDING --reject--> REJECTED
PENDING --counter--> COUNTERED
PENDING --accept--> ACCEPTED
PENDING --expire--> EXPIRED
PENDING --listing removed--> CANCELLED
PENDING --other offer accepted--> CANCELLED
COUNTERED --terminal--> COUNTERED
```

Seller counter, a separate row with `kind = SELLER_COUNTER`:

```
PENDING --buyer accepts--> ACCEPTED
PENDING --buyer rejects--> REJECTED
PENDING --buyer ignores until expiry--> EXPIRED
PENDING --listing removed--> CANCELLED
PENDING --other offer accepted--> CANCELLED
```

The counter has `parent_offer_id`, no fee, and a 24-hour expiry. The original buyer offer stays `COUNTERED`; the counter row carries the outcome. Accepting the counter creates the order from the counter row and leaves the original as a terminal historical record. Cancelling a countered offer after listing removal or another acceptance targets the counter row; the original remains `COUNTERED`.

### 6.4 Order

```
FUNDED --ship--> SHIPPED
FUNDED --buyer cancel--> CANCELLED
FUNDED --no-ship deadline--> CANCELLED
FUNDED --admin cancel--> CANCELLED
SHIPPED --buyer confirm--> DELIVERED
SHIPPED --auto-confirm--> DELIVERED
DELIVERED --dispute window closes--> COMPLETED
DELIVERED --dispute opened--> DISPUTED
DISPUTED --refund--> REFUNDED
DISPUTED --release--> COMPLETED
DISPUTED --split--> SPLIT
```

`CANCELLED`, `REFUNDED`, `COMPLETED`, and `SPLIT` are terminal.

### 6.5 Dispute

```
OPEN --refund--> RESOLVED_REFUND
OPEN --release--> RESOLVED_RELEASE
OPEN --split--> RESOLVED_SPLIT
```

### 6.6 Forbidden transitions

Every state machine rejects unknown transitions with a conflict error. The test suite must prove that each forbidden transition leaves balances, holds, escrow, and status unchanged. The tester owns this matrix.

---

## 7. Architecture

### 7.1 Stack

| Layer | Choice |
|---|---|
| Runtime | Node 22 LTS |
| Language | TypeScript, strict |
| HTTP | Hono |
| Rendering | Hono JSX server-side rendering |
| Business effects | Effect (pragmatic) |
| Validation | Effect Schema |
| Database | SQLite via better-sqlite3 |
| ORM and migrations | Drizzle ORM and drizzle-kit |
| Styling | Hand-written CSS with design tokens |
| Client JS | Small ES modules, progressive enhancement |
| Unit and integration tests | Vitest |
| Browser tests | Playwright |
| Property tests | fast-check |
| Accessibility | axe-core via Playwright |
| Lint and format | Biome |
| Package manager | npm |
| Container | Podman, named volume, non-root |

### 7.2 Principles

1. **One source of truth.** This plan and `TASKS.md` drive the work.
2. **Smallest correct change.** Every agent follows the Ponytail approach: no speculative abstraction, no duplicate layers, no unneeded dependencies.
3. **Domain first.** Money, fees, state transitions, and deadlines are pure and tested before HTTP or UI.
4. **Effect at the service boundary.** Use Effect for typed errors, dependency injection, and transactional services. Do not turn the whole codebase into an Effect exercise.
5. **The database is the ledger.** Balances are derived from double-entry rows. No shortcut updates.
6. **SSR first.** Pages work without JavaScript. JavaScript enhances; it does not gate core flows.
7. **Security is a gate, not a phase.** Authz, CSRF, validation, and upload checks are part of each task.
8. **No guessing.** Ambiguity goes back to the user through the manager.
9. **No taste-skill.** The design system in §11 is the visual guardrail. Do not run the design-taste-frontend skill or its gate scripts; they were a time sink in the previous attempt.

### 7.3 Project structure

```
souk/
  .opencode/
    agent/
      manager.md
      backend.md
      frontend.md
      deploy.md
      tester.md
  docs/
    API.md
    TESTING.md
    DEPLOYMENT.md
    DEMO.md
  public/
    css/
      tokens.css
      base.css
      components.css
      pages.css
    js/
      app.js
    img/
      products/
      brand/
    favicon.svg
  src/
    app.ts
    index.ts
    config.ts
    domain/
      money.ts
      fees.ts
      ledger.ts
      listing.ts
      offer.ts
      order.ts
      dispute.ts
      kyc.ts
      state-machines.ts
      errors.ts
    services/
      auth.service.ts
      kyc.service.ts
      wallet.service.ts
      listing.service.ts
      offer.service.ts
      order.service.ts
      dispute.service.ts
      review.service.ts
      notification.service.ts
      admin.service.ts
      demo.service.ts
      sweep.service.ts
    db/
      schema.ts
      client.ts
      migrate.ts
      seed.ts
      reset.ts
      repositories/
        users.repo.ts
        sessions.repo.ts
        kyc.repo.ts
        listings.repo.ts
        offers.repo.ts
        orders.repo.ts
        disputes.repo.ts
        reviews.repo.ts
        notifications.repo.ts
        ledger.repo.ts
        audit.repo.ts
        idempotency.repo.ts
        settings.repo.ts
    lib/
      clock.ts
      crypto.ts
      email.ts
      files.ts
      ids.ts
      logger.ts
      rate-limit.ts
      request-id.ts
    http/
      middleware/
        session.ts
        csrf.ts
        authz.ts
        rate-limit.ts
        security-headers.ts
        idempotency.ts
        error-handler.ts
      api/
        auth.routes.ts
        kyc.routes.ts
        wallet.routes.ts
        categories.routes.ts
        listings.routes.ts
        offers.routes.ts
        orders.routes.ts
        disputes.routes.ts
        notifications.routes.ts
        admin.routes.ts
        demo.routes.ts
      pages/
        auth.pages.tsx
        home.pages.tsx
        browse.pages.tsx
        listing.pages.tsx
        wallet.pages.tsx
        offers.pages.tsx
        orders.pages.tsx
        seller.pages.tsx
        admin.pages.tsx
        demo.pages.tsx
        legal.pages.tsx
      validators.ts
      flash.ts
    views/
      layout.tsx
      components/
        header.tsx
        footer.tsx
        demo-banner.tsx
        listing-card.tsx
        money.tsx
        badge.tsx
        button.tsx
        field.tsx
        table.tsx
        tabs.tsx
        modal.tsx
        toast.tsx
        empty-state.tsx
        pagination.tsx
        timeline.tsx
  drizzle/
    0000_init.sql
    meta/
  tests/
    unit/
    integration/
    security/
    e2e/
    fixtures/
    helpers/
  data/
  .env.example
  .gitignore
  .containerignore
  .editorconfig
  biome.json
  tsconfig.json
  vitest.config.ts
  playwright.config.ts
  drizzle.config.ts
  package.json
  package-lock.json
  Containerfile
  Makefile
  README.md
  PLAN.md
  TASKS.md
  AGENTS.md
  CREDITS.md
```

The structure is intentionally finite. There is one backend application, one SSR view layer, one database layer, one test tree, and one asset tree. There is no second app, no second server, and no generated component library.

### 7.4 Effect usage

- Domain functions are pure TypeScript and Effect Schema. They do not import Hono, Drizzle, or the database.
- Services are Effect services built with `Context.Service` and `Layer` (Effect 4 API; do not copy Effect 3 examples blindly).
- Typed errors use `Data.TaggedError` and carry a stable error code.
- Repositories expose Effect-returning methods and wrap Drizzle's synchronous calls with `Effect.try`.
- Money movements run inside one synchronous SQLite transaction. The transaction helper is a service.
- HTTP handlers run services with `Effect.runPromise` and map tagged errors to HTTP responses.
- Views receive plain data. They never run Effects.
- Tests provide test layers for clock, email, files, and database. Integration tests use a real temporary SQLite file, not a fake repository.
- Effect Schema validates all external input and all JSON columns read from the database.
- The installed Effect version is 4.2.x. The installed package types are the source of truth for `Context.Service`, `Layer`, `Schema`, and error APIs.

### 7.5 Request lifecycle

1. Request ID middleware.
2. Security headers.
3. Logger starts the request timer.
4. Session cookie is loaded and validated.
5. CSRF check for non-GET requests.
6. Rate-limit check.
7. Lazy deadline sweep.
8. Route handler.
9. Service and transaction.
10. Response with request ID.
11. Logger records method, path, status, duration, user ID, and error code.

### 7.6 SSR and progressive enhancement

- Every page is rendered with Hono JSX and returns complete HTML.
- Forms use standard POST, redirect, and GET. They work with JavaScript disabled.
- Client JavaScript enhances file previews, fee calculators, modals, toasts, countdown labels, and confirmation dialogs.
- No inline scripts or styles, so the Content Security Policy stays strict.
- The API and the pages share the same services. The API exists for client enhancements, tests, and future integrations.
- Static assets are served from `/assets` with long-lived caching. Listing images are served from `/media/listings/:file`.

### 7.7 Module boundaries

- `domain/` may import only `domain/`, Effect, and Effect Schema.
- `services/` may import `domain/`, repository interfaces, and `lib/`.
- `db/` implements repositories and may import `domain/` and `lib/`.
- `http/` may import `services/`, `domain/` types, and `views/`.
- `views/` may import types and formatting helpers only.
- `lib/` may not import `services/` or `http/`.
- No circular imports. The manager rejects a task that violates these boundaries.

---

## 8. Data model

### 8.1 Tables

All timestamps are integer epoch milliseconds in UTC. Display converts to Africa/Casablanca. All money columns are integer minor units.

| Table | Purpose | Key columns |
|---|---|---|
| `users` | Accounts | `id`, `email` unique, `password_hash`, `name`, `role`, `status`, `email_verified_at`, `kyc_status`, `default_address_json`, `welcome_bonus_granted_at`, timestamps |
| `sessions` | Opaque sessions | `id`, `user_id`, `token_hash` unique, `csrf_token`, `expires_at`, `ip`, `user_agent` |
| `email_tokens` | Verification and reset | `id`, `user_id`, `type`, `token_hash`, `expires_at`, `used_at` |
| `kyc_submissions` | KYC history | `id`, `user_id`, `full_name`, `id_type`, `id_number`, `document_path`, `document_mime`, `status`, `rejection_reason`, `reviewed_by`, `reviewed_at` |
| `categories` | Listing categories | `id`, `slug` unique, `name_fr`, `sort_order` |
| `listings` | Items | `id`, `seller_id`, `category_id`, `title`, `description`, `condition`, `city`, `ask_am`, `min_offer_am`, `shipping_am`, `initial_ask_am`, `offer_count`, `price_drop_enabled`, `status`, `expires_at`, `sold_at`, `removed_at`, `removal_reason`, timestamps |
| `listing_images` | Listing media | `id`, `listing_id`, `path`, `mime`, `size_bytes`, `sort_order` |
| `offers` | Offers and counters | `id`, `listing_id`, `buyer_id`, `seller_id`, `amount_am`, `shipping_am`, `fee_am`, `kind`, `parent_offer_id`, `status`, `expires_at`, `responded_at`, `listing_snapshot_json`, timestamps |
| `orders` | Funded contracts | `id`, `listing_id`, `offer_id`, `buyer_id`, `seller_id`, `item_price_am`, `shipping_am`, `total_am`, `fee_am`, `status`, `carrier`, `tracking_number`, `ship_by_at`, `shipped_at`, `delivered_at`, `auto_confirm_at`, `dispute_window_ends_at`, `completed_at`, `cancelled_at`, `cancel_reason`, timestamps |
| `disputes` | Order disputes | `id`, `order_id` unique, `opened_by`, `reason`, `description`, `status`, `resolution`, `resolution_note`, `resolved_by`, `resolved_at` |
| `reviews` | Buyer-to-seller reviews | `id`, `order_id` unique, `buyer_id`, `seller_id`, `rating`, `comment` |
| `notifications` | In-app notifications | `id`, `user_id`, `type`, `title`, `body`, `link`, `read_at` |
| `email_outbox` | Simulated emails | `id`, `to_email`, `subject`, `body`, `token_link`, `read_at` |
| `ledger_accounts` | Chart of accounts | `id`, `owner_type`, `owner_id`, `kind`, `currency` |
| `ledger_transactions` | Journal headers | `id`, `type`, `reference_type`, `reference_id`, `description`, `created_by` |
| `ledger_entries` | Double-entry lines | `id`, `transaction_id`, `account_id`, `amount` signed |
| `audit_log` | Audit trail | `id`, `actor_id`, `action`, `entity_type`, `entity_id`, `metadata_json`, `ip` |
| `idempotency_keys` | Duplicate protection | `id`, `user_id`, `key`, `endpoint`, `request_hash`, `status_code`, `response_json`, `expires_at` |
| `app_settings` | Demo controls | `key` primary key, `value_json`, `updated_at` |

Constraints:

- Unique user email, unique category slug, unique session token hash, unique email token hash, unique review per order, unique dispute per order.
- Unique ledger account per owner, kind, and currency.
- Unique idempotency key per user and endpoint.
- Check positive amounts where required.
- Check rating between 1 and 5.
- Check allowed status strings.
- Foreign keys enabled.
- WAL mode, foreign keys on, busy timeout set.

### 8.2 Ledger design

Accounts:

- `USER_MAD` — fake MAD available per user.
- `USER_AM_AVAILABLE` — AM available per user.
- `USER_AM_HELD` — AM held for that user's offers.
- `PLATFORM_AM_ESCROW` — AM escrow for funded orders.
- `PLATFORM_AM_REVENUE` — fees and fee credits.
- `SYSTEM_MAD` — fake MAD issuance; may go negative.
- `SYSTEM_AM` — AM issuance and burn; may go negative.

Every money action creates one `ledger_transactions` row and two or more `ledger_entries` rows whose signed amounts sum to zero. User `MAD`, `AM_AVAILABLE`, and `AM_HELD` balances must never be negative. System and platform accounts may be negative.

Transaction types:

- `WELCOME_BONUS_MAD`
- `DEMO_TOPUP_MAD`
- `BUY_AM`
- `SELL_AM`
- `LISTING_FEE`
- `EDIT_FEE`
- `REMOVAL_FEE`
- `OFFER_FEE`
- `OFFER_HOLD`
- `OFFER_HOLD_RELEASE`
- `OFFER_HOLD_DIFFERENCE`
- `OFFER_HOLD_TO_ESCROW`
- `BUY_NOW_ESCROW`
- `ESCROW_RELEASE`
- `ESCROW_REFUND`
- `ESCROW_SPLIT`
- `FEE_CREDIT`
- `ADMIN_ADJUSTMENT` only if a future migration requires it; not used in the demo.

### 8.3 Invariants

The tester must prove all of these:

1. Every ledger transaction sums to zero.
2. No user's MAD, AM available, or AM held balance is negative.
3. Every hold is backed by a matching reduction of AM available.
4. Every escrow balance is matched by a `FUNDED`, `SHIPPED`, `DELIVERED`, or `DISPUTED` order.
5. Every terminal order has zero escrow.
6. Every rejected, withdrawn, or expired offer has zero hold.
7. Every fee credit comes from platform revenue.
8. Every order's `total_am = item_price_am + shipping_am`.
9. Every offer's fee is exactly 2 AM.
10. Every Buy Now fee is exactly 1 AM.
11. Every listing fee, edit fee, and removal fee matches the flat table.
12. A listing's current ask is never below its minimum offer or below 50% of its initial ask.

### 8.4 Indexes

At minimum: users(email), sessions(token_hash), sessions(user_id), email_tokens(token_hash), listings(status, expires_at), listings(category_id, status), listings(seller_id), offers(listing_id, status), offers(buyer_id, status), offers(seller_id, status), offers(expires_at), orders(buyer_id, status), orders(seller_id, status), orders(ship_by_at), orders(dispute_window_ends_at), disputes(order_id), reviews(order_id), notifications(user_id, read_at), ledger_entries(account_id), ledger_entries(transaction_id), audit_log(entity_type, entity_id), idempotency_keys(user_id, key, endpoint).

---

## 9. API contract

The full contract is in `docs/API.md`. This section is the summary.

### 9.1 Conventions

- Base path: `/api/v1`.
- JSON request and response bodies except multipart uploads.
- Cookie session authentication.
- CSRF token required for every non-GET request. Browser forms send `csrf_token`; API clients send `X-CSRF-Token`.
- Idempotency key required for every money-moving or state-changing POST. Browser forms send `idempotency_key`; API clients send `Idempotency-Key`.
- Request ID returned in `X-Request-ID` and in error bodies.
- Pagination: `page` and `limit`, default 1 and 20, maximum 50.
- Error format:

```json
{
  "error": {
    "code": "INSUFFICIENT_FUNDS",
    "message": "Solde insuffisant.",
    "details": {},
    "request_id": "..."
  }
}
```

### 9.2 Endpoint groups

- Auth: register, login, logout, me, update me, change password, verify email, resend verification, forgot password, reset password, get CSRF token.
- KYC: submit, status; admin list, detail, approve, reject.
- Wallet: balances, top-up, buy AM, sell AM, transactions; admin ledger accounts, transactions, transaction detail.
- Categories: public list; admin create, update, delete.
- Listings: public list and detail; seller create, update, pause, resume, remove, images; admin list and remove.
- Offers: create, list, detail, withdraw, accept, reject, counter, counter accept, counter reject.
- Buy Now: create order from a listing.
- Orders: list, detail, ship, confirm delivery, cancel, dispute, review; admin list and cancel.
- Disputes: list, detail; admin resolve.
- Notifications: list, mark read, mark all read.
- Admin: dashboard, users, suspend, unsuspend, audit log, outbox, demo reset, demo time.
- Demo: one-click login, reset, time travel. Disabled when `DEMO_MODE=false`.
- Health: `/healthz`, `/readyz`.

### 9.3 Status codes

- `200` success.
- `201` created.
- `204` no content.
- `400` malformed request.
- `401` not authenticated.
- `403` forbidden, CSRF failure, KYC required, email not verified, suspended.
- `404` not found.
- `409` state conflict, insufficient funds, idempotency conflict, expired offer.
- `422` validation error.
- `429` rate limited.
- `500` internal error.

### 9.4 Idempotency

- The client sends a UUID `Idempotency-Key` header.
- The server stores the key, endpoint, request hash, status, and response for 24 hours.
- Replaying the same key with the same payload returns the stored response.
- Replaying the same key with a different payload returns `409 IDEMPOTENCY_CONFLICT`.
- Browser forms include a hidden UUID generated at render time.

---

## 10. Security model

### 10.1 Threat model

The demo handles fake money and fake identity documents, but it must still behave like a secure application. The important threats are:

- Account takeover through weak auth, session theft, or CSRF.
- Unauthorized access to another user's offers, orders, KYC documents, notifications, or wallet.
- Balance manipulation through race conditions, negative amounts, or replay.
- XSS through listing text, reviews, names, or descriptions.
- SQL injection through search and filters.
- Malicious uploads, fake MIME types, oversized files, and path traversal.
- Email enumeration and open redirects.
- Demo-only endpoints leaking into production.
- Admin compromise through seeded credentials or missing authorization.
- Dependency and supply-chain risk.

### 10.2 Passwords and sessions

- Passwords are hashed with Node's built-in scrypt: N=2^15, r=8, p=1, 64-byte key, 16-byte salt, stored as `scrypt$N$r$p$salt$hash`.
- Comparison is timing-safe.
- Session tokens are 32 random bytes. Only the SHA-256 hash is stored.
- The session cookie is `souk_session`, HttpOnly, SameSite=Lax, Path=/, Secure in production, seven-day expiry.
- A successful login rotates the session.
- Logout deletes the session. Suspension deletes all of the user's sessions.
- The CSRF token is random per session and is also available to pages through a meta tag. The cookie is HttpOnly; the token is not a secret from the same origin.

### 10.3 Authorization

- `requireAuth`, `requireVerifiedEmail`, `requireKyc`, and `requireAdmin` middleware.
- Every service method also checks ownership. Middleware alone is never sufficient.
- Buyers can access only their offers and orders.
- Sellers can access only offers, orders, and listings they own.
- Admins can access everything except raw passwords and session tokens.
- KYC documents are downloadable by admins only. Owners see status and rejection reason.
- The outbox is admin-only.
- The ledger is admin-only; users see their own wallet transactions.
- The test suite includes an authz matrix for every endpoint.

### 10.4 CSRF

- A random `csrf` cookie is set on GET requests.
- Every form includes the token in a hidden field.
- Every fetch includes it in the `X-CSRF-Token` header.
- The server compares the submitted token with the cookie and, when a session exists, with the session token.
- The `Origin` header is checked against the configured base URL when present.
- Login, registration, password reset, and demo login also require CSRF.

### 10.5 Validation

- Effect Schema validates every request body, query string, and JSON column.
- Amounts must be integers within bounds.
- Status and enum values are allow-listed.
- Strings have length limits and are trimmed.
- Hono JSX escapes output. No `dangerouslySetInnerHTML`.
- SQL uses Drizzle parameters. No string interpolation.

### 10.6 Uploads

- Listing images: JPEG, PNG, or WebP, maximum 5 MB, 1–3 per listing. SVG is rejected.
- KYC documents: JPEG, PNG, or PDF, maximum 10 MB.
- MIME type is detected from magic bytes, not the filename or client header.
- Stored filenames are random UUIDs plus the detected extension.
- Listing images are public under `/media/listings/`.
- KYC documents are stored outside the public directory and served only by an admin-authorized route with `Content-Disposition: attachment`.
- Path traversal is impossible because filenames are generated.
- The upload directory is not served statically.

### 10.7 Rate limits

In-memory sliding windows, reset in tests:

| Action | Limit |
|---|---|
| Login | 5 per minute per IP and 10 per minute per email |
| Register | 3 per hour per IP |
| Forgot password | 3 per hour per email and 10 per hour per IP |
| Verify or reset token | 10 per minute per IP |
| Offer creation | 10 per minute per user |
| Buy Now | 5 per minute per user |
| Top-up or conversion | 10 per minute per user |
| Upload | 20 per hour per user |
| Demo reset or time travel | 5 per hour per admin |

### 10.8 Headers

- Strict CSP with no inline scripts or styles.
- `X-Content-Type-Options: nosniff`.
- `Referrer-Policy: strict-origin-when-cross-origin`.
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
- `Cross-Origin-Opener-Policy: same-origin`.
- `Cross-Origin-Resource-Policy: same-origin`.
- `X-Frame-Options: DENY`.
- HSTS only in production.
- No `X-Powered-By`.

### 10.9 Logging and secrets

- Logs are structured JSON in production and readable in development.
- Logged fields: timestamp, level, request ID, method, path, status, duration, user ID, error code.
- Never log passwords, tokens, document contents, or full email bodies.
- No application secret is required for opaque sessions.
- `.env` is gitignored. `.env.example` contains placeholders only.
- Demo credentials are seeded only when `DEMO_MODE=true`.

### 10.10 Demo mode

- `DEMO_MODE=true` enables one-click login, reset, and time travel.
- `DEMO_MODE=false` disables those routes with `404 DEMO_DISABLED`, hides the demo banner, and never seeds demo accounts.
- The container used for the local demo sets `DEMO_MODE=true`.
- Production notes in `docs/DEPLOYMENT.md` require `DEMO_MODE=false`.
- In demo mode, the registration success page may show the just-registered user's verification link. Password reset links are never shown to unauthenticated visitors; they are only in the admin outbox.

---

## 11. UI and UX

### 11.1 Visual direction

Clean Moroccan marketplace:

- Warm sand background, ink text, terracotta primary accent, olive secondary, muted gold highlights.
- White cards, thin warm borders, soft shadows, 10–16 px radii.
- Strong product photography.
- Modern sans-serif system font stack; no external font request.
- French copy. Calm, direct, no hype.
- The interface should feel like a trustworthy local marketplace, not a casino or a crypto product.

The design-taste-frontend skill is not used in this build. The tokens, components, and page map below are the visual guardrail. UI time goes to completeness, responsiveness, and accessibility, not to pixel-perfect exploration.

### 11.2 Design tokens

- Background: `#EFE7DA` (sandstone).
- Surface: `#FFFDF8` (warm white).
- Ink: `#221D18`.
- Muted ink: `#6B6259`.
- Border: `#E6DDD2`.
- Primary: `#9C3B22` (burnt clay — actions, links, focus ring).
- Primary dark: `#7E2D18`.
- Secondary: `#55663C` (olive).
- Accent: `#C99A3C` (brass — sparingly: escrow-held amounts, badges).
- Danger: `#B3372E`.
- Success: `#3E7A52`.
- Night (hero, vault simulator, footer only): `#1C1A17`, night ink `#F5EDDE`.
- Spacing scale: 4, 8, 12, 16, 24, 32, 48, 64.
- Radius: 8, 12, 16, 999.
- Body: 16 px / 1.6. Small: 14 px. Heading scale: 20, 24, 32, 40, 56.
- Focus ring: 2 px primary outline with 2 px offset.
- Motion: 150–200 ms ease; respect `prefers-reduced-motion`.
- Palette rebuild (user-approved, 2026-12-15, UX-01) supersedes the original token values above and the M8 cobalt/turquoise/emerald extensions: cobalt and turquoise are removed from tokens and UI entirely (no blue accents, glows, or focus colours). Self-hosted Cinzel + Cormorant Garamond + Inter (OFL, `public/fonts/`) retained — still **no external font requests**; richer motion (hero entrance, frieze drift, hover lifts) strictly disabled under `prefers-reduced-motion`. Tokens live in `public/css/tokens.css`, imported by `base.css`.

### 11.3 Page map

Public:

- `/` home.
- `/annonces` browse and search.
- `/annonces/:id` listing detail.
- `/vendeurs/:id` public seller profile.
- `/connexion`, `/inscription`, `/verifier`, `/mot-de-passe-oublie`, `/reinitialiser`.
- `/legal/conditions`, `/legal/confidentialite`, `/legal/cookies`, `/legal/retours`, `/legal/vendeur`, `/legal/livraison`.

Authenticated:

- `/compte` (own account: profile, security, identity status).
- `/kyc`.
- `/portefeuille`.
- `/offres`.
- `/commandes`, `/commandes/:id`.
- `/litiges/:id`.
- `/notifications`.
- `/vendre` seller dashboard.
- `/vendre/annonces`, `/vendre/annonces/nouvelle`, `/vendre/annonces/:id/modifier`.
- `/vendre/offres`, `/vendre/commandes`.

Admin:

- `/admin`.
- `/admin/kyc`.
- `/admin/utilisateurs`.
- `/admin/annonces`.
- `/admin/categories`.
- `/admin/commandes`.
- `/admin/litiges`.
- `/admin/registre`.
- `/admin/emails`.
- `/admin/audit`.
- `/admin/demo`.

Error pages: 403, 404, 500.

### 11.4 Components

Buttons, fields, selects, text areas, file inputs with preview, cards, listing cards, price blocks, badges, avatars, tabs, tables, pagination, modals, toasts, alerts, empty states, stat cards, order timelines, KYC status panels, and a demo clock banner.

Every component has one implementation and one style. No page-specific duplicate buttons.

### 11.5 French copy

Key labels:

- Explorer, Vendre, Portefeuille, Offres, Commandes, Notifications, Administration.
- Prix demandé, Offre minimum, Frais de service, Frais de livraison, Total si acceptée.
- Faire une offre, Acheter maintenant, Accepter, Refuser, Contre-offre, Retirer l'offre.
- Séquestre, En attente, Expédiée, Livrée, Terminée, Annulée, Litige.
- Confirmer la réception, Ouvrir un litige, Laisser un avis.
- Ajouter des MAD de démo, Acheter des AM, Vendre des AM.

Numbers use `Intl.NumberFormat('fr-MA')`. Dates use `Intl.DateTimeFormat('fr-MA')`. The demo banner always states that the money is fictional.

### 11.6 Accessibility and responsive behavior

- WCAG AA contrast.
- Semantic landmarks, one H1 per page, labels for every field, error messages linked with `aria-describedby`.
- Keyboard navigation for modals, tabs, and menus.
- Visible focus states.
- Skip link.
- Images have alt text.
- Mobile-first at 390 px, tablet at 768 px, desktop at 1200 px.
- No horizontal scrolling at 390 px.
- Playwright runs axe checks on home, browse, listing, wallet, offers, orders, and admin pages.

### 11.7 Client JavaScript

- One small ES module per concern, imported by `app.js`.
- Enhancements only: image preview, fee calculator, counter form toggle, modal focus trap, toast dismissal, countdown labels, confirmation dialogs, demo clock display.
- No client-side routing. No virtual DOM. No state library.
- Forms continue to work if JavaScript fails.

---

## 12. Demo

### 12.1 Demo identity

- The app is always visibly a demo: a persistent banner says the money is fictional.
- Seeded accounts are one-click logins when `DEMO_MODE=true`.
- The outbox is visible to the admin. In demo mode, the registration success page may show the verification link for the just-registered user; password reset links remain admin-only.
- The demo resets to a known state with one admin action.

### 12.2 Seed accounts

| Role | Name | Email | Password | KYC |
|---|---|---|---|---|
| Admin | Admin Souk | `admin@souk.ma` | `Demo1234!` | Approved |
| Seller | Amina El Fassi | `amina@souk.ma` | `Demo1234!` | Approved |
| Seller | Youssef Bennani | `youssef@souk.ma` | `Demo1234!` | Approved |
| Seller | Salma Ait Ali | `salma@souk.ma` | `Demo1234!` | Approved |
| Buyer | Karim Haddad | `karim@souk.ma` | `Demo1234!` | Approved |
| Buyer | Fatima Zahra | `fatima@souk.ma` | `Demo1234!` | Approved |
| Buyer | Mehdi Alaoui | `mehdi@souk.ma` | `Demo1234!` | Approved |
| Buyer | Nadia Berrada | `nadia@souk.ma` | `Demo1234!` | Approved |

All seeded accounts are email-verified. The demo login page lists them. Passwords are documented only because this is a local demo.

### 12.3 Seed data

- 8 categories.
- 20 listings across categories, with real French titles and local free-license photos.
- 3 listings with price-drop enabled.
- 5 pending offers.
- 2 countered offers.
- 3 orders in flight: one funded awaiting shipment, one shipped inside the auto-confirm window, one delivered inside the dispute window.
- 2 completed orders with reviews.
- 1 open dispute on another delivered order.
- 1 buyer-cancelled order.
- 1 no-ship auto-cancelled order.
- 1 pending KYC submission for the admin queue and 1 rejected KYC submission with a reason.
- Wallet balances for every seeded user.
- Notifications and outbox messages.
- Ledger entries for every seeded balance and order.

The seed is deterministic. The reset command deletes the database rows, reruns migrations, and reseeds.

### 12.4 Demo controls

Admin-only, demo-mode-only:

- Reset and reseed.
- Advance time by 1 hour, 1 day, or 7 days.
- Reset the clock offset.
- View the current simulated date.

Public, demo-mode-only:

- One-click login for the fixed seeded accounts.

Every admin control requires CSRF and writes an audit entry. One-click login is rate-limited and audit-logged. When `DEMO_MODE=false`, all demo routes return 404.

### 12.5 Five-minute script

The full script is in `docs/DEMO.md`. The short version:

1. Open the home page and the demo panel.
2. Log in as Karim, the buyer.
3. Show the wallet; add fake MAD; buy AM; show the 1 AM fee.
4. Open a listing; show the ask, minimum, shipping, offer count, and price-drop history.
5. Make an offer; show the hold and the total if accepted.
6. Log in as Amina, the seller; see the offer; send a counter.
7. Log back in as Karim; accept the counter; show the new escrow.
8. Log in as Amina; ship with tracking.
9. Log in as Karim; confirm delivery.
10. Log in as admin; advance time by 7 days; show escrow release and completion.
11. Log in as Karim; leave a review.
12. Open a seeded dispute as admin; resolve it as a split; show the ledger.
13. Reset the demo.

---

## 13. Testing and quality

The full strategy is in `docs/TESTING.md`. The binding gates:

- Unit tests cover money, fees, price drops, business days, ledger invariants, and every state transition.
- Integration tests use a real temporary SQLite database and the real services.
- Security tests cover the authz matrix, IDOR, CSRF, rate limits, uploads, XSS, SQL injection, session handling, demo-mode leakage, and headers.
- E2E tests cover the full loop, counters, Buy Now, cancellation, no-ship, disputes, time travel, reset, mobile layout, and accessibility.
- Coverage thresholds: 95% lines, branches, functions, and statements in `src/domain` and `src/services`; 85% overall; 100% of state transitions and ledger transaction types exercised.
- No skipped tests, no `.only`, no test weakening, no mocking of the domain, services, or database in integration tests.
- `make check` runs format check, lint, typecheck, and the full test suite. It is the merge gate.

The tester is independent. The tester owns `tests/**` and the test configs, and never edits production code. The tester can reject a task.

---

## 14. Delivery plan

### 14.1 Milestones

| Milestone | Outcome |
|---|---|
| **M0** | Plan approved, repo skeleton, docs, tooling, agent configs, first commit. |
| **M1** | Config, database schema and migrations, money, fees, ledger, clock, test harness. |
| **M2** | Auth, sessions, CSRF, rate limits, email verification, password reset, KYC, admin KYC. |
| **M3** | Wallet, fake MAD, buy/sell AM, transaction history, admin ledger, idempotency. |
| **M4** | Categories, listings, images, fees, price drop, search, seller pages, admin removal. |
| **M5** | Offers, holds, withdrawals, rejects, counters, acceptance, price match, Buy Now. |
| **M6** | Orders, shipping, auto-confirm, cancellation, no-ship, disputes, reviews, escrow release. |
| **M7** | Notifications, admin dashboard, users, categories, orders, outbox, audit, demo controls. |
| **M8** | Design system, public pages, auth pages, legal pages, client JS, responsive and a11y checks. |
| **M9** | Buyer and seller application pages, full browser flows. |
| **M10** | Admin pages and admin browser flows. |
| **M11** | Security hardening, full coverage, dependency audit, no-cheating review. |
| **M12** | Podman build, deploy, persistence, backup, restore, final acceptance, `v1.0.0`. |

`TASKS.md` is the detailed backlog for these milestones.

### 14.2 Git workflow

- Fresh repository at `/home/ahmed/Documents/Shop/souk`.
- `main` is the only long-lived branch.
- Conventional commits: `feat:`, `fix:`, `test:`, `docs:`, `chore:`, `refactor:`, `build:`, `security:`.
- One commit per completed task or small task group, only after `make check` passes.
- No secrets, no `node_modules`, no `data/`, no `.env`, no generated screenshots committed.
- Tags: `v0.0.1` after M0, one tag per milestone, `v1.0.0` at acceptance.
- The manager commits. Implementers do not commit.

### 14.3 Agent team

| Agent | Mode | Owns | Does not edit |
|---|---|---|---|
| Manager | primary | `PLAN.md`, `TASKS.md`, `AGENTS.md`, `README.md`, commits, integration | product code by default |
| Backend | subagent | `src/domain`, `src/services`, `src/db`, `src/lib`, `src/http/api`, `src/http/middleware`, `src/app.ts`, `src/index.ts`, `src/config.ts` | `src/views`, `src/http/pages`, `public`, `tests` |
| Frontend | subagent | `src/views`, `src/http/pages`, `public` | `src/domain`, `src/services`, `src/db`, `src/http/api`, `tests` |
| Deploy | subagent | `Containerfile`, `.containerignore`, `scripts`, deploy targets, CI, `docs/DEPLOYMENT.md` | product code |
| Tester | subagent | `tests`, `vitest.config.ts`, `playwright.config.ts`, test helpers | all production code |

The full workflow, including test-first handoff and the definition of done, is in `AGENTS.md`.

### 14.4 Definition of done

A task is done only when:

1. The implementation matches this plan and the task's acceptance criteria.
2. The tester's tests pass, including security and authz checks for that task.
3. Typecheck, lint, format, and the full test suite pass.
4. Coverage gates pass.
5. No TODOs, placeholders, skipped tests, or hidden dead code remain.
6. The UI is responsive at 390, 768, and 1440 px and has no console errors.
7. French copy is used in the UI.
8. Documentation and the task board are updated.
9. The manager reviewed the diff and the tester did not weaken a test.
10. The commit is created.

### 14.5 First commit

The first commit is documentation and repository scaffolding only:

- `PLAN.md`
- `TASKS.md`
- `AGENTS.md`
- `docs/API.md`
- `docs/TESTING.md`
- `docs/DEPLOYMENT.md`
- `docs/DEMO.md`
- `README.md`
- `CREDITS.md`
- `.gitignore`
- `.env.example`
- `package.json` and `package-lock.json`
- `tsconfig.json`
- `biome.json`
- `drizzle.config.ts`
- `Makefile` skeleton
- Empty `src/`, `tests/`, `public/`, `data/` directories with `.gitkeep` where needed

Commit message: `chore: initialize Souk plan and repository`.

No product behavior is implemented in the first commit.

---

## 15. Deployment

The deployment plan is in `docs/DEPLOYMENT.md`.

Summary:

- Multi-stage `Containerfile`.
- Node 22 bookworm slim runtime.
- Non-root user `souk`.
- Production dependencies only.
- `DEMO_MODE=true` for the local demo container.
- Named Podman volume `souk-data` mounted at `/app/data`.
- Read-only root filesystem and `/tmp` tmpfs.
- Port 3000.
- Health check on `/healthz`.
- `make deploy` uses plain `podman build` and `podman run`.
- `make deploy-down`, `make deploy-logs`, `make deploy-reset`.
- Backup and restore commands based on SQLite `.backup`.
- SELinux guidance for an optional bind mount with `:Z` and `podman unshare`.

The container is a local demo artifact. It is not a production payment deployment.

---

## 16. Risks and mitigations

| Risk | Impact | Mitigation | Owner |
|---|---|---|---|
| Scope creep | Missed delivery | Binding non-goals, `TASKS.md`, manager approval required | Manager |
| Effect over-engineering | Hard-to-read code | Pragmatic Effect, domain stays pure, no Effect in views | Backend |
| SSR interactivity gaps | Clunky UI | Progressive enhancement, full-page forms, small JS modules | Frontend |
| Ledger bug | Wrong balances | Double-entry, integer money, invariants, property tests | Tester |
| Deadline logic bug | Wrong escrow release | One clock service, one sweep, time-travel tests | Backend and Tester |
| Duplicate submissions | Double charges | Idempotency keys on every money action | Backend |
| Concurrency | Double spend | SQLite transactions, state guards, balance checks | Backend |
| UI drift | Average or inconsistent UI | Design tokens, one component set, screenshot checks | Frontend |
| Image licensing | Legal risk | Unsplash free license, local copies, `CREDITS.md` | Manager |
| Podman rootless/SELinux | Deployment failure | Named volume, documented `:Z` bind-mount alternative | Deploy |
| Test cheating | False confidence | Independent tester, no test edits by implementers, coverage gates | Tester |
| Agent file conflicts | Broken merges | Strict ownership, manager mediation | Manager |
| Demo-mode leakage | Security issue | One env flag, explicit tests, production defaults off | Tester |
| SQLite single instance | Scaling limit | Documented demo constraint; no horizontal scaling claim | Deploy |

---

## 17. Open questions

None. Every product, money, scope, stack, test, and deployment decision needed for this build has been answered.

Assumptions that are now binding:

- French-only UI.
- MAD-only currency.
- One admin role.
- One account can buy and sell.
- One item per listing.
- One dispute per order.
- One review per order.
- One session per login; old sessions may remain until expiry.
- Business days exclude Saturday and Sunday; holidays are ignored.
- Fake identity documents and fake money are acceptable for the demo.
- The demo is local-first and single-instance.

If any assumption is wrong, it must be changed before implementation starts.

---

## 18. Approval

This plan is ready for approval.

When approved:

1. The manager creates the `souk/` repository skeleton and the first commit.
2. The manager creates the five agent configurations and switches the team to the workflow in `AGENTS.md`.
3. The tester writes the first failing tests for M1.
4. The backend implements M1.
5. Work proceeds through `TASKS.md` from M0 to M12.

No code starts before approval.
