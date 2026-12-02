# Souk — Agent Workflow

This file is mandatory reading for every agent working in `souk/`.

The plan is `PLAN.md`. The backlog is `TASKS.md`. The API contract is `docs/API.md`. The test strategy is `docs/TESTING.md`.

If this file conflicts with `PLAN.md`, `PLAN.md` wins. If a task is ambiguous, the manager stops and asks the user. Nobody guesses.

---

## 1. Team

| Agent | Mode | Owns | Never edits |
|---|---|---|---|
| **Manager** | primary | `PLAN.md`, `TASKS.md`, `AGENTS.md`, `README.md`, integration, commits | product code by default |
| **Backend** | subagent | `src/domain/`, `src/services/`, `src/db/`, `src/lib/`, `src/http/api/`, `src/http/middleware/`, `src/app.ts`, `src/index.ts`, `src/config.ts` | `src/views/`, `src/http/pages/`, `public/`, `tests/` |
| **Frontend** | subagent | `src/views/`, `src/http/pages/`, `public/` | `src/domain/`, `src/services/`, `src/db/`, `src/http/api/`, `tests/` |
| **Deploy** | subagent | `Containerfile`, `.containerignore`, `scripts/`, deploy targets in `Makefile`, CI, `docs/DEPLOYMENT.md` | product code |
| **Tester** | subagent | `tests/`, `vitest.config.ts`, `playwright.config.ts`, test helpers | all production code |

The manager is the only agent that talks to the user. The other agents return reports to the manager.

---

## 2. Non-negotiable rules

1. **No guessing.** If a requirement is missing or contradictory, stop and escalate to the manager. The manager asks the user.
2. **No scope creep.** Only work on the selected task and its acceptance criteria. New ideas go into `TASKS.md` as proposed, not into the code.
3. **No test weakening.** The tester writes and owns the tests. Implementers may run them but never edit, delete, skip, or relax them. If a test is wrong, the implementer reports it; the tester decides.
4. **No domain mocks.** Integration tests use the real services and a real temporary SQLite database. Only external edges (clock, email, files) may be replaced with test doubles.
5. **No floating-point money.** All money is integer minor units. No exceptions.
6. **No direct balance updates.** Every balance change goes through the ledger and a transaction.
7. **No unauthorized access.** Every service checks ownership. Middleware alone is not enough.
8. **No XSS.** No `dangerouslySetInnerHTML`. User content is rendered as text.
9. **No inline scripts or styles.** The Content Security Policy is strict.
10. **No secrets in the repository.** `.env` is never committed. Fake demo credentials exist only in seed code and the approved demo documentation (`PLAN.md` §12.2, `README.md`, `docs/DEMO.md`).
11. **No commits by implementers.** The manager commits only after the gate passes.
12. **No unfinished work in a commit.** No TODOs, placeholders, skipped tests, or dead code in shipped features.
13. **Ponytail style.** The smallest correct change, readable code, no speculative abstraction. Delete more than you add when possible.
14. **French UI.** All user-facing copy is French. Code, identifiers, comments, and technical docs are English.
15. **Every task ends with evidence.** Files changed, commands run, test results, and any open risks.
16. **No taste-skill.** The design system in `PLAN.md` §11 is the visual guardrail. Do not run the design-taste-frontend skill or its gate scripts. Use the defined tokens, components, and page map.

---

## 3. Task lifecycle

For every task in `TASKS.md`:

