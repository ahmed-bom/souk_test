# Souk — API Contract

Base path: `/api/v1`  
Transport: JSON, except multipart uploads  
Auth: opaque session cookie `souk_session`  
CSRF: required on every non-GET request  
Idempotency: required on every money-moving or state-changing POST

This document is binding. The SSR pages use the same services, but the API is the contract that tests and client JavaScript rely on.

---

## 1. Conventions

### 1.1 Request headers

| Header | Required | Purpose |
|---|---|---|
| `Cookie: souk_session=...` | Authenticated endpoints | Session |
| `X-CSRF-Token` | Every POST, PATCH, PUT, DELETE | CSRF token |
| `Idempotency-Key` | Money-moving and state-changing POSTs | Duplicate protection |

Browser forms may send the CSRF token as a form field named `csrf_token` and the idempotency key as `idempotency_key`. API clients use the headers. The server accepts either form.
| `Content-Type: application/json` | JSON requests | Body format |
| `Content-Type: multipart/form-data` | Uploads | Body format |

### 1.2 Success envelopes

Single resource:

```json
{ "data": { "id": "..." } }
```

List:

```json
{
  "data": [ { "id": "..." } ],
  "page": 1,
  "limit": 20,
  "total": 42
}
```

Delete:

```text
204 No Content
```

### 1.3 Error envelope

```json
{
  "error": {
    "code": "INSUFFICIENT_FUNDS",
    "message": "Solde insuffisant.",
    "details": {},
    "request_id": "0f5c..."
  }
}
```

Messages are French for user-facing errors. Codes are stable and English.  
`429` responses include `Retry-After` in seconds.

### 1.4 Error codes

| Code | HTTP | Meaning |
|---|---:|---|
| `VALIDATION_ERROR` | 422 | Invalid input |
| `MALFORMED_REQUEST` | 400 | Unreadable body |
| `UNAUTHENTICATED` | 401 | No valid session |
| `FORBIDDEN` | 403 | Wrong role or ownership |
| `CSRF_INVALID` | 403 | Missing or invalid CSRF token |
| `EMAIL_NOT_VERIFIED` | 403 | Verification required |
| `KYC_REQUIRED` | 403 | KYC approval required |
| `ACCOUNT_SUSPENDED` | 403 | Account suspended |
| `NOT_FOUND` | 404 | Missing or hidden resource |
| `DEMO_DISABLED` | 404 | Demo-only endpoint disabled |
| `CONFLICT` | 409 | Invalid state transition |
| `EMAIL_TAKEN` | 409 | Email already registered |
| `INSUFFICIENT_FUNDS` | 409 | Not enough AM |
| `OFFER_EXPIRED` | 409 | Offer is no longer valid |
| `COUNTER_EXPIRED` | 409 | Counter is no longer valid |
| `DUPLICATE_OFFER` | 409 | Buyer already has a pending offer on this listing |
| `IDEMPOTENCY_CONFLICT` | 409 | Key reused with a different payload |
| `RATE_LIMITED` | 429 | Too many requests |
| `INTERNAL_ERROR` | 500 | Unexpected failure |

### 1.5 Pagination

Query: `page` (default 1), `limit` (default 20, maximum 50).  
Response includes `page`, `limit`, `total`.

### 1.6 Idempotency

Required `Idempotency-Key` on:

- Wallet top-up, buy AM, sell AM.
- Listing create, edit, remove.
- Offer create, withdraw, accept, reject, counter, counter accept, counter reject.
- Buy Now.
- Order ship, confirm, cancel, dispute, review.
- Admin order cancel, admin dispute resolve.
- Admin demo reset and time travel.

Behavior:

- Same key + same request hash: return the stored status and response.
- Same key + different request hash: `409 IDEMPOTENCY_CONFLICT`.
- Keys expire after 24 hours.
- The key must be a UUID.
- A missing or malformed key on an endpoint that requires idempotency returns `422 VALIDATION_ERROR`.
- Keys are scoped per user and per endpoint. A concurrent duplicate with the same key and hash waits for the first request to finish and then returns the stored response.
- The request hash is computed from the canonical JSON body (sorted object keys), or from sorted form text fields plus SHA-256 file digests for multipart and urlencoded requests. Client filenames, MIME types, `csrf_token`, and `idempotency_key` are excluded from the hash.
- Only completed responses are stored. If the first request fails, the key is released so the client may retry.

### 1.7 CSRF

1. `GET /api/v1/csrf` sets a CSRF cookie and returns the token.
2. Send the token in `X-CSRF-Token` on every mutation.
3. Send the cookie with the request.
4. The `Origin` header must match `BASE_URL` when present.

### 1.8 Auth gates

- **Anon:** no session required.
- **Auth:** valid session.
- **Verified:** valid session and verified email.
- **KYC:** valid session, verified email, and approved KYC.
- **Admin:** valid session and admin role.

---

## 2. Auth

### `GET /api/v1/csrf` — Anon

Returns `{ "data": { "csrf_token": "..." } }` and sets the CSRF cookie.

### `POST /api/v1/auth/register` — Anon

Body:

```json
{
  "name": "Karim Haddad",
  "email": "karim@example.com",
  "password": "Secret123"
}
```

Rules: name 2–80 characters; valid email; password at least 8 characters with at least one letter and one digit.  
Creates the user, signs them in, sends a verification email, and returns the user.  
The 1,000 MAD welcome bonus is granted on email verification.  
A duplicate email returns `409 EMAIL_TAKEN`.

Response `201`:

```json
{
  "data": {
    "id": "...",
    "name": "Karim Haddad",
    "email": "karim@example.com",
    "role": "user",
    "email_verified": false,
    "kyc_status": "not_submitted"
  }
}
```

### `POST /api/v1/auth/login` — Anon

Body: `{ "email": "...", "password": "..." }`  
Response `200` with the user. Sets a new session. Generic error on failure.

### `POST /api/v1/auth/logout` — Auth

Response `204`. Deletes the session.

### `GET /api/v1/me` — Auth

Returns the current user, KYC status, email verification, and wallet summary.

### `PATCH /api/v1/me` — Auth

Body: `{ "name": "...", "default_address": { ... } | null }`  
Response `200` with the updated user.

Address object:

```json
{
  "full_name": "Karim Haddad",
  "phone": "+212600000000",
  "line1": "12 Rue ...",
  "line2": "",
  "city": "Casablanca",
  "postal_code": "20000",
  "country": "MA"
}
```

### `POST /api/v1/me/password` — Auth

Body: `{ "current_password": "...", "new_password": "..." }`  
Response `200`. Revokes all other sessions.

### `POST /api/v1/auth/verify-email` — Anon

Body: `{ "token": "..." }`  
Response `200`. Grants the welcome bonus once. Single use.

### `POST /api/v1/auth/resend-verification` — Auth

Response `202` with a generic message.

