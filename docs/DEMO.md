# Souk — Demo Guide

Souk is a paid-offer contract marketplace with escrow and the A-Money (AM) token.  
This demo is local, uses fake money, fake users, and fake identity documents, and runs on SQLite.

The demo is designed to prove the full product loop in under five minutes.

---

## 1. Demo accounts

All seeded accounts are email-verified and KYC-approved.  
All passwords are `Demo1234!`. These credentials exist only for the local demo.

| One-click key | Role | Name | Email |
|---|---|---|---|
| `admin` | Admin | Admin Souk | `admin@souk.ma` |
| `amina` | Seller | Amina El Fassi | `amina@souk.ma` |
| `youssef` | Seller | Youssef Bennani | `youssef@souk.ma` |
| `salma` | Seller | Salma Ait Ali | `salma@souk.ma` |
| `karim` | Buyer | Karim Haddad | `karim@souk.ma` |
| `fatima` | Buyer | Fatima Zahra | `fatima@souk.ma` |
| `mehdi` | Buyer | Mehdi Alaoui | `mehdi@souk.ma` |
| `nadia` | Buyer | Nadia Berrada | `nadia@souk.ma` |

The login page and home page show a one-click panel when `DEMO_MODE=true`.

---

## 2. Seed data

### 2.1 Categories

Eight French categories:

- Électronique
- Mode
- Maison
- Sport
- Beauté
- Collection
- Auto
- Autres

### 2.2 Listings

Twenty listings across the categories, with French titles, local free-license photos, conditions, cities, shipping fees, and prices in MAD/AM.

Statuses:

- 10 `ACTIVE`.
- 7 `SOLD`.
- 1 `PAUSED`.
- 1 `EXPIRED`.
- 1 `REMOVED`.

Three active listings have price drop enabled.

Example listings used in the script:

- **Casque Bluetooth à réduction de bruit** — Amina, Casablanca, ask 450 AM, minimum 250 AM, shipping 30 AM, price drop enabled, 2 paid offers.
- **Montre connectée sport GPS** — Youssef, Rabat, ask 900 AM, minimum 500 AM, shipping 40 AM.
- **Tapis berbère fait main 200x300** — Salma, Marrakech, ask 1,200 AM, minimum 800 AM, shipping 80 AM.
- **Smartphone Pixel 8 Pro 128 Go** — Amina, Casablanca, ask 4,500 AM, minimum 3,000 AM, shipping 50 AM.
- **Enceinte portable étanche** — Youssef, Rabat, ask 350 AM, minimum 200 AM, shipping 30 AM.
- **Service à thé artisanal 12 pièces** — Salma, Marrakech, ask 280 AM, minimum 180 AM, shipping 40 AM.
- **Lampe de bureau en bois** — Salma, Marrakech, ask 500 AM, minimum 300 AM, shipping 25 AM.

### 2.3 Offers

- 5 pending offers.
- 2 countered offers.
- 1 offer used by the live script (Karim creates it).

Examples:

- Fatima offers 300 AM on the Casque.
- Mehdi offers 280 AM on the Casque.
- Nadia offers 3,800 AM on the Pixel.
- Karim offers 850 AM on the Tapis.
- Youssef offers 400 AM on a lamp with a 500 AM ask and a 300 AM minimum.
- Karim has a countered offer on the Montre at 550 AM, countered to 650 AM.
- Fatima has a countered offer on the Enceinte at 250 AM, countered to 300 AM.

### 2.4 Orders

Seven orders:

- 1 funded, awaiting shipment.
- 1 shipped (Buy Now), within the auto-confirm window.
- 1 disputed (delivered, dispute window still open) — carries the one open dispute.
- 2 completed orders with reviews.
- 1 cancelled by the buyer before shipment.
- 1 no-ship auto-cancelled order for the admin timeline.

### 2.5 Balances

| Account | MAD | AM available |
|---|---:|---:|
| Karim | 20,000 | 2,000 |
| Fatima | 15,000 | 1,200 |
| Mehdi | 10,000 | 800 |
| Nadia | 25,000 | 3,000 |
| Amina | 5,000 | 1,000 |
| Youssef | 4,000 | 800 |
| Salma | 6,000 | 1,500 |
| Admin | 0 | 0 |

The platform revenue account contains the fees from seeded listings and orders.

### 2.6 KYC queue and notifications

- One pending KYC submission from Hamza Idrissi (`hamza@souk.ma`) for the admin queue.
- One rejected KYC submission with a reason for the admin history.
- Welcome and verification messages.
- KYC approval messages.
- Offer received, countered, accepted, and rejected messages.
- Order funded, shipped, delivered, completed, cancelled, and disputed messages.
- Review received messages.
- Admin-only outbox with working verification and reset links for demo accounts.

---

## 3. What is fake

Everything financial is fake:

- MAD balances are minted by a demo top-up action.
- AM is a closed-loop demo token at 1 AM = 1 MAD.
- No card, bank, PSP, or real money is involved.
- KYC documents are fake.
- Emails go to a local outbox, not to real inboxes.
- Reviews and users are seeded or created locally.

The demo banner says this on every page.

---

## 4. Five-minute script

### 0:00 — Home

- Show the Souk identity: warm Moroccan marketplace, product photography, categories.
- Point out the persistent demo banner: fictional money.
- Show the one-click demo accounts.
- Show the featured listings and the “how it works” steps: offer, escrow, delivery, release.