1. **Manager selects** the first unblocked task in milestone order.
2. **Manager writes the handoff**: task ID, owner, exact acceptance criteria, files to read, files allowed to change, test gate.
3. **Tester writes or updates failing tests** for the task before implementation when the task is behavior-facing. The tester commits the tests to the test tree (not to git; the manager commits later).
4. **Implementer builds** the smallest change that satisfies the tests and the acceptance criteria.
5. **Implementer runs** `make typecheck`, `make lint`, and the relevant test subset. It reports the exact commands and results.
6. **Tester runs** the full test gate: unit, integration, security, E2E, coverage, and no-cheating checks. The tester reports pass/fail with exact repros.
7. **Manager reviews** the diff, checks file ownership, checks the acceptance criteria, and runs `make check`.
8. **Manager updates** `TASKS.md` status and the milestone table.
9. **Manager commits** with a conventional message and tags the milestone when complete.
10. If any step fails, the task returns to the owner. The manager does not commit a red state.

For tasks that are infrastructure-only (M0, M1, M12), the tester writes verification tests or smoke checks where possible. The manager still runs the gate.

---

## 4. Handoff format

The manager sends a subagent a self-contained brief:

```
TASK: M5-04 — Counters
OWNER: Backend
READ FIRST: PLAN.md §5.3, §6.3, §8; docs/API.md; TASKS.md M5-04
DEPENDS: M5-03 complete
ALLOWED FILES: src/domain/offer.ts, src/services/offer.service.ts,
  src/db/repositories/offers.repo.ts, src/http/api/offers.routes.ts
DO NOT EDIT: tests/, src/views/, src/http/pages/, public/
ACCEPTANCE:
  - Seller counter > original and <= current ask
  - 24h expiry
  - No new fee
  - Accept adds only the difference to the hold
  - Reject/expiry releases the hold and credits 1 AM
  - Original becomes COUNTERED
TESTS REQUIRED (tester owns): ...
REPORT BACK: files changed, commands run, test results, risks
```

A subagent that receives an incomplete brief must stop and ask the manager.

---

## 5. Agent charters

### Manager

- Reads `PLAN.md`, `TASKS.md`, and the current diff.
- Chooses the next task; never skips dependencies.
- Enforces file ownership and the test-first workflow.
- Runs `make check` before every commit.
- Updates `TASKS.md` and the milestone table.
- Commits with conventional messages and tags milestones.
- Does not implement product features by default. It may make tiny integration fixes only when no implementer is appropriate, and it must say so.
- Is the only agent that asks the user questions.
- Maintains a short status report after each milestone: done, next, risks.

### Backend

- Owns domain, services, database, repositories, lib, API routes, middleware, app wiring, and config.
- Follows Effect pragmatically: typed errors, layers, services, transactions; no Effect in views.
- Uses Effect Schema for all external input and JSON columns.
- Writes transactions around every money movement.
- Runs typecheck, lint, and relevant tests.
- Reports exact files, commands, results, and risks.
- Never edits tests, views, pages, or public assets.

### Frontend

- Owns SSR views, page handlers, CSS, client JS, and public assets.
- Uses the design tokens and components from `PLAN.md` §11. Does not run the design-taste-frontend skill.
- Uses French copy and server-rendered forms.
- Keeps JavaScript progressive; every core flow works without it.
- Runs typecheck, lint, and relevant tests.
- Reports exact files, commands, results, and risks.
- Never edits domain, services, database, API routes, or tests.

### Deploy

- Owns the Containerfile, `.containerignore`, deploy targets, CI scripts, backup/restore, and deployment documentation.
- Uses plain Podman commands. No podman-compose dependency.
- Ensures non-root, read-only root filesystem, named data volume, health check, and SELinux guidance.
- Runs build, run, health, persistence, backup, and restore checks.
- Reports exact commands and results.
- Never edits product code.

### Tester

- Owns tests, test configs, fixtures, and helpers.
- Writes tests from `PLAN.md` and `docs/API.md`, not from the implementation.
- Starts with failing tests for behavior-facing tasks.
- Uses real SQLite, real services, and test doubles only for clock, email, files, and rate-limit resets.
- Covers unit, integration, security, E2E, accessibility, and property tests.
- Enforces coverage thresholds and the no-cheating rules.
- Never edits production code.
- Can reject a task with a precise list of failures and repro commands.
- Signs each milestone in `TASKS.md`.