### `POST /api/v1/auth/forgot-password` — Anon

Body: `{ "email": "..." }`  
Response `202` with a generic message whether or not the account exists.

### `POST /api/v1/auth/reset-password` — Anon

Body: `{ "token": "...", "password": "..." }`  
Response `200`. Revokes all sessions.

---

## 3. KYC

### `POST /api/v1/kyc` — Verified, multipart

Fields:

- `full_name` string
- `id_type` — `CIN` or `PASSPORT`
- `id_number` string
- `document` — JPEG, PNG, or PDF, maximum 10 MB

Response `201`:

```json
{
  "data": {
    "id": "...",
    "status": "pending",
    "submitted_at": 1760000000000
  }
}
```

Rules: one pending submission at a time; rejected users may resubmit; approved users cannot resubmit.

### `GET /api/v1/kyc` — Auth

Returns the current status, the latest submission summary, and the rejection reason if any. Owners cannot download the document.

---

## 4. Wallet

### `GET /api/v1/wallet` — KYC

```json
{
  "data": {
    "mad_available": 100000,
    "am_available": 49900,
    "am_held": 0,
    "am_escrow": 0,
    "currency": "MAD",
    "am_rate": "1 AM = 1 MAD"
  }
}
```

All amounts are integer minor units. `100000` means 1,000.00 MAD. `am_escrow` is the buyer-side escrow of the user's active orders (`FUNDED`, `SHIPPED`, `DELIVERED`, `DISPUTED`); it is zero until the orders milestone.

### `POST /api/v1/wallet/topup` — KYC

Body: `{ "amount_mad": 100000 }`

Credits fake MAD. No fee. `amount_mad` is an integer number of minor units between `100` and `1000000` (1.00 to 10,000.00 MAD). The UI presets are 100, 500, and 1,000 MAD. Response `201` with the new balance and the ledger transaction ID.

```json
{
  "data": {
    "mad_available": 200000,
    "transaction_id": "..."
  }
}
```

### `POST /api/v1/wallet/buy-am` — KYC

Body: `{ "amount_mad": 50000 }`  
1:1 conversion, flat 1 AM fee. Minimum 2 MAD. `amount_mad` must be at least 2.00 MAD.  
Response `201` with `am_credited`, `fee_am`, the new balances, and the ledger transaction ID.

```json
{
  "data": {
    "am_credited": 49900,
    "fee_am": 100,
    "am_available": 49900,
    "mad_available": 50000,
    "transaction_id": "..."
  }
}
```

### `POST /api/v1/wallet/sell-am` — KYC

Body: `{ "amount_am": 10000 }`  
1:1 conversion, flat 1 AM fee. Minimum 2 AM.  
Response `201` with `mad_credited`, `fee_am`, the new balances, and the ledger transaction ID.

```json
{
  "data": {
    "mad_credited": 9900,
    "fee_am": 100,
    "am_available": 39900,
    "mad_available": 59900,
    "transaction_id": "..."
  }
}
```

### `GET /api/v1/wallet/transactions` — Auth

Query: `page`, `limit`, `type`.  
Returns the current user's ledger entries, newest first, one row per entry that touches a user MAD, AM available, or AM held account. Platform and system entries are never returned. `type` filters by transaction type and is validated against the ledger type list.

```json
{
  "data": [
    {
      "id": "...",
      "transaction_id": "...",
      "type": "WELCOME_BONUS_MAD",
      "description": "Bonus de bienvenue",
      "amount": 100000,
      "currency": "MAD",
      "created_at": 1760000000000
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1
}
```

---

## 5. Categories

### `GET /api/v1/categories` — Anon

Returns the public category list ordered by `sort_order`.

### `POST /api/v1/admin/categories` — Admin

Body: `{ "name_fr": "Électronique", "slug": "electronique", "sort_order": 10 }`  
Response `201`.

### `PATCH /api/v1/admin/categories/:id` — Admin

Body: any of `name_fr`, `slug`, `sort_order`.  
Response `200`.

### `DELETE /api/v1/admin/categories/:id` — Admin

Response `204`. Rejected with `CONFLICT` if the category has listings.

---

## 6. Listings

### `GET /api/v1/listings` — Anon

Query:

- `q` — text search in title and description
- `category` — category slug
- `condition` — `NEUF`, `COMME_NEUF`, `BON_ETAT`, `USAGE`
- `city` — city name
- `min` — minimum current ask in minor units
- `max` — maximum current ask in minor units
- `sort` — `newest`, `price_asc`, `price_desc`
- `page`, `limit`

Only `ACTIVE` listings are public. Response includes current ask, minimum offer, shipping, offer count, image, category, city, seller summary, and price-drop state.

### `GET /api/v1/listings/:id` — Anon

Returns the public listing detail. Private offer amounts are never included. Includes seller public profile, rating, images, and price-drop history.

### `GET /api/v1/sellers/:id` — Anon

Returns the public seller profile: name, member since, rating, review count, active listing count, sold count, and a paginated list of active listings. No private data.

### `POST /api/v1/listings` — KYC, multipart

Fields:

- `title` — 5–120 characters
- `description` — 20–5,000 characters
- `category_id`
- `condition` — `NEUF`, `COMME_NEUF`, `BON_ETAT`, `USAGE`
- `city`
- `ask_am` — integer, 10–500,000 AM
- `min_offer_am` — integer, `ceil(ask / 2)`–ask
- `shipping_am` — integer, 0–500 AM
- `price_drop_enabled` — boolean
- `duration_days` — 7, 14, or 30
- `images` — 1–3 files, JPEG/PNG/WebP, 5 MB each

Charges 2 AM. Publishes immediately. Response `201` with the listing.

### `PATCH /api/v1/listings/:id` — KYC owner

JSON body for fields. Material changes (ask, minimum, shipping, category, condition, price-drop toggle) cost 2 AM. Free changes: title, description, city. Image changes use the image endpoints.

Response `200` with the updated listing and the fee charged.

### `POST /api/v1/listings/:id/pause` — KYC owner

Response `200`. No new offers. Pending offers remain.

### `POST /api/v1/listings/:id/resume` — KYC owner

Response `200`. Only from `PAUSED` and not expired.

### `DELETE /api/v1/listings/:id` — KYC owner

Response `200` with the removal fee and cancelled offer count. Fee 2 AM with no pending offers, 10 AM with pending offers. Rejected with `CONFLICT` if a funded order exists.

### `POST /api/v1/listings/:id/images` — KYC owner, multipart

Field `image`. Maximum three images total. Response `201` with the image.

### `DELETE /api/v1/listings/:id/images/:imageId` — KYC owner

Response `204`. Cannot remove the last image.

### `GET /api/v1/admin/listings` — Admin

Query: `q`, `status`, `page`, `limit`.

### `POST /api/v1/admin/listings/:id/remove` — Admin

