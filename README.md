# IncidentDeck

Local-first incident management for a small engineering team. IncidentDeck ingests operational events, evaluates threshold-based alert rules, creates and tracks incidents through an enforced response lifecycle, and preserves an append-only audit history — without any cloud dependency or paid service.

![CI](https://github.com/mohamedatr1/incidentdeck/actions/workflows/ci.yml/badge.svg)
![Status](https://img.shields.io/badge/status-local%20production--minded-1f6f4a)
![Node](https://img.shields.io/badge/node-%E2%89%A522-3c873a)
![Storage](https://img.shields.io/badge/storage-SQLite-0f6b6b)

## Screens

| Overview | Sign-in |
| --- | --- |
| ![IncidentDeck overview](docs/screenshots/overview.png) | ![IncidentDeck sign-in](docs/screenshots/login.png) |

| Incident queue | Incident detail |
| --- | --- |
| ![Incident queue](docs/screenshots/incidents.png) | ![Incident detail](docs/screenshots/incident-detail.png) |

Screenshots are regenerated against a seeded temporary database by `npm run test:ui -- --screenshots` — never hand-staged.

## What is implemented

- **Event ingestion** — authenticated JSON API with strict validation, scoped API keys with per-minute quotas, per-key idempotency namespaces, payload limits, rate limits and future-timestamp bounds. Event text is indexed by FTS5 trigram for substring search; list endpoints support opt-in cursor pagination.
- **Alert rules** — service/glob, severity, event-type and environment conditions; threshold within a rolling window; cooldown; enable/disable; archive and restore; dry-run testing; optional per-rule automatic-reopen window overriding the global setting.
- **Rule engine** — deterministic, clock-injected evaluation on every accepted event plus a background sweep. Cooldowns are per rule + service + environment and require new evidence before re-firing.
- **Incident lifecycle** — enforced `OPEN → ACKNOWLEDGED → RESOLVED` state machine, optimistic concurrency, automatic reopening within a configurable window, active-incident deduplication and complete activity timelines.
- **Audit** — append-only incident activity and a global administrative/security audit log protected by database triggers.
- **Operations UI** — warm "signal paper" workspace with an ink navigation rail and burnt-amber accent: overview, incident queue, incident detail, event explorer, rules, services, audit history and settings. Inter/JetBrains Mono bundled locally, tabular figures, flat hairline surfaces, and full keyboard/focus support. Real API data, pagination, search, filters, loading/error/empty states, confirmations and responsive layouts.
- **Security** — Argon2id passwords, optional TOTP MFA with single-use backup codes (secrets encrypted at rest with `MFA_ENCRYPTION_KEY`), optional generic OIDC SSO, hashed opaque sessions, HTTP-only/SameSite cookies, CSRF tokens, origin checks, RBAC, database-backed rate limits, scoped/quota'd API keys, parameterized SQL, Helmet headers and safe error envelopes.
- **Operations** — health endpoint, public status page (`/status`, names/counts only), checksummed migrations, graceful shutdown, structured logs, startup configuration validation, atomic demo seeding, event simulator, integrity-checked backup, guarded restore, and retention pruning of unlinked events (`npm run prune`).
- **Verification** — 109 automated tests across domain, services, HTTP, security, concurrency, persistence and the scale/security tranche; a reproducible 18-assertion API end-to-end scenario that restarts the server and tests reopening; a 38-assertion browser E2E (with `--visual`) driving the real UI including Settings administration and MFA; and local load smokes (burst + sustained). CI (`.github/workflows/ci.yml`) runs the same gates.

## Quick start

Requirements: **Node.js 22 or newer** (verified on Node 24.14.1), npm, and no database server.

```bash
npm ci
npm run setup
npm run dev
```

`npm run setup`:

1. creates `.env` with generated seed credentials and an ingestion API key (never committed);
2. applies migrations;
3. seeds an admin, a responder and demo operational data.

It prints the credentials exactly once. Open **http://localhost:5173** and sign in with the admin email.

> The API runs on `http://127.0.0.1:4000`; Vite proxies `/api` during development. Both must be running (`npm run dev` does this).

### Already have a database?

`npm run setup` is safe to rerun: it will not overwrite an existing `.env` secret or reset existing users. To intentionally rebuild demo data, **stop the server**, delete the SQLite files, and run `npm run seed`:

```bash
# PowerShell
Remove-Item data/incidentdeck.db* -Force
npm run seed

# macOS / Linux
rm -f data/incidentdeck.db data/incidentdeck.db-wal data/incidentdeck.db-shm
npm run seed
```

Set `SEED_DEMO_DATA=false` in `.env` before seeding for an empty local instance. Users are still created.

## Production-style run (single machine)

```bash
npm run build
NODE_ENV=production COOKIE_SECURE=true PORT=4000 npm start
```

This serves the built SPA from the API process. Because `COOKIE_SECURE=true`, browsers only send the session cookie over HTTPS. **Put a TLS-terminating reverse proxy in front of IncidentDeck or use HTTPS locally.** For a local-only production build without TLS, use:

```bash
NODE_ENV=development SERVE_STATIC=true COOKIE_SECURE=false PORT=4000 npm start
```

This is acceptable for a trusted local machine but is not a substitute for TLS on a network. A reverse proxy must preserve the external `Host` header (and should set `TRUST_PROXY=true` only when its forwarded-for headers are trustworthy), because browser writes are checked against that host.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run setup` | Create `.env` secrets, migrate, seed users/demo data |
| `npm run dev` | API (`tsx watch`) + Vite dev server |
| `npm run build` | Type-check/compile server and build frontend |
| `npm start` | Run compiled server (`dist/server/server.js`) |
| `npm run migrate` | Apply pending migrations explicitly |
| `npm run seed` | Seed users and optional demo data |
| `npm run simulate -- --count=20` | Send realistic events through the public ingestion API |
| `npm run simulate -- --scenario=incident` | Send an incident-triggering burst |
| `npm run backup` | Integrity-checked SQLite snapshot in `./backups` |
| `npm run prune -- --days=90 [--apply]` | Retention: report/delete unlinked events older than N days (dry run without `--apply`) |
| `npm run backup -- --encrypt` | AES-256-GCM encrypted backup (needs `BACKUP_ENCRYPTION_KEY`); restore auto-decrypts `.enc` files |
| `npm run scheduler [-- --once]` | Periodic backup + prune cycle with backup rotation (`BACKUP_INTERVAL_HOURS`, `BACKUP_RETENTION_COUNT`, `RETENTION_DAYS`) |
| `npm run rekey-db -- --to=<encrypted\|plain> <src> <dst>` | Convert a database to/from SQLCipher encryption (`DATABASE_ENCRYPTION_KEY` required) |
| `npm run restore -- <file> --yes` | Stop-the-world restore with automatic safety backup |
| `npm test` | Vitest suite (76 tests) |
| `npm run test:e2e` | Real server E2E including restart and reopen |
| `npm run test:ui` | Browser E2E against the production build (add `-- --screenshots` to regenerate `docs/screenshots/`, `-- --visual` for pixel baselines) |
| `npm run test:load` | Local load smoke: 600-event burst ingestion + timed reads (not a benchmark) |
| `npm run typecheck` | TypeScript checks for server and web |
| `npm run bundle` | Generate `all_project.md` with all source/docs (no caches/secrets) |

### Project bundle

Generate a single navigable Markdown file containing the source, tests, configuration and docs:

```bash
npm run bundle
# → all_project.md (source + docs, package-lock included)

npm run bundle -- --no-lock
# → smaller bundle without package-lock.json

npm run bundle -- --out=incidentdeck-snapshot.md
```

The bundler excludes `.git`, `node_modules`, `dist`, `web/dist`, `data`, `backups`, coverage/test caches, logs, databases, binaries, the generated output itself and all `.env*` files except the safe `.env.example`. The inclusion/exclusion summary is written into the bundle. Customize the root or size cap with `--root=...` and `--max-bytes=...`.

## Configuration

Copy `.env.example` or let `npm run setup` create `.env`. Configuration is validated at startup; invalid values stop the process with a clear message.

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, `production` |
| `HOST` / `PORT` | `127.0.0.1` / `4000` | Bind address |
| `DATABASE_PATH` | `./data/incidentdeck.db` | SQLite file; parent directory must be writable |
| `LOG_LEVEL` | `info` | pino level; `silent` for tests |
| `LOG_PRETTY` | dev `true`, prod `false` | Human-readable pino output; JSON in production |
| `RULE_EVAL_INTERVAL_MS` | `5000` | Background evaluation interval (min 1000) |
| `INGEST_RATE_LIMIT` | `600` | Event ingestion requests per IP per minute |
| `LOGIN_RATE_LIMIT` | `10` | Failed login attempts per IP per 15 minutes |
| `SESSION_TTL_HOURS` | `12` | Server-side session lifetime |
| `COOKIE_SECURE` | production only | Required `true` in production |
| `TRUST_PROXY` | `false` | Enable only behind a trusted proxy |
| `JSON_LIMIT_KB` | `64` | Global JSON body limit |
| `AUTO_MIGRATE` | `true` | Apply migrations at startup |
| `SERVE_STATIC` | production only | Serve `web/dist` from the API |
| `WEB_DIST_PATH` | `./web/dist` | Built frontend location |
| `SEED_ADMIN_PASSWORD` | generated | Seed only; stored in `.env` |
| `SEED_RESPONDER_PASSWORD` | generated | Seed only; stored in `.env` |
| `SEED_API_KEY` | generated | Ingestion key; only its hash is stored |

Secrets live in `.env`, which is git-ignored. The API never returns password hashes, session tokens or plaintext API keys.

## API in 30 seconds

```bash
# login, save cookie + CSRF token with your HTTP client
curl -c cookies.txt -X POST http://127.0.0.1:4000/api/auth/login \
  -H "content-type: application/json" \
  -d '{"email":"admin@incidentdeck.local","password":"<from .env>"}'

# ingest an event with the seeded API key
curl -X POST http://127.0.0.1:4000/api/events \
  -H "content-type: application/json" \
  -H "x-api-key: <SEED_API_KEY>" \
  -d '{
    "service": "checkout-api",
    "eventType": "http.request.failed",
    "severity": "error",
    "message": "Checkout returned 503",
    "idempotencyKey": "manual-demo-0001",
    "metadata": {"status": 503}
  }'

# list incidents (session cookie required)
curl -b cookies.txt http://127.0.0.1:4000/api/incidents?status=open
```

Full endpoint documentation: [`docs/api.md`](docs/api.md).

## Event simulator

The simulator uses the public ingestion endpoint, so it exercises auth, validation, rate limits, persistence and rule evaluation:

```bash
npm run simulate -- --count=30 --interval=400
npm run simulate -- --scenario=incident
npm run simulate -- --count=0        # continuous; Ctrl+C to stop
```

It reads `SEED_API_KEY` from `.env`, or accepts `--api-key=idk_...`.

## Tests actually executed

Final verification on Windows, Node 24.14.1:

```
npm run typecheck   → passed (server + web)
npm test            → 12 files, 109 tests passed
npm run test:e2e    → E2E PASS — 18 assertions passed (API lifecycle, restart, reopen)
npm run build       → server compile + Vite production build passed
npm run test:ui -- --visual
                    → UI E2E PASS — 43 assertions passed (real browser: sign-in,
                      acknowledge → note → resolve, drawer, rule test + archive/
                      restore, all sections, Settings key create/prove/revoke +
                      add member + disable/enable + password rotation, public
                      status page, MFA enrol → backup-code sign-in → regenerate
                      → disable, sign-out guard, mobile viewport, zero console
                      errors, 8 visual baselines within 2% pixel budget)
npm run test:load   → LOAD SMOKE PASS — 600 events in ~3.1s (194/s, 0 failures);
                      --duration=10 sustained: 3,484 events, p95 111 ms
npm audit           → 0 vulnerabilities
```

The E2E starts a real server, creates a service and rule, ingests events, creates an incident, acknowledges, assigns, notes, resolves, verifies audit history, restarts the process against the same database, verifies persistence, then sends another burst and verifies automatic reopening of the same incident.

Testing details and the coverage matrix: [`docs/testing.md`](docs/testing.md).

## Backup and restore

```bash
npm run backup
# → backups/incidentdeck-<timestamp>.db (integrity-checked)

npm run restore -- backups/incidentdeck-<timestamp>.db --yes
```

Stop the server before restoring. Restore verifies the backup, backs up the current database to `backups/pre-restore-*.db`, swaps the file and re-checks integrity. SQLite WAL/SHM sidecars are handled.

Do not copy only the `.db` file while the server is running; use the backup command so WAL contents are captured.

## Architecture at a glance

```
React 19 + Vite
      │  same-origin /api
      ▼
Express 5 HTTP layer  ── middleware: origin, JSON limits, auth, CSRF, rate limits, errors
      ▼
Service layer         ── events, rules, incidents, auth, services, settings, audit, overview
      ▼
Repositories + domain ── parameterized SQL, pure state machine, deterministic rule evaluation
      ▼
SQLite (WAL)           ── migrations, indexes, partial unique constraints, append-only triggers
      ▲
Background worker     ── evaluates enabled rules every 5s
```

Key documents:

- [`docs/architecture.md`](docs/architecture.md) — decisions, flows, concurrency, performance.
- [`docs/database.md`](docs/database.md) — schema, invariants, indexes, triggers.
- [`docs/api.md`](docs/api.md) — endpoints, roles, examples, errors.
- [`docs/threat-model.md`](docs/threat-model.md) — assets, boundaries, threats, residual risk.
- [`docs/testing.md`](docs/testing.md) — test matrix and actual results.
- [`docs/engineering-report.md`](docs/engineering-report.md) — implementation report, defects, limitations.
- [`PROJECT_SUMMARY.md`](PROJECT_SUMMARY.md) — how the project was planned, built, reviewed and verified.

## Project layout

```
server/src
  app.ts, server.ts, worker.ts, config.ts, logger.ts, errors.ts
  domain/           pure rule evaluation and incident state machine
  db/               connection, migrations, repositories, seed
  services/         business logic and the rule engine
  http/             routes, middleware, error handling
  validation/       Zod request schemas
  tests/            Vitest suites
web/src
  pages/            eight product screens + login
  components/       layout, tables, timeline, modal, drawer, chart, UI primitives
  context/          auth and toast providers
  lib/              API client, formatting, hooks
scripts/            setup, migrate, seed, simulate, backup, restore, e2e
docs/               architecture, database, API, threat model, testing, report
```

## Security summary

- Argon2id password hashing; no passwords in logs or responses.
- Opaque 256-bit session tokens, SHA-256 hashed at rest; HTTP-only, SameSite=Strict, Secure-configurable cookies; 12-hour expiry.
- Per-session CSRF tokens required on session mutations; strict Origin matching when browsers send `Origin`.
- API keys are 192-bit secrets, hashed at rest, revocable, shown once.
- Rate limits on login and ingestion; 64 KiB body limit; 8 KiB metadata limit.
- Strict Zod schemas reject unknown/mass-assignment fields.
- Parameterized SQL throughout; soft-deleted rules; append-only triggers on audit tables.
- Generic error envelopes with request IDs; stack traces stay in server logs.
- RBAC: admin / responder / viewer. Viewer is read-only, including event ingestion through a session.

See [`docs/threat-model.md`](docs/threat-model.md) for what is **not** covered.

## Known limitations (summary)

Single-host only (multiple processes sharing one SQLite file are supported: DB-backed rate limits and a leader-elected worker). Host-based multi-tenancy is available via `TENANTS=host=path,...` (database per tenant, routed by Host header). The live database can be encrypted at rest with SQLCipher (`DATABASE_ENCRYPTION_KEY`, convert with `npm run rekey-db`); event metadata can also be encrypted. SSO is generic OIDC plus TOTP MFA; paging formats cover generic webhooks, PagerDuty, and Slack. TLS can be terminated by the app (`TLS_CERT_PATH`/`TLS_KEY_PATH`) or, preferably, a reverse proxy. Background evaluation is eventually consistent (~5s) though ingestion evaluates synchronously. Event search uses an FTS5 trigram index; cursor pagination is available opt-in on list endpoints alongside offset pagination. Details are documented in the report and threat model.

## License

MIT. See [`LICENSE`](LICENSE).
