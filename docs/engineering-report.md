# Engineering report — IncidentDeck

Date: 2026-11-30
Version: 1.0.0
Runtime verified: Node.js 24.14.1 on Windows, npm 11.11.0

## 1. Executive summary

IncidentDeck was built from an empty repository into a working local-first incident management application. It includes a strict TypeScript backend, SQLite schema/migrations, an authenticated event API, a deterministic threshold/cooldown rule engine, an enforced incident state machine with reopening and optimistic concurrency, append-only activity/audit records, and a complete React operations interface backed by real API data.

The application installs and builds, migrates and seeds, starts, ingests events, creates incidents from rules, supports the full response lifecycle, preserves data across restart, and reopens incidents on a qualifying burst. Automated verification executed in this environment: **76 Vitest tests passed**, **18 end-to-end assertions passed**, and server/web production builds passed. A temporary-database backup/restore cycle was also executed and passed.

## 2. Delivered features

### Event ingestion
- `POST /api/events` with session or `X-API-Key` authentication.
- Strict Zod validation, 64 KiB body limit, 8 KiB metadata cap, 5-minute future bound, UTC normalization, auto-registration of services.
- Global idempotency key with canonical-payload equality: identical replay `200`, changed payload `409`.
- Ingestion rate limit applied before body parsing.
- CLI simulator with mixed and incident-burst scenarios.

### Alert rules
- Service glob, severity, event type, environment, threshold, window, cooldown, incident severity, enabled state.
- Admin CRUD, soft delete, dry-run test endpoint.
- Deterministic pure evaluator with inclusive windows, cooldown and new-evidence semantics.
- Evaluation on ingestion and a background 5s sweep.
- Firing persistence with per rule/service/environment cooldown.
- Overlapping rules intentionally produce independent incidents.

### Incident lifecycle
- Strict `OPEN → ACKNOWLEDGED → RESOLVED` transitions plus `RESOLVED → OPEN` reopening.
- Direct open→resolve rejected.
- Acknowledge/resolve auto-assignment when unassigned.
- Assign, note, severity change, title/description edit.
- Optimistic `version` checks on mutations; `409 version_conflict` with current version.
- Partial unique active-fingerprint index and transactional deduplication.
- Automatic reopening inside a configurable window; new incident outside it; previous resolution preserved in activity.
- Append-only incident timeline and global audit.
- No delete endpoint for incidents; rule deletes are soft.

### UI
Eight screens plus login, all real data: overview, incident queue, incident detail/timeline, event explorer/detail drawer, rules with editor and test, services/cards/detail, audit with filters, settings with users/API keys/runbook. Responsive dark-first design, loading/error/empty states, confirmations, session expiry handling.

### Operations
Health endpoint, checksummed forward-only migrations, graceful shutdown handlers, pino request/error logs with redaction, startup config validation, seed/setup, simulator, backup/restore, WAL/foreign keys, E2E harness.

## 3. Architecture decisions

| Decision | Rationale |
| --- | --- |
| Express 5 + thin HTTP handlers | Small surface, native async errors, easy to audit |
| Service layer + repositories + pure domain | Business rules are testable without HTTP/SQL; SQL is contained |
| SQLite via `better-sqlite3` | No external service; synchronous write transactions; WAL; adequate local scale |
| `BEGIN IMMEDIATE` + optimistic version | Serialize write transactions, reject stale clients explicitly |
| Partial unique index for active fingerprints | Database backstop against duplicate active incidents |
| Idempotency at event key level | Prevents retry duplication; rejects divergent retries |
| JSON arrays in rule rows | Simple local schema; validated; avoids join tables for tiny lists |
| Cypher-free custom CSS + design tokens | Dense ops UI without a framework or generic dashboard look |
| TanStack Query | Bounded caching, background refresh, mutation invalidation |
| Soft-delete rules | Preserves historical firings/incidents/audit |
| Forward-only migrations with checksums | Safe local evolution; tamper detection; backup is rollback story |

Full detail: [`architecture.md`](architecture.md).

## 4. Security controls implemented