Body: `{ "reason": "..." }`  
Cancels pending buyer offers and pending seller counters with 50% credits, releases holds, and removes the listing. No seller removal fee is charged. Rejected if a funded order exists.

---

## 7. Offers

### `POST /api/v1/listings/:id/offers` — KYC

Body:

```json
{
  "amount_am": 40000
}
```

Rules:

- Buyer is verified, KYC-approved, and not the seller.
- Buyer has no other pending offer on this listing.
- `amount_am` is at least the minimum and strictly below the current ask.
- Buyer's AM available covers `amount + shipping + 2 AM`.
- The fee is charged and the hold is created in one transaction.
- No shipping address is collected. Buyer and seller arrange shipping directly using the contact e-mail shown on the order.

Response `201`:

```json
{
  "data": {
    "offer": {
      "id": "...",
      "amount_am": 40000,
      "shipping_am": 3000,
      "fee_am": 2000,
      "status": "pending",
      "expires_at": 1760172800000
    },
    "hold_am": 43000,
    "total_if_accepted_am": 45000,
    "savings_vs_ask_am": 8000
  }
}
```

`hold_am = amount_am + shipping_am`. `total_if_accepted_am = amount_am + shipping_am + fee_am`.  
`savings_vs_ask_am = (current_ask_am + shipping_am + buy_now_fee_am) - total_if_accepted_am`, using the ask at submission time (before any price drop caused by this offer).

Each offer stores an immutable listing snapshot taken at submission: `listing_id`, `seller_id`, `category_id`, `title`, `description`, `condition`, `city`, `ask_am` (before the price drop), `min_offer_am`, `shipping_am`, `initial_ask_am`, `status`, and `expires_at`.

### `GET /api/v1/offers` — Auth

Query: `role` (`buyer`, `seller`, or `admin`), `status` (lowercase offer status), `page`, `limit`.  
Buyers see their offers; sellers see offers on their listings. Admins may pass `role=admin` or omit `role` to see all. When `role` is omitted, a non-admin sees every row where they are the buyer or the seller. A non-admin passing `role=admin` is rejected with `FORBIDDEN`.

Response `200`:

```json
{
  "data": [
    {
      "id": "...",
      "listing_id": "...",
      "listing_title": "...",
      "kind": "buyer_offer",
      "amount_am": 40000,
      "shipping_am": 3000,
      "fee_am": 2000,
      "hold_am": 43000,
      "status": "pending",
      "expires_at": 1760172800000,
      "created_at": 1760000000000,
      "counter_offer_id": null
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1
}
```

Rows are newest first. `hold_am = amount_am + shipping_am`. `counter_offer_id` is the child seller-counter id for a countered buyer offer, otherwise `null`.

### `GET /api/v1/offers/:id` — Auth

Buyer, seller, or admin only. Response `200` with `{ "data": { "offer": { ... } } }` containing the list fields plus `buyer_id`, `seller_id`, `parent_offer_id`, `responded_at`, and `listing` (the immutable listing snapshot). Unknown id -> `NOT_FOUND`; a non-party -> `FORBIDDEN`.

### `POST /api/v1/offers/:id/withdraw` — Buyer

Only the buyer's original buyer offer in `PENDING`. Releases the full hold and credits 1 AM from platform revenue. No rate limit; `Idempotency-Key` required. Unknown id -> `NOT_FOUND`; wrong actor -> `FORBIDDEN`; a seller counter or a non-pending offer -> `CONFLICT`.

Response `200`: `{ "data": { "offer": { ...offer detail... }, "hold_released_am": <amount + shipping>, "credited_am": 100 } }`.

### `POST /api/v1/offers/:id/reject` — Seller

Only the seller's original buyer offer in `PENDING`. The listing may be `ACTIVE`, `PAUSED`, or `EXPIRED` inside the 24-hour grace. Releases the full hold and credits 1 AM from platform revenue. No rate limit; `Idempotency-Key` required. A seller counter is rejected by the buyer with `counter-reject`. Unknown id -> `NOT_FOUND`; wrong actor -> `FORBIDDEN`; wrong kind or a non-pending offer -> `CONFLICT`.

Response `200`: `{ "data": { "offer": { ...offer detail... }, "hold_released_am": <amount + shipping>, "credited_am": 100 } }`.

### `POST /api/v1/offers/:id/accept` — Seller

Only the buyer's original buyer offer in `PENDING`. The listing may be `ACTIVE`, `PAUSED`, or `EXPIRED` while `now <= listing.expires_at + 24h`; `SOLD`/`REMOVED` or `EXPIRED` past the grace -> `CONFLICT`. The seller cannot accept their own counter; the buyer uses `counter-accept`. Contract price is `min(offer, current ask)`. Releases the price-match difference, moves contract price plus shipping to escrow, creates a `FUNDED` order, marks the offer `ACCEPTED`, marks the listing `SOLD`, and cancels every other pending buyer offer and pending seller counter with a 1 AM credit and released hold each; original `COUNTERED` rows stay terminal. Unknown id -> `NOT_FOUND`; wrong actor -> `FORBIDDEN`; wrong kind or non-pending -> `CONFLICT`. `Idempotency-Key` required.

Response `201`: `{ "data": { "order": { ...order... } } }`.

### `POST /api/v1/offers/:id/counter` — Seller

Only the buyer's original buyer offer in `PENDING`, and only while the listing is `ACTIVE` or `PAUSED`. Body: `{ "amount_am": 45000 }`  
The counter must be an integer greater than the original offer and at most the current ask. Creates a counter offer valid for 24 hours. No new fee is charged and the hold does not change. The original becomes `COUNTERED`. The counter row has `kind = "seller_counter"`, `parent_offer_id = :id`, and `fee_am = 0`.

Response `201`: `{ "data": { "offer": { ...counter offer detail... } } }`.

### `POST /api/v1/offers/:id/counter-accept` — Buyer

`:id` is the seller counter ID. Only a `PENDING` seller counter, including when the listing has expired. The listing must be `ACTIVE`, `PAUSED`, or `EXPIRED`; `SOLD`/`REMOVED` -> `CONFLICT`. An expired or otherwise non-pending counter -> `CONFLICT`. Contract price is `min(counter, current ask)`. Add only the positive difference between the contract price and the original offer to the hold; release any excess. If the buyer lacks available AM for the difference, returns `INSUFFICIENT_FUNDS` and keeps the counter pending. Moves the contract price plus shipping from held to escrow, creates a `FUNDED` order, marks the counter `ACCEPTED`, marks the listing `SOLD`, and cancels every other pending buyer offer and pending seller counter with a 50% credit each and a released hold. The original stays `COUNTERED`.

Response `201`: `{ "data": { "order": { ...order... } } }`.

### `POST /api/v1/offers/:id/counter-reject` — Buyer

