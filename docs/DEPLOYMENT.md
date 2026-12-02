# Souk — Podman Deployment

Target: Fedora, rootless Podman, local demo.  
No `podman-compose` is installed on this machine, so the Makefile uses plain `podman` commands.

This is a deployment of a fake-money demo, not a production payment system.

---

## 1. Environment facts

- Node 22.22.0 is available on the host for development.
- Podman 5.8.1 is installed.
- `podman-compose` and the Docker Compose provider are not installed.
- SQLite CLI 3.50.2 is available on the host.
- The app image includes the `sqlite3` CLI for backup and debugging.

---

## 2. Container design

- Multi-stage `Containerfile`.
- Build stage: Node 22 bookworm slim, native build tools for `better-sqlite3` if needed.
- Runtime stage: Node 22 bookworm slim plus `sqlite3`.
- Non-root user `souk`, UID/GID 10001.
- Working directory `/app`.
- Data directory `/app/data`, owned by `souk`.
- Port 3000.
- Read-only root filesystem.
- `/tmp` as tmpfs.
- `--cap-drop=ALL`.
- `--security-opt no-new-privileges`.
- Named volume `souk-data` mounted at `/app/data`.
- Health check on `/healthz`.
- Startup runs migrations, then seeds only when the database is empty and `DEMO_MODE=true`, then starts the server.

The image never contains `.env`, secrets, the host `data/` directory, tests, or screenshots.

---

## 3. Environment variables

| Variable | Demo default | Production | Purpose |
|---|---|---|---|
| `NODE_ENV` | `production` | `production` | Runtime mode |
| `PORT` | `3000` | `3000` | HTTP port |
| `BASE_URL` | `http://localhost:3000` | `https://...` | Canonical origin |
| `DATABASE_PATH` | `/app/data/souk.db` | `/app/data/souk.db` | SQLite file |
| `UPLOAD_DIR` | `/app/data/uploads` | `/app/data/uploads` | Uploads |
| `DEMO_MODE` | `true` | `false` | Demo accounts and controls |
| `SESSION_TTL_DAYS` | `7` | `7` | Session lifetime |
| `COOKIE_SECURE` | `false` | `true` | Secure cookie flag |
| `TRUST_PROXY` | `false` | `true` behind a proxy | Forwarded headers |
| `LOG_LEVEL` | `info` | `info` | Logging |
| `MAX_UPLOAD_MB` | `5` | `5` | Listing image limit |

`.env.example` contains these keys with safe placeholders. `.env` is gitignored and is passed at runtime with `--env-file`.

There is no application secret to configure: sessions and email tokens are opaque random values stored hashed. Do not add a secret unless a future feature needs one.

---

## 4. Build and run

### 4.1 First build

```bash
make podman-build
```

Equivalent:

```bash
podman build -t souk:local -f Containerfile .
```

### 4.2 Deploy

```bash
make deploy
```

Equivalent:

```bash
podman volume create souk-data
podman run -d \
  --name souk \
  --replace \
  -p 127.0.0.1:3000:3000 \
  -v souk-data:/app/data \
  --read-only \
  --tmpfs /tmp \
  --cap-drop=ALL \
  --security-opt no-new-privileges \
  --env-file .env \
  souk:local
```

The app is available at `http://localhost:3000`.

### 4.3 Logs

```bash
make deploy-logs
```

### 4.4 Stop and remove

```bash
make deploy-down
```

The named volume remains. Use `podman volume rm souk-data` to delete the demo data.

### 4.5 Reset the demo database

From the admin UI, or:

```bash
make deploy-reset
```

This runs the reset and seed script inside the container. The container must be running.

### 4.6 Health

```bash
podman healthcheck run souk
curl -fsS http://localhost:3000/healthz
curl -fsS http://localhost:3000/readyz
```

---

## 5. Data persistence

The named volume `souk-data` is mounted at `/app/data`. It survives container removal and recreation.

Verify:

1. Register a user or add fake MAD.
2. `make deploy-down`.
3. `make deploy` again.
4. The data is still present.

The host `data/` directory is used only by local development (`make run`, `make db`). It is never mounted into the container.

---

## 6. Backup and restore

### 6.1 Backup

```bash
make backup
```

Equivalent:

```bash
podman exec souk sqlite3 /app/data/souk.db ".backup '/app/data/backup.db'"
podman cp souk:/app/data/backup.db "./backup-$(date +%Y%m%d-%H%M%S).db"
podman exec souk rm -f /app/data/backup.db
```

The backup is a consistent SQLite database file.

### 6.2 Restore

```bash
make restore FILE=backup-20261202-120000.db
```

Equivalent:

```bash
make deploy-down
podman volume create souk-data
podman run --rm -v souk-data:/app/data -v "$PWD:/backup:Z" \
  --entrypoint sh souk:local \
  -c "cp /backup/backup-20261202-120000.db /app/data/souk.db && chown 10001:10001 /app/data/souk.db"
make deploy
```

Restore while the container is stopped. Do not copy a database file over a live SQLite connection.

---

## 7. SELinux and bind mounts

The default deployment uses a named volume, which avoids SELinux and rootless ownership problems.

If you prefer a bind mount for easy inspection:

```bash
mkdir -p data
podman unshare chown -R 10001:10001 data
podman run -d \
  --name souk \
  -p 127.0.0.1:3000:3000 \
  -v "$PWD/data:/app/data:Z" \
  ...
```

The `:Z` flag relabels the directory for the container. The `podman unshare chown` maps the host directory to the container user inside the rootless user namespace. Without both, the non-root app user may not be able to write.

Do not use `:z` with a directory shared by multiple containers. Use a dedicated directory.

---

## 8. Container E2E

The tester runs Playwright against the container:

```bash
make deploy
BASE_URL=http://localhost:3000 make test-e2e
```

The E2E suite uses a fresh seeded database. It must not depend on the host development database.

Container E2E must cover:

- Health and readiness.
- Login and one-click demo login.
- Top-up, buy AM, and sell AM.
- Listing creation and images.
- Offer, counter, accept, ship, confirm, review.
- Buy Now.
- Cancel and no-ship.
- Dispute refund, release, and split.
- Reset and time travel.
- Data persistence across a container restart.

---

## 9. Production caveats

This container is for a local demo. Before any real deployment:

1. Set `DEMO_MODE=false`.
2. Set `NODE_ENV=production`.
3. Set `COOKIE_SECURE=true` and serve over HTTPS.
4. Set `TRUST_PROXY=true` behind a trusted reverse proxy.
5. Remove seeded demo accounts.
6. Replace fake money and fake KYC with licensed providers.
7. Obtain legal, PSP, consumer-protection, and data-protection approvals.
8. Replace SQLite with a managed database and a migration release step.
9. Move uploads to object storage with signed URLs and image processing.
10. Add monitoring, alerting, backups with tested restores, and a security review.
11. Run the app as a single instance; SQLite is not horizontally scalable.
12. Do not expose the demo admin credentials or the outbox publicly.

The app is not a payment processor, escrow agent, bank, or money transmitter. The demo does not create any real financial obligation.

---

## 10. Troubleshooting

### Port already in use

```bash
podman ps
podman rm -f souk
```

Change the host port in `make deploy` if 3000 is occupied.

### Permission denied on the data directory

Use the named volume, or follow the SELinux/bind-mount steps in §7. Check the container user:

```bash
podman exec souk id
```

### Database locked

SQLite allows one writer. Do not run multiple app containers against the same file. For local development, stop the dev server before running the container against the same data.

### Playwright browsers missing

```bash
npx playwright install chromium
```

On Fedora, OS dependencies may require:

```bash
sudo npx playwright install-deps chromium
```

### Container starts but the app is not ready

Check logs:

```bash
make deploy-logs
```

Check that migrations ran and that `/app/data` is writable.

### Demo login or reset returns 404

`DEMO_MODE` is false. Set it to true only for the local demo and restart the container.

### Outbox links do not work

The outbox stores links with `BASE_URL`. Set `BASE_URL` to the URL you actually use, then regenerate the email or reset the demo.

---

## 11. Make targets

| Target | Action |
|---|---|
| `make podman-build` | Build `souk:local` |
| `make deploy` | Build, create the volume, run the container |
| `make deploy-down` | Stop and remove the container |
| `make deploy-logs` | Follow logs |
| `make deploy-reset` | Reset and reseed inside the container |
| `make backup` | Create a SQLite backup on the host |
| `make restore FILE=...` | Restore a backup |
| `make test-e2e` | Run Playwright against the configured base URL |
| `make audit` | Dependency audit |