- Argon2id (19 MiB, t=2, p=1) password hashing; dummy verification for unknown accounts.
- 256-bit opaque session tokens stored only as SHA-256; 12h expiry; HTTP-only/SameSite=Strict/Secure-aware cookie; CSP/Helmet.
- Per-session CSRF token on session mutations; constant-time comparison.
- Strict Origin/Host guard for browser writes, including login.
- RBAC admin/responder/viewer; viewer read-only and blocked from session ingestion.
- API keys 192-bit, SHA-256 at rest, shown once, revocable, ingestion-only.
- Login (failed attempts) and ingestion rate limits; body/metadata limits.
- Strict Zod schemas with unknown-key rejection; no mass assignment.
- Parameterized SQL; escaped LIKE wildcards; no dynamic identifiers from input.
- Append-only triggers on activity/audit; no mutation routes.
- Generic error envelopes with request IDs; no stack traces/hashes/tokens in responses; pino redaction.
- Production config refuses insecure cookies; trust proxy opt-in.
- Startup config validation and checksummed migrations.

See [`threat-model.md`](threat-model.md) for residual risks and out-of-scope items.

## 5. Verification evidence

Executed in this environment:

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `npm run typecheck` | Passed |
| Unit/integration | `npm test` | **76/76 passed**, 7 files, ~7.3s |
| End-to-end | `npm run test:e2e` | **18/18 assertions passed**, restart + reopen |
| Production build | `npm run build` | Passed; Vite 108 modules, ~418 KiB JS / ~51 KiB CSS raw |
| Backup/restore | temporary harness | backup integrity ok; restore reverted post-backup marker; 2 users; integrity ok |
| Browser QA | local Edge, manual | all screens at 1440×1000 and 390×844; issues fixed |

The E2E covers service creation, rule creation, threshold firing, incident creation, linked events, acknowledge, assign, note, resolve, timeline, global audit, restart persistence, automatic reopening, reopen provenance. It ran against a real spawned server and a real temporary SQLite database.

No test result in this report is simulated. Commands and summary output are recorded in [`testing.md`](testing.md).

## 6. Review findings fixed before delivery

- Enforced linear incident transition; direct open→resolve rejected (matching the required state machine).
- Added viewer restriction on session-based ingestion.
- Added Origin/Host protection and a test for cross-origin writes/login.
- Moved ingestion throttling before JSON parsing so malformed/oversized floods are rate-limited.
- Fixed `first_event_at` to use the true earliest matching event rather than the earliest of the capped 100 fetched events.
- Added service-layer validation as defense in depth for notes/resolution/reopen/edit.
- Normalized empty rule filter arrays to `NULL`.
- Fixed a modal effect that re-focused the first field on every keystroke (inline onClose identity changed); added a focus trap and focus restoration.
- Fixed mobile incident table layout: inline status, hidden low-priority columns, 2×2 metrics.
- Fixed settings team table clipping and humanized audit summaries/actor labels.
- Added URL-to-search-state synchronization for route changes and browser navigation.
- Added `skipSuccessfulRequests` to login limiting so normal successful logins do not consume the failure budget.
- Fixed a temporary E2E response-body double-read.
- Replaced naive metadata comparison with canonical JSON equality.
- Ensured audit ordering uses rowid for same-millisecond insertion order.

## 7. Known defects

These are known and reproducible; none blocks the definition of done.

Closed since the original build: demo seeding is atomic (savepoint-nested transactions), rules can be restored from the Archived filter, the Events environment filter syncs with the URL on back/forward, admins can disable/enable users and reset passwords, API keys can be scoped to a service pattern/environment with per-minute quotas and per-key idempotency namespaces, services can name an on-call responder or a multi-user rotation for auto-assignment, incidents fire webhooks and publish to an SSE realtime stream, a public status page exists, per-rule reopen windows override the global default and can be capped globally (`incident.max_reopens`), the timeline scrolls to the newest entry on load and can jump to the latest page, TOTP MFA with single-use backup codes protects sign-in (secrets encrypted with `MFA_ENCRYPTION_KEY`), generic OIDC SSO is available, event metadata can be encrypted at rest (`METADATA_ENCRYPTION_KEY`), event search uses an FTS5 trigram index, list endpoints offer opt-in cursor pagination, rate limits are database-backed across processes, the rule worker elects a single leader via a database lock, the per-firing link cap is configurable (`RULE_LINK_LIMIT`), backups can be encrypted (`--encrypt`) and rotated by the scheduler, `npm run prune` handles retention, and `npm run scheduler` runs backup+prune+rotation cycles.

Remaining:

