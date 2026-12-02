SHELL := /bin/bash
NPM := npm
PODMAN := podman
IMAGE := souk:local
CONTAINER := souk
VOLUME := souk-data
PORT := 3000

.DEFAULT_GOAL := help

.PHONY: help install db db-reset db-shell run run-backend run-frontend run_DB run_frontend test test-unit test-e2e test-security coverage typecheck lint format check build start podman-build deploy deploy-down deploy-logs deploy-reset backup restore audit

help:
	@echo "Souk — make targets"
	@echo ""
	@echo "  install       Install dependencies"
	@echo "  db            Migrate and seed the local database"
	@echo "  db-reset      Delete, migrate, and seed the local database"
	@echo "  db-shell      Open the local SQLite database"
	@echo "  run           Start the dev server (backend + SSR frontend)"
	@echo "  run-backend   Start the dev server without reseeding"
	@echo "  run-frontend  Start the dev server and show the SSR URL"
	@echo "  run_DB        Alias for db"
	@echo "  run_frontend  Alias for run-frontend"
	@echo "  test          Full test suite (Vitest + Playwright)"
	@echo "  test-unit     Vitest unit, integration, and security tests"
	@echo "  test-e2e      Playwright browser tests"
	@echo "  test-security Security test subset"
	@echo "  coverage      Coverage report with thresholds"
	@echo "  typecheck     TypeScript check"
	@echo "  lint          Biome format and lint check"
	@echo "  format        Biome format and lint write"
	@echo "  check         CI gate: lint, typecheck, unit, E2E"
	@echo "  build         Production build"
	@echo "  start         Run the production build"
	@echo "  podman-build  Build the Podman image"
	@echo "  deploy        Build and run the Podman container"
	@echo "  deploy-down   Stop and remove the container"
	@echo "  deploy-logs   Follow container logs"
	@echo "  deploy-reset  Reset and reseed the container database"
	@echo "  backup        Back up the container SQLite database"
	@echo "  restore       Restore a backup: make restore FILE=backup.db"
	@echo "  audit         Dependency audit"

install:
	$(NPM) install

db:
	@test -f src/db/migrate.ts || { echo "Database scripts arrive in M1. Nothing to do yet."; exit 1; }
	$(NPM) run db:migrate
	$(NPM) run db:seed

db-reset:
	@test -f src/db/reset.ts || { echo "Database reset arrives in M1. Nothing to do yet."; exit 1; }
	$(NPM) run db:reset

db-shell:
	@test -f data/souk.db || { echo "No local database yet. Run make db first."; exit 1; }
	sqlite3 data/souk.db

run:
	$(NPM) run dev

run-backend:
	$(NPM) run dev

run-frontend:
	@echo "The SSR frontend is served by the app at http://localhost:$(PORT)"
	$(NPM) run dev

run_DB:
	$(MAKE) db

run_frontend:
	$(MAKE) run-frontend

test:
	$(NPM) run test

test-unit:
	$(NPM) run test:unit

test-e2e:
	$(NPM) run test:e2e

test-security:
	$(NPM) run test:security

coverage:
	$(NPM) run coverage

typecheck:
	$(NPM) run typecheck

lint:
	$(NPM) run lint

format:
	$(NPM) run format

check:
	$(NPM) run check

build:
	$(NPM) run build

start:
	$(NPM) start

podman-build:
	@test -f Containerfile || { echo "Containerfile arrives in M12. Nothing to build yet."; exit 1; }
	$(PODMAN) build -t $(IMAGE) -f Containerfile .

deploy: podman-build
	@test -f .env || { echo "Missing .env. Copy .env.example to .env first."; exit 1; }
	$(PODMAN) volume create $(VOLUME) >/dev/null 2>&1 || true
	$(PODMAN) run -d \
		--name $(CONTAINER) \
		--replace \
		-p 127.0.0.1:$(PORT):$(PORT) \
		-v $(VOLUME):/app/data \
		--read-only \
		--tmpfs /tmp \
		--cap-drop=ALL \
		--security-opt no-new-privileges \
		--env-file .env \
		$(IMAGE)

deploy-down:
	$(PODMAN) rm -f $(CONTAINER)

deploy-logs:
	$(PODMAN) logs -f $(CONTAINER)

deploy-reset:
	$(PODMAN) exec $(CONTAINER) node dist/db/reset.js --seed

backup:
	$(PODMAN) exec $(CONTAINER) sh -c "sqlite3 /app/data/souk.db \".backup '/app/data/backup.db'\""
	$(PODMAN) cp $(CONTAINER):/app/data/backup.db ./backup-$$(date +%Y%m%d-%H%M%S).db
	$(PODMAN) exec $(CONTAINER) rm -f /app/data/backup.db

restore:
	@test -n "$(FILE)" || { echo "Usage: make restore FILE=backup.db"; exit 1; }
	@test -f "$(FILE)" || { echo "Backup file not found: $(FILE)"; exit 1; }
	$(MAKE) deploy-down
	$(PODMAN) volume create $(VOLUME) >/dev/null 2>&1 || true
	$(PODMAN) run --rm \
		-v $(VOLUME):/app/data \
		-v "$$(pwd):/backup:Z" \
		--entrypoint sh \
		$(IMAGE) \
		-c "cp /backup/$(FILE) /app/data/souk.db && chown 10001:10001 /app/data/souk.db"
	$(MAKE) deploy

audit:
	$(NPM) run audit