`:id` is the seller counter ID. Only a `PENDING` seller counter. Releases the original hold and credits 1 AM. The counter becomes `REJECTED`; the original remains `COUNTERED` and is terminal. An expired or otherwise non-pending counter -> `CONFLICT`.

Response `200`: `{ "data": { "offer": { ...counter offer detail... }, "hold_released_am": <original amount + shipping>, "credited_am": 100 } }`.

### `POST /api/v1/listings/:id/buy-now` — KYC

No body. Only while the listing is `ACTIVE` and not past `expires_at`. The buyer must be e-mail-verified and KYC-approved, must not be the seller, and must have at least `ask + shipping + 1 AM` available. Charges 1 AM, escrows ask + shipping, creates a `FUNDED` order, marks the listing `SOLD`, and cancels every pending buyer offer and pending seller counter with a 1 AM credit and released hold each. No shipping address is collected; buyer and seller arrange shipping directly using the contact e-mail shown on the order. Rate limit 5/minute per user; `Idempotency-Key` required. Unknown -> `NOT_FOUND`; non-`ACTIVE` -> `CONFLICT`; seller on own listing -> `FORBIDDEN`; insufficient AM -> `INSUFFICIENT_FUNDS`.

The money movement is one balanced `BUY_NOW_ESCROW` ledger transaction: buyer `USER_AM_AVAILABLE` -(ask + shipping + 100), `PLATFORM_AM_ESCROW` +(ask + shipping), `PLATFORM_AM_REVENUE` +100.

Response `201`: `{ "data": { "order": { ...order... } } }`.

---

## 8. Orders

Order object:

```json
{
  "id": "...",
  "listing_id": "...",
  "offer_id": "...",
  "buyer_id": "...",
  "seller_id": "...",
  "item_price_am": 45000,
  "shipping_am": 3000,
  "total_am": 48000,
  "fee_am": 2000,
  "status": "funded",
  "ship_by_at": 1760355200000,
  "created_at": 1760000000000
}
```

`total_am = item_price_am + shipping_am`. `fee_am` is the action fee: the original 2 AM buyer-offer fee for accepted offers/counters, or the 1 AM Buy Now fee for a Buy Now order. Ship-by is three business days after funding.

### `GET /api/v1/orders` — Auth

Query: `role` (`buyer` or `seller`), `status`, `page`, `limit` (default 20, max 50). Without `role`, returns orders where the caller is buyer or seller. Newest first.

Response:

```json
{
  "data": [
    {
      "id": "...",
      "listing_id": "...",
      "listing_title": "Vélo de ville",
      "offer_id": "...",
      "buyer_id": "...",
      "seller_id": "...",
      "buyer_name": "Yasmine A.",
      "seller_name": "Omar B.",
      "item_price_am": 45000,
      "shipping_am": 3000,
      "total_am": 48000,
      "fee_am": 2000,
      "status": "funded",
      "ship_by_at": 1760355200000,
      "created_at": 1760000000000
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1
}
```

Statuses are lowercase: `funded`, `shipped`, `delivered`, `disputed`, `refunded`, `completed`, `split`, `cancelled`.

### `GET /api/v1/orders/:id` — Auth

Buyer, seller, or admin only. Unknown order -> `NOT_FOUND`; another user's order -> `FORBIDDEN`. Response: `{ "data": { "order": { ... } } }`. The order has the list fields plus:

```json
{
  "listing_image_path": "/media/listings/<file>.webp",
  "buyer": { "id": "...", "name": "Yasmine A.", "email": "buyer@example.com" },
  "seller": { "id": "...", "name": "Omar B.", "email": "seller@example.com" },
  "escrow_am": 48000,
  "carrier": null,
  "tracking_number": null,
  "shipped_at": null,
  "delivered_at": null,
  "auto_confirm_at": null,
  "dispute_window_ends_at": null,
  "completed_at": null,
  "cancelled_at": null,
  "cancel_reason": null,
  "dispute": null,
  "review": null,
  "timeline": [
    {
      "type": "ORDER_FUNDED",
      "at": 1760000000000,
      "actor_id": "...",
      "metadata": {}
    }
  ]
}
```

`escrow_am` is `total_am` while the order is `FUNDED`, `SHIPPED`, `DELIVERED`, or `DISPUTED`; otherwise `0`. The timeline is the order's audit events, oldest first. `type` is the audit action, `actor_id` may be null for system events, and `metadata` is always an object. Order creation writes `ORDER_FUNDED`; the actor is the seller for an accepted buyer offer, the buyer for an accepted seller counter or Buy Now. Shipping writes `ORDER_SHIPPED` (seller); manual confirmation writes `ORDER_DELIVERED` (buyer); the auto-confirm sweep writes `ORDER_AUTO_CONFIRMED` (actor null, `at` = sweep time). Auto-confirm sets `delivered_at = auto_confirm_at` and `dispute_window_ends_at = auto_confirm_at + 7 days`. Buyer cancellation writes `ORDER_CANCELLED` (buyer); admin cancellation writes `ORDER_ADMIN_CANCELLED` (admin, metadata `{reason}`); the no-ship sweep writes `ORDER_AUTO_CANCELLED` (actor null, `at` = sweep time, `cancelled_at = ship_by_at`). `cancel_reason` is `BUYER_CANCELLED`, `SHIP_DEADLINE_MISSED`, or the admin's reason. When a `DELIVERED` order's dispute window closes with no open dispute, the request-start sweep moves `total_am` from escrow to the seller's available AM in one balanced `ESCROW_RELEASE`, sets `COMPLETED` with `completed_at = dispute_window_ends_at`, and writes `ORDER_COMPLETED` (actor null, `at` = sweep time). No release happens while a dispute is open. Opening a dispute writes `ORDER_DISPUTED` (buyer, metadata `{reason}`); an admin resolution writes `DISPUTE_RESOLVED` (admin, metadata `{resolution}`); writing a review adds `REVIEW_RECEIVED` (buyer, metadata `{rating}`). `dispute` is `null` or the dispute object (`id`, `reason`, `description`, `status`, `resolution`, `resolution_note`, `opened_at`, `resolved_at`); `status` is lowercase (`open`, `resolved_refund`, `resolved_release`, `resolved_split`) and `resolution` is lowercase (`refund`, `release`, `split`) or `null`. `review` is `null` or the review object (`id`, `rating`, `comment`, `created_at`). `listing_image_path` is the public `/media/listings/<file>` URL of the first image, or `null`.

### `POST /api/v1/orders/:id/ship` — Seller

Body: `{ "carrier": "Amana", "tracking_number": "..." }`. Both fields are trimmed; carrier is 1–80 characters and tracking number is 1–120. Only `FUNDED` and `now < ship_by_at`. Sets `SHIPPED`, `shipped_at = now`, and `auto_confirm_at = shipped_at + 14 days`. At or after the ship-by deadline -> `CONFLICT` (M6-03 then auto-cancels it). Requires `Idempotency-Key`.

