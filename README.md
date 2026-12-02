# Souk

Souk is a Moroccan paid-offer contract marketplace with escrow and the A-Money (AM) token. Sellers list a single item at an asking price and a public minimum offer. Buyers pay a flat fee to submit a binding offer backed by escrow. Sellers accept, reject, or counter. The platform holds the money until delivery and the seven-day dispute window are complete.

The build is a **deployable local demo** with fake money, fake users, fake identity documents, and SQLite. It is not a production payment system.

**Status:** M0 complete. The M1 implementation starts after the tester signs off the M0 gate.

---

## What the demo proves

A visitor can complete the full loop in under five minutes:

browse → top up fake MAD → buy AM → make an offer → seller counters → buyer accepts → seller ships → buyer confirms → advance time past the dispute window → escrow releases → buyer reviews.

The demo also opens with seeded offers, orders, disputes, and payouts in every important state.

---

## Stack

- Node 22 LTS, TypeScript strict.
- Hono with Hono JSX server-side rendering.
- Effect (pragmatic) and Effect Schema.
- Drizzle ORM and better-sqlite3.
- Hand-written CSS design system; small progressive-enhancement JavaScript.
- Vitest, Playwright, fast-check, axe-core.
- Podman with a named volume, non-root container, and plain `podman` commands.

---

## Quick start

After the plan is approved and M0–M12 are complete:

```bash
make install
make db
make run
```

Open `http://localhost:3000`.

Demo accounts (local demo only, password `Demo1234!`):

| Role | Email |
|---|---|
| Admin | `admin@souk.ma` |
| Seller | `amina@souk.ma` |
| Seller | `youssef@souk.ma` |
| Seller | `salma@souk.ma` |
| Buyer | `karim@souk.ma` |
| Buyer | `fatima@souk.ma` |
| Buyer | `mehdi@souk.ma` |
| Buyer | `nadia@souk.ma` |

With `DEMO_MODE=true`, the login page also offers one-click login for these accounts.

---

## Make targets

| Target | Action |
|---|---|
| `make install` | Install dependencies |
| `make db` | Migrate and seed |
| `make db-reset` | Delete, migrate, seed |
| `make db-shell` | Open SQLite |
| `make run` | Start the dev server |
| `make run-backend` | Start the server without reseeding |
| `make run-frontend` | Start the server and show the SSR frontend URL |
| `make run_DB` / `make run_frontend` | Case-sensitive aliases |
| `make test` | Full test suite |
| `make test-unit` | Vitest unit, integration, and security |
| `make test-e2e` | Playwright |
| `make test-security` | Security subset |
| `make coverage` | Coverage with thresholds |
| `make typecheck` | TypeScript |
| `make lint` | Biome |
| `make format` | Biome write |
| `make check` | Format check, lint, typecheck, full tests |
| `make build` | Production build |
| `make start` | Run the production build |
| `make podman-build` | Build the container |
| `make deploy` | Build and run the container |
| `make deploy-down` | Stop and remove the container |
| `make deploy-logs` | Follow logs |
| `make deploy-reset` | Reset the demo database in the container |
| `make backup` | Back up the SQLite database |
| `make restore FILE=...` | Restore a backup |
| `make audit` | Dependency audit |
| `make help` | List targets |

Because the frontend is server-rendered, `make run` starts both the backend and the frontend. `make run-frontend` starts the same server and prints the URL; there is no separate frontend process.

---

## Project structure

```
souk/
  docs/               API, testing, deployment, demo
  public/             CSS, client JS, images
  src/
    domain/           Money, fees, ledger, state machines
    services/         Effect services and use cases
    db/               Drizzle schema, migrations, repositories, seed
    lib/              Clock, crypto, email, files, logger, rate limit
    http/             API routes, middleware, SSR page handlers
    views/            Hono JSX layout and components
  tests/              Unit, integration, security, E2E
  data/               Local SQLite and uploads, gitignored
  Containerfile       Podman image
  Makefile
  PLAN.md             Binding master plan
  TASKS.md            Ordered backlog
  AGENTS.md           Agent workflow and ownership
```

---

## Documentation

- [PLAN.md](PLAN.md) — the binding product, money, architecture, security, and delivery plan.
- [TASKS.md](TASKS.md) — every task with owner, dependencies, acceptance criteria, and test gate.
- [AGENTS.md](AGENTS.md) — manager and sub-agent workflow.
- [docs/API.md](docs/API.md) — the HTTP contract.
- [docs/TESTING.md](docs/TESTING.md) — test strategy, security matrix, and coverage gates.
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Podman, volumes, backup, restore, production caveats.
- [docs/DEMO.md](docs/DEMO.md) — seeded data and the five-minute demo script.
- [CREDITS.md](CREDITS.md) — image sources and licenses.

---

## Security summary

- scrypt password hashing, opaque hashed sessions, session rotation.
- CSRF tokens and origin checks on every mutation.
- Strict authorization checks at the service layer, not only middleware.
- Effect Schema validation on every external input.
- Double-entry ledger with integer money and no negative user balances.
- Idempotency keys on money-moving actions.
- Rate limits on auth, offers, conversions, uploads, and demo controls.
- Magic-byte upload validation; private KYC documents; no SVG listing images.
- Strict CSP, security headers, escaped output, parameterized SQL.
- Demo-only controls hard-disabled when `DEMO_MODE=false`.
- Podman: non-root, read-only root filesystem, dropped capabilities, named volume.

---

## Deployment summary

```bash
cp .env.example .env
make deploy
```

Open `http://localhost:3000`. Data is stored in the Podman named volume `souk-data`.

The local demo container uses `DEMO_MODE=true`. Do not expose it publicly with demo mode enabled. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for backup, restore, SELinux, and production caveats.

---

## What is fake

- MAD balances are minted by a demo top-up.
- AM is a closed-loop demo token at 1 AM = 1 MAD.
- No card, bank, PSP, or real money is involved.
- KYC documents are fake.
- Emails go to a local outbox.

Every page shows a demo banner. The app must not be used for real transactions.

---

## Non-goals

Real payments, real KYC, crypto, P2P transfers, multi-currency, tax, multi-quantity listings, auto-accept, promotion pools, returns shipping, carrier APIs, SMTP, SMS, mobile apps, fraud scoring, analytics, and horizontal scaling.