### 0:20 — Buyer wallet

- One-click login as Karim.
- Open **Portefeuille**.
- Show MAD available, AM available, AM held, AM escrow.
- Add 1,000 MAD of demo money.
- Buy 500 AM.
- Point out the 1 AM fee and the 499 AM credited.
- Show the transaction history.

### 0:50 — Make an offer

- Open **Explorer** and the **Casque Bluetooth à réduction de bruit** listing.
- Show:
  - Ask: 450 AM.
  - Minimum offer: 250 AM.
  - Shipping: 30 AM.
  - Paid offers: 2.
  - Current ask after the price drop: 448 AM.
  - Seller rating and city.
- Open the offer form.
- Enter 350 AM.
- Show the live calculation:
  - Offer: 350 AM.
  - Shipping: 30 AM.
  - Fee: 2 AM.
  - Hold: 380 AM.
  - Total if accepted: 382 AM.
  - Buy Now total: 479 AM.
  - Saving: 97 AM.
- Submit the offer.

### 1:20 — Seller receives and counters

- One-click login as Amina.
- Open **Vendre → Offres reçues**.
- Show the three offers on the Casque: 280, 300, 350.
- Open Karim's offer and counter at 400 AM.
- Point out: no new fee; valid 24 hours; the original offer is superseded.

### 1:50 — Buyer accepts the counter

- One-click login as Karim.
- Open **Offres**.
- Accept the 400 AM counter.
- Show:
  - Additional hold: 50 AM.
  - Escrow: 430 AM (400 + 30 shipping).
  - Fee remains 2 AM.
  - Listing is now sold.
  - Other offers on the listing were auto-rejected with 1 AM credits.

### 2:20 — Seller ships

- One-click login as Amina.
- Open **Vendre → Commandes**.
- Open the funded order.
- Ship with carrier `Amana` and tracking `SOUK-123456`.
- Point out the 14-day auto-confirm deadline.

### 2:40 — Buyer confirms delivery

- One-click login as Karim.
- Open **Commandes**.
- Confirm delivery.
- Point out the seven-day dispute window.
- Escrow is still held; the seller has not been paid yet.

### 3:00 — Admin time travel and release

- One-click login as admin.
- Open **Admin → Démo**.
- Advance the clock by 7 days.
- Show the sweep results.
- Open the order: `COMPLETED`.
- Open Amina's wallet: +430 AM available.
- Open the ledger transaction: escrow release, balanced entries.

### 3:30 — Review

- One-click login as Karim.
- Open the completed order.
- Leave a 5-star review with a short French comment.
- Show the review on Amina's public seller profile and the listing.

### 4:00 — Dispute

- One-click login as admin.
- Open **Admin → Litiges**.
- Open the seeded dispute.
- Resolve as **split 50/50**.
- Show:
  - Buyer receives half of escrow.
  - Seller receives the remainder.
  - The offer fee is kept by the platform.
  - The dispute and order statuses update.
- Open the ledger to show the split entries.

### 4:30 — Reset

- Open **Admin → Démo**.
- Reset and reseed.
- Show that the demo returns to the known state.

### 4:45 — Close

- Return to the home page.
- The demo is complete.

---

## 5. Demo controls

Admin-only, demo-mode-only:

- **Reset and reseed** — wipes data, reruns migrations, reseeds.
- **Advance 1 hour** — tests offer and counter deadlines.
- **Advance 1 day** — tests shipping and delivery.
- **Advance 7 days** — tests the dispute window and escrow release.
- **Reset clock** — returns to real time.
- **View simulated date** — shown in the demo banner.
- **Outbox** — admin-only simulated emails with verification and reset links.

Public, demo-mode-only:

- **One-click login** — fixed seeded accounts only, rate-limited and audit-logged.

When `DEMO_MODE=false`, all demo routes return 404 and the demo banner disappears.

---

## 6. What to inspect beyond the script

- **Admin KYC queue**: approve or reject a new submission.
- **Admin users**: suspend a user and show session revocation.
- **Admin listings**: remove a listing with pending offers and show the 50% credits.
- **Admin ledger**: accounts, transactions, entries, and the invariant indicator.
- **Admin audit**: every admin action.
- **Seller dashboard**: stats, listings, offers, orders, reviews.
- **Buyer orders**: cancelled, funded, shipped, delivered, completed, disputed.
- **Notifications**: in-app center and outbox.
- **Legal pages**: French demo disclaimers.
- **Mobile viewport**: browse, offer, wallet, and admin at 390 px.

---

## 7. Known demo limitations

- No real money, card, bank, or PSP.
- No real KYC, identity verification, or personal data.
- No real email delivery.
- Single-instance SQLite.
- No auto-accept.
- No promotion pool or referral credits.
- No multi-quantity listings.
- No returns shipping workflow.
- No carrier integration.
- No fraud scoring.
- No horizontal scaling.
- Demo mode must be disabled in any production-like environment.

---

## 8. Demo reset safety

- Reset and time travel require an admin session and CSRF.
- Every control writes an audit entry.
- The reset drops only the app's own SQLite data, never the volume or the host filesystem.
- The outbox contains demo tokens; keep the demo on localhost and do not expose it publicly with `DEMO_MODE=true`.