Response `200`: `{ "data": { "order": { ...order detail... } } }`.

### `POST /api/v1/orders/:id/confirm-delivery` — Buyer

Only `SHIPPED`. Sets `DELIVERED`, `delivered_at = now`, and `dispute_window_ends_at = delivered_at + 7 days`. Any other status -> `CONFLICT`. Requires `Idempotency-Key`.

Response `200`: `{ "data": { "order": { ...order detail... } } }`.

### `POST /api/v1/orders/:id/cancel` — Buyer

Only `FUNDED`. Refunds `total_am` from `PLATFORM_AM_ESCROW` to the buyer's available AM in one balanced `ESCROW_REFUND` transaction with reference type `ORDER` and the order ID; the fee is kept. Sets `CANCELLED`, `cancelled_at = now`, and `cancel_reason = "BUYER_CANCELLED"`. Requires `Idempotency-Key`.

Response `200`: `{ "data": { "order": { ...order detail... } } }`.

The request-start sweep auto-cancels a `FUNDED` order at `now >= ship_by_at`: same refund, `cancelled_at = ship_by_at`, `cancel_reason = "SHIP_DEADLINE_MISSED"`, `ORDER_AUTO_CANCELLED` audit.

### `POST /api/v1/orders/:id/dispute` — Buyer

Only the order's buyer, only `DELIVERED`, and only while `now < dispute_window_ends_at`; at or after the boundary the request-start sweep has already completed the order, so the route returns `CONFLICT`. Requires `Idempotency-Key`. Body:

```json
{
  "reason": "NOT_AS_DESCRIBED",
  "description": "..."
}
```

Reasons: `NOT_AS_DESCRIBED`, `DAMAGED`, `NOT_RECEIVED`, `OTHER`. `description` is trimmed and 10–2,000 characters.

Creates the single open dispute (duplicate or unopenable order -> `CONFLICT`), freezes escrow, sets the order `DISPUTED`, and writes an `ORDER_DISPUTED` audit with the buyer as actor and metadata `{reason}`. No ledger movement. `GET /api/v1/orders/:id` then shows the dispute.

Response `201`: `{ "data": { "dispute": { ...dispute... } } }`.

### `POST /api/v1/orders/:id/review` — Buyer

Only the order's buyer, only `COMPLETED` or `SPLIT`, and only once. Unknown order -> `NOT_FOUND`; another user's order -> `FORBIDDEN`; any other status or an existing review -> `CONFLICT`. Requires `Idempotency-Key`. Body:

```json
{ "rating": 5, "comment": "..." }
```

`rating` is an integer 1–5. `comment` is optional: omit or `null` for no comment; otherwise it is trimmed, an empty result becomes `null`, and the maximum length is 500. Creates the single buyer-to-seller review for the order and writes a `REVIEW_RECEIVED` audit on the order with the buyer as actor and metadata `{rating}`. The seller's public rating and review count are derived from these rows on the next read.

Response `201`: `{ "data": { "review": { "id": "...", "rating": 5, "comment": "...", "created_at": 1760000000000 } } }`.

### `GET /api/v1/admin/orders` — Admin

Query: `status`, `q`, `page`, `limit` (default 20, max 50). `q` searches order ID, listing title, and buyer/seller name or e-mail. Returns every order, newest first, in the same list-item shape as `GET /api/v1/orders` with `page`, `limit`, and `total`.

### `POST /api/v1/admin/orders/:id/cancel` — Admin

Body: `{ "reason": "..." }`, trimmed, 1–200 characters. Only `FUNDED`. Refunds `total_am` from escrow to the buyer in one `ESCROW_REFUND` transaction with reference type `ORDER` and the order ID; the fee is kept. Sets `CANCELLED`, `cancelled_at = now`, `cancel_reason = reason`, and an `ORDER_ADMIN_CANCELLED` audit with metadata `{reason}`. Requires `Idempotency-Key`.

Response `200`: `{ "data": { "order": { ...order detail... } } }`.

---

## 9. Disputes

The dispute object is:

```json
{
  "id": "uuid",
  "order_id": "uuid",
  "reason": "NOT_AS_DESCRIBED",
  "description": "...",
  "status": "open",
  "resolution": null,
  "resolution_note": null,
  "opened_by": "uuid",
  "opened_at": 1760000000000,
  "resolved_by": null,
  "resolved_by_name": null,
  "resolved_at": null,
  "order": {
    "id": "uuid",
    "listing_id": "uuid",
    "listing_title": "Vélo de ville",
    "buyer_id": "uuid",
    "seller_id": "uuid",
    "buyer_name": "Yasmine",
    "seller_name": "Omar",
    "item_price_am": 50000,
    "shipping_am": 3000,
    "total_am": 53000,
    "fee_am": 100,
    "status": "disputed",
    "created_at": 1760000000000,
    "delivered_at": 1760400000000,
    "dispute_window_ends_at": 1761004800000
  }
}
```

`reason` is the stored uppercase value; `status` is lowercase (`open`, `resolved_refund`, `resolved_release`, `resolved_split`); `resolution` is lowercase (`refund`, `release`, `split`) or `null`.

### `GET /api/v1/disputes` — Auth

Query: `status`, `role` (`buyer` or `seller`), `page`, `limit` (default 20, max 50). Newest first. Buyers and sellers see only disputes where they are the order's buyer or seller (optionally filtered by `role`); admins see all disputes. Response `200`:

```json
{ "data": [ { ...dispute... } ], "page": 1, "limit": 20, "total": 1 }
```

### `GET /api/v1/disputes/:id` — Auth

Buyer, seller, or admin only. Unknown dispute -> `NOT_FOUND`; another user's dispute -> `FORBIDDEN`. Response `200`: `{ "data": { "dispute": { ...dispute... } } }`.

### `POST /api/v1/admin/disputes/:id/resolve` — Admin

Requires `Idempotency-Key`. Only an `OPEN` dispute on a `DISPUTED` order; any other state -> `CONFLICT`. Body:

```json
{
  "resolution": "refund",
  "note": "Article non conforme."
}
```

`note` is trimmed and 1–500 characters. Resolutions:

- `refund` — one balanced `ESCROW_REFUND` with reference type `ORDER` and the order ID: escrow `-total_am`, buyer available AM `+total_am`. Order `REFUNDED`; `completed_at` stays `null`; dispute `RESOLVED_REFUND`.
- `release` — one balanced `ESCROW_RELEASE`: escrow `-total_am`, seller available AM `+total_am`. Order `COMPLETED`; `completed_at = now`; dispute `RESOLVED_RELEASE`.
- `split` — one balanced `ESCROW_SPLIT`: escrow `-total_am`, buyer available AM `+floor(total_am / 2)`, seller available AM `+total_am - floor(total_am / 2)`. Order `SPLIT`; `completed_at = now`; dispute `RESOLVED_SPLIT`.