1. **Windows external signals do not run the graceful handler (empirically verified).** Spawned servers killed with `process.kill(pid, 'SIGTERM')` and `'SIGINT'` on Windows both terminated with no shutdown log (exit code 1); Node/emulated signals under `TerminateProcess` bypass JS handlers. Persistence is proven through WAL recovery in the restart E2E. Interactive Ctrl+C delivered by a real console (CTRL_C_EVENT) is the remaining unverified path.
2. **Visual regression is smoke-level.** `npm run test:ui -- --visual` compares four screens against committed baselines with a 2% differing-pixel budget (absorbs clock text); it catches theme/layout breakage, not subtle glyph drift. Baselines are regenerated manually via `--update-visual`.
3. **Multi-host scaling does not exist.** Multiple processes on one host share rate limits and elect one worker leader through SQLite, and host-based multi-tenancy (database per tenant, routed by Host header via `TENANTS`) is supported, but there is no cross-host coordination and SQLite remains a single writer per tenant.
4. **Database encryption key custody is operator-owned.** The live database can be SQLCipher-encrypted (`DATABASE_ENCRYPTION_KEY`); `scripts/rekey-db.ts` converts plain↔encrypted and rotates keys in one step (`--to=rotated` with `NEW_DATABASE_ENCRYPTION_KEY`, smoke-verified: new key reads, old key rejected). Losing the key loses the data.
5. **CI (`.github/workflows/ci.yml`) mirrors every local gate** (typecheck, audit, tests, build, API E2E, load smoke, browser E2E without visual baselines, which are machine-specific). It was executed successfully on GitHub against the public repository: https://github.com/mohamedatr1/incidentdeck/actions/runs/48431513421 (conclusion: success).

## 8. Remaining limitations

- No shared-schema multi-tenancy (database-per-tenant by Host header exists). Paging formats cover generic webhooks, PagerDuty, Slack, and Opsgenie; alert rules have priority + suppression. TLS can be terminated by the app or a reverse proxy.
- SQLite single writer bounds throughput across hosts; same-host processes share DB-backed rate limits and a leader-elected worker, but there is no cross-host scaling.
- Database encryption at rest is opt-in SQLCipher (`DATABASE_ENCRYPTION_KEY`); without it the database file is plaintext. Backups can also be encrypted with `--encrypt`.
- No automatic retention for events/incidents/audit; data grows until manually maintained.
- Metadata is visible to every authenticated user and stored plaintext; do not put secrets in it.
- The UI polls every 10s (overview/events) and also subscribes to the SSE realtime stream. Stream payloads carry the full event/incident record and the client delta-patches cached counters, chart buckets, top-services, and first-page lists immediately (measured ~100ms browser-visible during bursts); throttled refetches (1–2s) remain as a reconciliation backstop, with polling if the stream drops.
- 100-event linking cap per firing; counts remain accurate.
- Reopen policy is global by default with an optional per-rule override.
- Manual reopen is allowed indefinitely; automatic reopen is bounded by the settings window.
- `TRUST_PROXY` and TLS configuration are deployment responsibilities.

## 9. Performance observations

- Ingestion writes one event in an immediate transaction; rule evaluation adds indexed count queries and, on firing, up to 100 event reads plus incident/activity/audit writes.
- Startup migrations are idempotent and fast for the single core migration.
- Tests complete in ~7 seconds including Argon2 hashing and real HTTP.
- Production frontend bundle is ~418 KiB raw / ~122 KiB gzip JS and ~51 KiB / ~10 KiB CSS gzip. No chart or component framework was added.
- Indexes cover event explorer, rule windows, incident status/assignee/service and activity/audit ordering.
- Overview uses bounded aggregate queries, not history loads.
- At larger scale, the known bottlenecks are SQLite writer serialization, substring search, offset pagination, and repeated 24h/30d aggregates. A production evolution would move metrics/history to a columnar store or Postgres, add FTS, keyset pagination, retention, and external notification workers.

## 10. Reproduction

```bash
npm ci
npm run setup
npm run dev
# open http://localhost:5173, sign in with credentials printed by setup
```

Verification:

```bash
npm run typecheck
npm test
npm run test:e2e
npm run build
```

Production-style:

```bash
npm run build
NODE_ENV=production COOKIE_SECURE=true PORT=4000 npm start
# terminate TLS at a reverse proxy or use HTTPS
```

## 11. Final status

All definition-of-done items that can be verified locally are met: install, backend/frontend build, migrations, ingestion, rules, lifecycle, audit preservation, authn/authz, restart persistence, executed tests, successful E2E, and documentation matching implementation.

The application is **not** claimed to be internet-hardened production infrastructure. It is a production-minded local application with documented operational and security boundaries.