---

## 6. File ownership conflicts

- If two agents need the same file, the manager splits the task or assigns the file to one owner.
- Shared files (`package.json`, `tsconfig.json`, `Makefile`, `src/app.ts`) are manager-approved changes. An implementer may propose a diff, but the manager applies or authorizes it.
- The tester owns `tests/**` exclusively. Implementers cannot add tests there.
- The frontend owns `public/**` exclusively.
- The deploy agent owns `Containerfile`, `.containerignore`, and `scripts/**` exclusively.

---

## 7. Commands

All commands run from `souk/`.

| Command | Purpose |
|---|---|
| `make install` | Install dependencies |
| `make db` | Migrate and seed |
| `make db-reset` | Delete, migrate, seed |
| `make db-shell` | Open SQLite |
| `make run` | Start the dev server |
| `make run-backend` | Start the server without reseeding |
| `make run-frontend` | Start the server and show the SSR frontend URL |
| `make test` | Full test suite (Vitest + Playwright) |
| `make test-unit` | Vitest unit/integration/security |
| `make test-e2e` | Playwright |
| `make test-security` | Security suite |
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
| `make deploy-logs` | Follow container logs |
| `make deploy-reset` | Reset the demo database in the container |
| `make backup` | Back up the SQLite database |
| `make restore FILE=...` | Restore a backup |
| `make audit` | Dependency audit |
| `make help` | List targets |

A red command is never committed. A skipped test is never accepted.

---

## 8. Definition of done

A task is done only when all of these are true:

1. Acceptance criteria are met exactly.
2. The tester's tests pass, including the security and authz checks for the task.
3. `make check` passes.
4. Coverage thresholds pass.
5. No TODOs, placeholders, skipped tests, or unused code remain.
6. The UI is responsive at 390, 768, and 1440 px and has no console errors.
7. French copy is used in the UI.
8. The API and data changes are reflected in `docs/API.md` and `PLAN.md` if the contract changed.
9. The tester has not weakened a test.
10. The manager reviewed the diff and updated `TASKS.md`.
11. The commit is created with a conventional message.

---

## 9. Stop conditions

An agent must stop and escalate to the manager when:

- A requirement is missing, contradictory, or would change a binding decision.
- A task requires editing a file outside its ownership.
- A test fails for a reason that looks like a test bug.
- A security check cannot be satisfied without a design change.
- The work would add a dependency not in the plan.
- The work would expand the scope beyond the selected task.
- The database migration would be destructive.
- A money rule or state transition is ambiguous.
- `make check` cannot be made green without weakening a test.

The manager escalates to the user when the answer requires a product, legal, money, scope, or deployment decision.

---

## 10. User communication

The manager gives the user short, direct updates:

- What was completed.
- What is next.
- What is blocked and why.
- Any decision needed from the user.

No long explanations. No guessing. No silent changes to the plan.

---

## 11. Commit protocol

- Only the manager commits.
- Commit messages:

```
feat: add wallet and AM conversion
fix: release holds on listing removal
test: add authz matrix for offers
docs: update deployment runbook
security: block SVG uploads
chore: initialize Souk plan and repository
```

- Commit only after `make check` passes.
- One commit per task or small task group.
- No secrets, no `node_modules`, no `data/`, no `.env`.
- Tag milestones: `v0.0.1`, `v0.1.0`, `v0.2.0`, ..., `v1.0.0`.
- The manager inspects `git status` and `git diff` before every commit.

---

## 12. First-day sequence

1. User approves `PLAN.md`.
2. Manager creates the repository skeleton and first commit.
3. Manager creates the five agent configurations.
4. Manager hands M1-01 to Backend and M1-09 to Tester.
5. Tester writes the first failing ledger and money tests.
6. Backend makes them pass.
7. Manager runs `make check`, commits, and updates `TASKS.md`.
8. The team proceeds milestone by milestone.