Every resolution sets the dispute's `resolution`, `resolution_note = note`, `resolved_by`, and `resolved_at = now`, and writes a `DISPUTE_RESOLVED` audit on the order with the admin as actor and metadata `{resolution}` (lowercase). The offer fee is never returned and no fee credit is created.

Response `200`:

```json
{ "data": { "dispute": { ...dispute... }, "order": { ...order detail... } } }
```

---

## 10. Notifications

Notification object: `{ id, user_id, type, title, body, link, read_at, created_at }`. `type` is one of the 28 schema-enum values (`EMAIL_VERIFICATION` … `REVIEW_RECEIVED`); `link` is a string or `null`; `read_at` is `null` until read. Titles and bodies are French and never contain passwords, hashes, session/CSRF tokens, raw e-mail tokens, or KYC document content. Every notification is created inside the triggering mutation's transaction together with exactly one mirrored `email_outbox` row (`to_email` = recipient, `subject` = title, `body` = body, `token_link = null`), so rollbacks and idempotent replays create neither. Token-issuance e-mails (verification / password-reset requests) are the exception: they create only their token outbox row at issuance; the `EMAIL_VERIFICATION` / `PASSWORD_RESET` notifications fire on successful completion.

Event → recipient mapping (`link` in parentheses):

- `EMAIL_VERIFICATION`, `PASSWORD_RESET` → the user on completion (`/connexion`).
- `KYC_SUBMITTED` / `KYC_APPROVED` / `KYC_REJECTED` → the user (`/kyc`); the rejected body contains the rejection reason.
- `WALLET_TOPUP` / `AM_PURCHASE` / `AM_REDEMPTION` → the user (`/portefeuille`).
- `LISTING_PUBLISHED` / `LISTING_RESUMED` → the seller (`/annonces/:listingId`); `LISTING_PAUSED` / `LISTING_REMOVED` / `LISTING_EXPIRED` → the seller (`/vendre/annonces`); `LISTING_SOLD` → the seller when a funded order is created (`/annonces/:listingId`).
- `OFFER_RECEIVED` / `OFFER_WITHDRAWN` → the seller (`/vendre/offres`); `OFFER_ACCEPTED` → buyer (`/offres/:offerId`) on accept, seller (`/vendre/offres`) on counter-accept; `OFFER_COUNTERED` → buyer (`/offres/:parentOfferId`); `OFFER_REJECTED` → buyer on reject and on auto-cancel (another offer accepted, Buy Now, listing removed), seller on counter-reject; `OFFER_EXPIRED` → buyer on offer expiry and on counter expiry (link `/offres/:counterId`).
- `ORDER_FUNDED` → buyer and seller (`/commandes/:orderId`); `ORDER_SHIPPED` → buyer; `ORDER_DELIVERED` → seller (manual confirm and auto-confirm sweep); `ORDER_COMPLETED` → buyer and seller on escrow-release sweep and dispute-release resolution only; `ORDER_CANCELLED` → seller on buyer cancel, both on admin cancel, buyer on no-ship sweep; `ORDER_DISPUTED` → seller (`/litiges/:disputeId`); `DISPUTE_RESOLVED` → buyer and seller on any admin resolution (`/litiges/:disputeId`); `REVIEW_RECEIVED` → seller (`/commandes/:orderId`).

### `GET /api/v1/notifications` — Auth

Query: `page` (default 1), `limit` (default 20, maximum 50), `unread=true|false`. Invalid values → `422 VALIDATION_ERROR`. Returns the current user's notifications only, newest first (`created_at` desc, `id` desc). Response `200`: `{ data: [...], page, limit, total }`.

### `POST /api/v1/notifications/:id/read` — Auth

Owner only; CSRF required; no idempotency key. Sets `read_at` only if currently `null` (repeat reads are idempotent). Unknown id → `404 NOT_FOUND`; another user's notification → `403 FORBIDDEN`. Response `200`: `{ data: { notification } }`.

### `POST /api/v1/notifications/read-all` — Auth

CSRF required; no idempotency key. Response `200`: `{ data: { updated } }`, counting only previously-unread notifications changed.

---

## 11. Admin

### `GET /api/v1/admin/dashboard` — Admin

Read-only. No query parameters. Response `200`: `{ "data": { "users": 0, "sellers": 0, "active_listings": 0, "offers": 0, "orders": 0, "gmv_am": 0, "fees_am": 0, "open_disputes": 0, "pending_kyc": 0 } }` — exactly these nine keys, all integers (minor units for `*_am`).

- Users: count of all rows in `users`, including the admin caller.
- Sellers: count of distinct `seller_id` in `listings` (any status).
- Active listings: `listings` with status `ACTIVE`.
- Offers: `offers` with kind `BUYER_OFFER` only (all statuses); `SELLER_COUNTER` rows are excluded.
- Orders: count of all rows in `orders` (all statuses).
- GMV (`gmv_am`): `coalesce(sum(item_price_am + shipping_am), 0)` for orders in `COMPLETED` or `SPLIT`.
- Fees (`fees_am`): `coalesce(sum(ledger_entries.amount), 0)` for the platform AM revenue account (`owner_type='PLATFORM'`, `owner_id='PLATFORM'`, `kind='PLATFORM_AM_REVENUE'`, `currency='AM'`); `0` when the account or its entries are absent.
- Open disputes: `disputes` with status `OPEN`.
- Pending KYC: `kyc_submissions` with status `PENDING`.

### `GET /api/v1/admin/users` — Admin

Query: `q` (case-insensitive substring over name OR email), `status` (`active`|`suspended`), `kyc_status` (`not_submitted`|`pending`|`approved`|`rejected`), `page` (default 1), `limit` (default 20, maximum 50). Invalid values → `422 VALIDATION_ERROR`. Response `200`: `{ data: [userSummary], page, limit, total }`, ordered `created_at` desc, `id` asc. `userSummary` is exactly `{ id, name, email, role, status, email_verified, kyc_status, created_at, updated_at }` with lowercase `role`/`status`/`kyc_status`.

### `GET /api/v1/admin/users/:id` — Admin

Unknown id → `404 NOT_FOUND`. Response `200`: `{ data: { user, kyc_history, listings, offers, orders, wallet, audit } }`.

- `user`: the user summary above.
- `kyc_history`: the `GET /admin/kyc` item shape (uppercase `status`, no `document_path`), newest first.
- `listings`: the public `GET /listings` summary DTO items, all statuses, newest first.
- `offers`: the `GET /offers` list DTO for rows where the user is buyer OR seller, newest first.
- `orders`: the `GET /admin/orders` list DTO for rows where the user is buyer OR seller, newest first.
- `wallet`: exactly `{ mad_available, am_available, am_held, am_escrow }`, derived exactly as `GET /wallet`.
- `audit`: `{ total, recent }` over rows where `actor_id = user` OR (`entity_type = 'USER'` AND `entity_id = user`); `recent` is capped at 20, newest first, with items `{ id, action, entity_type, entity_id, actor_id, metadata, created_at }` and `metadata` parsed as an object or `null`.

Never returns password hashes, session tokens, or `document_path`.

### `POST /api/v1/admin/users/:id/suspend` — Admin

CSRF required; UUID `Idempotency-Key` required (missing/malformed → `422 VALIDATION_ERROR`). Body: `{ "reason": "..." }` with the trimmed reason 1–200 characters, else `422`. Unknown id → `404`; self-suspension → `403 FORBIDDEN`; already `SUSPENDED` → `409 CONFLICT`.

In one transaction: sets `SUSPENDED` (with `updated_at`), revokes all target sessions, and pauses the target's `ACTIVE` listings (no pause notification). Pending buyer offers and pending seller counters on the target's listings are cancelled with a full hold release plus a 1 AM (50% of the 2 AM offer fee) `FEE_CREDIT` each to the buyer (original `COUNTERED` rows stay terminal), notifying each buyer with `OFFER_REJECTED` linked to `/offres/<cancelledRowId>`. The target's own pending buyer offers are cancelled with a full hold release and no fee credit, notifying the target with `OFFER_REJECTED` linked to `/offres/<offerId>`. Counters awaiting the target as buyer, funded/shipped/delivered/disputed orders, and open disputes are untouched. Writes a `USER_SUSPENDED` audit row with metadata `{ reason }` (trimmed) and the usual mirrored outbox rows. Response `200`: `{ data: { user } }`.

### `POST /api/v1/admin/users/:id/unsuspend` — Admin

CSRF required; UUID `Idempotency-Key` required. Unknown id → `404`; already `ACTIVE` → `409 CONFLICT`. Sets `ACTIVE` only — no listing resume, offer reopening, or session restoration. Writes a `USER_UNSUSPENDED` audit row with `null` metadata. Response `200`: `{ data: { user } }`.

### `GET /api/v1/admin/kyc` — Admin

Query: `status`, `page`, `limit`.

### `GET /api/v1/admin/kyc/:id` — Admin

Returns the submission and a short-lived authorized document URL.

### `GET /api/v1/admin/kyc/:id/document` — Admin

Streams the document with `Content-Disposition: attachment`. Never public.

### `POST /api/v1/admin/kyc/:id/approve` — Admin

Approves the pending submission and the user's KYC status.

### `POST /api/v1/admin/kyc/:id/reject` — Admin

Body: `{ "reason": "..." }`  
Rejects the pending submission and sets the user's KYC status to `REJECTED`.

### `GET /api/v1/admin/ledger/accounts` — Admin

Returns account balances with owner, kind, and currency.

### `GET /api/v1/admin/ledger/transactions` — Admin

Query: `type`, `reference_type`, `page`, `limit`.

### `GET /api/v1/admin/ledger/transactions/:id` — Admin

Returns the transaction and all entries.

### `GET /api/v1/admin/audit` — Admin

Query: `actor` (exact `actor_id`), `action` (exact), `entity_type` (exact), `entity_id` (exact), `page` (default 1), `limit` (default 20, maximum 50). Empty-string filter values are ignored (treated as absent); unknown values return `200` with an empty list. Invalid `page`/`limit` → `422 VALIDATION_ERROR`. Response `200`: `{ data, page, limit, total }`, ordered `created_at` desc, `id` desc. Each item is exactly `{ id, actor_id, action, entity_type, entity_id, metadata, ip, created_at }` with `actor_id`/`ip` string-or-null and `metadata` the parsed JSON object or `null`. Read-only: non-GET → admin `404 NOT_FOUND` (anon `401`, non-admin `403`).

### `GET /api/v1/admin/outbox` — Admin

Query: `page` (default 1), `limit` (default 20, maximum 50); invalid → `422 VALIDATION_ERROR`. Returns simulated emails ordered `created_at` desc, `id` desc, as `{ data, page, limit, total }` with items exactly `{ id, to_email, subject, body, token_link, read_at, created_at }` (`token_link` string-or-null, `read_at` number-or-null). Tokens are present because this is an admin-only demo tool. Read-only: non-GET → admin `404 NOT_FOUND` (anon `401`, non-admin `403`).

### `POST /api/v1/admin/demo/reset` — Admin + demo mode

Resets the database and reseeds the full demo. Idempotency required. Response `200`.

### `POST /api/v1/admin/demo/time` — Admin + demo mode

Body:

```json
{ "action": "advance", "hours": 24 }
```

or

```json
{ "action": "advance", "days": 7 }
```

or

```json
{ "action": "reset" }
```

Requires an admin session, CSRF token, and UUID `Idempotency-Key` (endpoint `admin.demo.time`); `404 DEMO_DISABLED` when demo mode is off. No rate limiting.

For `advance`, at least one of `hours`/`days` is required; each present value is an integer ≥1, `hours ≤ 720`, `days ≤ 30`, and the total delta is ≤ 30 days (2,592,000,000 ms), else `422 VALIDATION_ERROR`. Malformed JSON → `400 MALFORMED_REQUEST`.

In one transaction: `advance` adds the delta to the persisted offset (`app_settings.demo_clock_offset_ms`), `reset` sets it to 0; then the sweep tasks run in order [expireListings, expireOffers, autoCancelUnshippedOrders, autoConfirmOrders, releaseEscrow] at the new now. Writes audit `DEMO_TIME_ADVANCE` (`APP`/`demo`, metadata `{delta_ms}`) or `DEMO_TIME_RESET` (`APP`/`demo`, metadata `null`), actor = admin, ip null.

Response `200`: `{ "data": { "now": <ms>, "offset_ms": <ms>, "affected": { "listings_expired": <n>, "offers_expired": <n>, "orders_auto_cancelled": <n>, "orders_auto_confirmed": <n>, "escrow_released": <n> } } }` — `now`/`offset_ms` after the change; `affected` values are the per-task returns (`listings_expired` includes the grace-clamp count from `expireListings`).

Idempotency TTL for this endpoint is measured on real time, so advancing the simulated clock does not expire its own key; replaying the same key+payload returns the stored response without advancing again or writing a second audit row.

---

## 12. Demo

### `POST /api/v1/demo/login/:accountKey` — Anon + demo mode

Account keys: `admin`, `amina`, `youssef`, `salma`, `karim`, `fatima`, `mehdi`, `nadia` (exact lowercase only), mapping to `<key>@souk.ma`. No body and no `Idempotency-Key` are required (an empty body or `{}` both work); CSRF is required. The `DEMO_MODE` guard runs before key validity and before the rate limiter: when `DEMO_MODE=false` the endpoint returns `404 DEMO_DISABLED` for valid and unknown keys alike and creates no session. Rate limit: `LOGIN` 5/min per IP (the per-e-mail rule is skipped because no e-mail is sent in the body); the 6th request within a minute returns `429 RATE_LIMITED` with `Retry-After`. Unknown keys and known keys whose seeded user is missing return `404 NOT_FOUND` with no cookie and no audit row; a suspended target returns `403 ACCOUNT_SUSPENDED` with no session. On success (`200 { "data": <user> }`, the same `toApiUser` shape as login) a new session is issued (`souk_session` cookie, refreshed `csrf` cookie set to the new session's CSRF token); a session token presented in the request cookie is deleted (rotation, mirroring password login). Each success writes exactly one `DEMO_LOGIN` audit row (actor = target user, entity `USER`/target, metadata `{ "account_key": "<key>" }`, `ip` null); failures write none.

### `POST /api/v1/demo/reset` — Admin + demo mode

Alias of the admin demo reset for the public demo panel. Requires admin.

---

## 13. Health

### `GET /healthz` — Anon

Liveness. Returns `200 { "status": "ok" }`.

### `GET /readyz` — Anon

Readiness. Checks the database. Returns `200 { "status": "ready" }` or `503`.

---

## 14. Endpoint summary

| Method | Path | Access | Idempotency |
|---|---|---|---|
| GET | `/api/v1/csrf` | Anon | — |
| POST | `/api/v1/auth/register` | Anon | — |
| POST | `/api/v1/auth/login` | Anon | — |
| POST | `/api/v1/auth/logout` | Auth | — |
| GET | `/api/v1/me` | Auth | — |
| PATCH | `/api/v1/me` | Auth | — |
| POST | `/api/v1/me/password` | Auth | — |
| POST | `/api/v1/auth/verify-email` | Anon | — |
| POST | `/api/v1/auth/resend-verification` | Auth | — |
| POST | `/api/v1/auth/forgot-password` | Anon | — |
| POST | `/api/v1/auth/reset-password` | Anon | — |
| POST | `/api/v1/kyc` | Verified | — |
| GET | `/api/v1/kyc` | Auth | — |
| GET | `/api/v1/wallet` | KYC | — |
| POST | `/api/v1/wallet/topup` | KYC | Yes |
| POST | `/api/v1/wallet/buy-am` | KYC | Yes |
| POST | `/api/v1/wallet/sell-am` | KYC | Yes |
| GET | `/api/v1/wallet/transactions` | Auth | — |
| GET | `/api/v1/categories` | Anon | — |
| POST | `/api/v1/admin/categories` | Admin | — |
| PATCH | `/api/v1/admin/categories/:id` | Admin | — |
| DELETE | `/api/v1/admin/categories/:id` | Admin | — |
| GET | `/api/v1/listings` | Anon | — |
| GET | `/api/v1/listings/:id` | Anon | — |
| GET | `/api/v1/sellers/:id` | Anon | — |
| POST | `/api/v1/listings` | KYC | Yes |
| PATCH | `/api/v1/listings/:id` | KYC owner | Yes |
| POST | `/api/v1/listings/:id/pause` | KYC owner | Yes |
| POST | `/api/v1/listings/:id/resume` | KYC owner | Yes |
| DELETE | `/api/v1/listings/:id` | KYC owner | Yes |
| POST | `/api/v1/listings/:id/images` | KYC owner | — |
| DELETE | `/api/v1/listings/:id/images/:imageId` | KYC owner | — |
| GET | `/api/v1/admin/listings` | Admin | — |
| POST | `/api/v1/admin/listings/:id/remove` | Admin | Yes |
| POST | `/api/v1/listings/:id/offers` | KYC | Yes |
| GET | `/api/v1/offers` | Auth | — |
| GET | `/api/v1/offers/:id` | Auth | — |
| POST | `/api/v1/offers/:id/withdraw` | Buyer | Yes |
| POST | `/api/v1/offers/:id/reject` | Seller | Yes |
| POST | `/api/v1/offers/:id/accept` | Seller | Yes |
| POST | `/api/v1/offers/:id/counter` | Seller | Yes |
| POST | `/api/v1/offers/:id/counter-accept` | Buyer | Yes |
| POST | `/api/v1/offers/:id/counter-reject` | Buyer | Yes |
| POST | `/api/v1/listings/:id/buy-now` | KYC | Yes |
| GET | `/api/v1/orders` | Auth | — |
| GET | `/api/v1/orders/:id` | Auth | — |
| POST | `/api/v1/orders/:id/ship` | Seller | Yes |
| POST | `/api/v1/orders/:id/confirm-delivery` | Buyer | Yes |
| POST | `/api/v1/orders/:id/cancel` | Buyer | Yes |
| POST | `/api/v1/orders/:id/dispute` | Buyer | Yes |
| POST | `/api/v1/orders/:id/review` | Buyer | Yes |
| GET | `/api/v1/admin/orders` | Admin | — |
| POST | `/api/v1/admin/orders/:id/cancel` | Admin | Yes |
| GET | `/api/v1/disputes` | Auth | — |
| GET | `/api/v1/disputes/:id` | Auth | — |
| POST | `/api/v1/admin/disputes/:id/resolve` | Admin | Yes |
| GET | `/api/v1/notifications` | Auth | — |
| POST | `/api/v1/notifications/:id/read` | Auth | — |
| POST | `/api/v1/notifications/read-all` | Auth | — |
| GET | `/api/v1/admin/dashboard` | Admin | — |
| GET | `/api/v1/admin/users` | Admin | — |
| GET | `/api/v1/admin/users/:id` | Admin | — |
| POST | `/api/v1/admin/users/:id/suspend` | Admin | Yes |
| POST | `/api/v1/admin/users/:id/unsuspend` | Admin | Yes |
| GET | `/api/v1/admin/kyc` | Admin | — |
| GET | `/api/v1/admin/kyc/:id` | Admin | — |
| GET | `/api/v1/admin/kyc/:id/document` | Admin | — |
| POST | `/api/v1/admin/kyc/:id/approve` | Admin | Yes |
| POST | `/api/v1/admin/kyc/:id/reject` | Admin | Yes |
| GET | `/api/v1/admin/ledger/accounts` | Admin | — |
| GET | `/api/v1/admin/ledger/transactions` | Admin | — |
| GET | `/api/v1/admin/ledger/transactions/:id` | Admin | — |
| GET | `/api/v1/admin/audit` | Admin | — |
| GET | `/api/v1/admin/outbox` | Admin | — |
| POST | `/api/v1/admin/demo/reset` | Admin + demo | Yes |
| POST | `/api/v1/admin/demo/time` | Admin + demo | Yes |
| POST | `/api/v1/demo/login/:accountKey` | Anon + demo | — |
| POST | `/api/v1/demo/reset` | Admin + demo | Yes |
| GET | `/healthz` | Anon | — |
| GET | `/readyz` | Anon | — |
