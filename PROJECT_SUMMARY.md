# IncidentDeck — project summary: planning to completion

**Date:** 2026-11-30  
**Deliverable:** a working local-first incident management platform, built from an empty repository.  
**Final status:** installs, builds, starts, migrates, ingests, evaluates rules, manages incidents, preserves audit history, survives restart, passes 76 automated tests and an 18-assertion end-to-end scenario.

This file is the requested narrative of how the project was handled: planning, architecture, implementation, testing, review, fixes and delivery.

---

## 0. Outcome at a glance

| Area | Result |
| --- | --- |
| Backend | TypeScript, Node 24.14.1 (requires 22+), Express 5, SQLite via better-sqlite3 |
| Frontend | React 19, Vite 7, React Router 7, TanStack Query 5, custom dark design system |
| Data | SQLite WAL, checksummed migrations, partial unique indexes, append-only triggers |
| Auth | Argon2id, hashed opaque sessions, CSRF tokens, Origin checks, RBAC, API keys |
| Tests | 76 Vitest tests in 7 files — all passed |
| E2E | Real server, real database, full response lifecycle, restart, automatic reopen — 18 passes |
| Build | Server compile + Vite production build passed |
| Backup/restore | Verified against a temporary seeded database |
| UI review | All screens inspected at 1440×1000 and 390×844; responsive and layout issues fixed |
| Docs | README, architecture, schema, API, threat model, testing, engineering report, this summary |

The app is production-minded for a **trusted single machine**. It is not claimed to be internet-hardened infrastructure; TLS, MFA/SSO, external notifications and horizontal scaling are documented gaps.

---

## 1. Phase 1 — Inspect, decide, plan

I began by inspecting the supplied directory, Node/npm versions, git state and available native dependencies. The repository was effectively empty: a default `package.json` and an incomplete, unusable `node_modules` tree (Express lacked its `package.json`, native modules were not usable). I treated it as a blank build, removed the partial install and pinned dependencies explicitly.

Key up-front decisions:

1. **Single TypeScript package with a server and a Vite web app** rather than a multi-package workspace. The product is small; extra workspace machinery would add cost without isolation benefits.
2. **Express + better-sqlite3**, not an ORM or Docker stack. SQLite is required by the brief; synchronous transactions make strict local concurrency behavior easier to reason about; WAL gives reliable local persistence.
3. **Explicit service/repository/domain layers**, not business logic in route handlers.
4. **Deterministic pure rule evaluation and incident state machine** with injected clocks, so thresholds, cooldowns and transitions are testable without sleeps.
5. **No cloud, AI, paid API or Docker dependency**; only local libraries.
6. **A strict linear incident lifecycle** and append-only audit as product invariants, not UI conventions.
7. **A design direction set before coding the UI**: dark graphite, warm amber accent, dense operations typography, flat bordered surfaces, no gradients, restrained motion. This avoids the generic “AI dashboard” look.

I laid out the planned phases and deliverables in the repository structure: backend domain/persistence first, then HTTP, then frontend, then security, tests, E2E, review and documentation.

Dependency installation exposed an early issue: I initially pinned `react@19.3.3`, which did not exist (the types package was 19.3.3, React itself was 19.3.1). npm’s dependency resolver failed; I corrected the pin and installed successfully. I verified better-sqlite3 and Argon2 actually worked on Node 24 before designing around them.

---

## 2. Phase 2 — Domain, schema and API contracts

I designed the database and invariants before building screens.

### Core schema decisions

- **Services are referenced by name** (`events.service`, `incidents.service`) to keep ingestion and filtering simple; services have stable IDs for API routes and names are unique case-insensitively.
- **Events are immutable**; `idempotency_key` is globally unique. Duplicate keys with identical canonical payloads replay; different payloads conflict.
- **Rules store condition lists as validated JSON arrays**, because they are small, bounded and read as a unit. This avoids four join tables for a local tool while still enforcing type/shape checks.
- **Incidents have a fingerprint** derived from rule + service + environment. A partial unique index enforces at most one active incident per fingerprint while allowing resolved history.
- **`alert_firings` is the cooldown source of truth**, not a mutable “last fired” field. This gives a complete firing history and survives restarts.
- **Activity and audit are separate**: incident-specific timeline vs. global accountability. Both are append-only.
- **Optimistic `version`** on incidents supports stale-client detection and concurrent HTTP checks.
- **Soft-deleted rules** preserve historical references instead of cascading deletion into firings/incidents.
- **Settings are key/value** so the reopen window can be changed without a migration.

### State machine and reopen semantics

The required lifecycle is linear:

```
OPEN → ACKNOWLEDGED → RESOLVED
                      │
                      └── reopen (manual or automatic within window) → OPEN
```

I explicitly rejected direct `OPEN → RESOLVED`. This decision was revisited during final review and enforced in both domain and UI.

Automatic reopen is based on `resolved_at` plus the global reopen-window setting (default 30 minutes; 0 disables it). A resolved incident outside that window is preserved and a new incident is created. The previous resolution is retained in the reopen activity details.

### Validation and API design

I wrote strict Zod schemas for every input boundary: event, login, users, rules, incidents, notes, settings, services, API keys and query strings. Unknown fields are rejected to prevent mass assignment. Pagination and page sizes are capped. Error envelopes include a stable code, safe message, request ID and optional field details.

---

## 3. Phase 3 — Backend and persistence

Implementation order:

1. Configuration validation (`loadConfig`) with production safety checks.
2. Pino logger with redaction.
3. Database connection pragmas and migration runner with checksums.
4. Migrations (`001_core.sql`) creating users, sessions, API keys, services, events, rules, firings, incidents, links, activity, audit and settings.
5. Repositories with parameterized SQL and bounded queries.
6. Services: auth, audit, settings, directory, events, incidents, rules, overview, rule engine.
7. Thin Express routes and middleware.
8. Server lifecycle: listen, worker, session cleanup, graceful shutdown.
9. CLI tooling: migrate, seed, setup, simulator, backup/restore.

Important implementation choices:

- `BEGIN IMMEDIATE` for all compound writes. The `immediateTransaction` helper acquires the write lock before reading mutable state, eliminating read-then-write races inside the single process.
- Incident updates use `UPDATE … WHERE id = ? AND version = ?` and increment the version. A stale update returns a structured `409 version_conflict`.
- Idempotency replay compares service, type, severity, message, normalized UTC timestamp, environment and **canonically sorted** metadata.
- Service names are normalized lowercase; unknown services auto-register.
- Rule SQL uses escaped `LIKE` patterns and parameter placeholders; `*` globs are translated safely.
- Rule evaluation loads grouped counts only, then at most 100 matching events on firing.
- Timeline/audit writes occur in the same transaction as the incident mutation.
- Audit and activity tables have database triggers rejecting UPDATE/DELETE.

I typechecked the server after each major layer. At this stage the API was exercised manually with Node/`fetch` before the frontend existed: health, login, overview, event ingestion, incident listing, activity and audit all returned real data.

---

## 4. Phase 4 — Event processing and incident lifecycle

This phase carried the highest correctness risk.

### Rule evaluation

I separated a pure evaluator from SQL grouping:

- Window is inclusive.
- Fires when count ≥ threshold.
- Cooldown blocks firing while `now < lastFiring + cooldown`.
- Even with cooldown 0, a new firing requires at least one event newer than the last firing. Without this, the same events would re-fire every sweep.
- Evaluation is grouped by service and environment so a wildcard rule creates distinct incidents per environment rather than mixing them.
- Overlapping rules intentionally create separate incidents; this is documented rather than pretending to build a priority engine.

The engine runs both after an accepted event (synchronous, for immediate UX) and on a 5s background sweep. Errors in one rule/group are logged and do not stop the sweep or reject the accepted event.

### Incident raising

Within one transaction, the service:

1. rechecks cooldown/new evidence;
2. finds an active incident for the fingerprint;
3. attaches new events and escalates severity if needed, or
4. reopens a resolved incident within the window, or
5. creates a new incident;
6. appends timeline + global audit;
7. records the firing.

The partial unique index is the last line of defense against duplicate active incidents.

### Activity and audit

Every meaningful action appends a typed activity entry with actor, timestamp and details: created, alert triggered, acknowledged, assigned/unassigned, severity changed, updated, note, resolved, reopened. Resolution summaries and reopen reasons stay in the timeline, so clearing current incident fields never erases history.

### Runtime validation

I started the seeded server and exercised login, overview, ingestion, incident list, timeline, audit and rules. This caught a few early integration details (notably ensuring the synchronous rule evaluation result was not accidentally required in the ingestion response).

---

## 5. Phase 5 — Frontend

I designed the interface before coding it:

- dark-first graphite surfaces, amber accent, severity colors used sparingly;
- mono for IDs/timestamps/event types;
- dense but readable tables, 1px borders, no gradients or glass effects;
- strong page hierarchy and operational microcopy;
- flat metric strip, custom SVG/CSS sparkline/bar chart rather than a chart library;
- deliberate empty/loading/error states and destructive confirmations;
- responsive layouts that hide nonessential columns and expose status inline on phones.

Screens delivered: login, overview, incident queue, incident detail with timeline and linked events, event explorer with detail drawer, alert rules with editor/test, services with detail modal, audit history with details, and settings for operations/security/team/API keys/runbook.

All data comes from the API through TanStack Query. The API client attaches CSRF tokens, clears the auth context on 401, and surfaces safe error messages. Mutations invalidate the relevant query families. The UI includes viewer read-only behavior, version-aware incident actions, resolve/reopen modals, note composer, rule toggles and test results, API key one-time reveal, user creation, and password change.

### Browser QA

After production build, I used a local headless Edge/Chromium to sign in and inspect every screen at 1440×1000 and 390×844. Findings and fixes:

- mobile incident tables were horizontally compressed; I hid low-priority columns, made the title column dominant and added inline status;
- mobile metrics became a 2×2 grid instead of a long single column;
- the settings team table clipped its created column; I reduced table min-width and shortened the date;
- audit summaries showed raw detail keys (`from`, `assigneeId`); I added action-specific human summaries and normalized `rule-engine` to “Rule engine”;
- removed a decorative nav rail that read as a layout accident.

I did not keep Playwright as a runtime dependency; the browser pass was manual verification, and the dependency was removed to keep the install lean. This limitation is documented.

---

## 6. Phase 6 — Security and reliability

Security work was integrated during backend construction, then reviewed and hardened:

- Argon2id password hashing; constant generic login error; dummy verification for unknown users.
- Opaque 256-bit session tokens, SHA-256 hashed at rest; HTTP-only/SameSite=Strict/Secure-aware cookie; server-side expiry.
- Per-session CSRF token required on every unsafe session request; constant-time compare.
- Added a strict Origin/Host guard for all unsafe browser writes, including login, as defense in depth.
- RBAC enforced in routes: admin/responder/viewer. A final review found viewer sessions could ingest events; this was blocked and tested.
- 192-bit API keys, hash-only storage, one-time reveal, revocation.
- Ingestion rate limit moved **before JSON parsing**; login limit uses `skipSuccessfulRequests`.
- Strict Zod schemas, 64 KiB body limit, 8 KiB metadata cap, 4,000-char message cap, future timestamp bound.
- Helmet, CSP in static production mode, no CORS, no 1xx/stack leakage, pino redaction.
- Parameterized SQL, escaped LIKE input, soft-delete rule, append-only triggers.
- Startup config validation refuses insecure production cookies.
- Graceful shutdown handlers, request timeouts, session cleanup, WAL, checksummed migrations.
- Backups use SQLite’s online backup API and integrity-check; restore is guarded by `--yes`, verifies source, saves a pre-restore copy, removes WAL sidecars and rechecks integrity.

A threat model was written with assets, actors, trust boundaries, STRIDE-style threats, controls, residual risks and explicit out-of-scope items.

---

## 7. Phase 7 — Tests, failures and fixes

I wrote the test suite before declaring the backend complete. It covers domain rules/state machine, services, HTTP integration, auth/authorization/CSRF/origin, rate limits, concurrency, idempotency, audit immutability, migrations and persistence.

### Test failures encountered and resolved

These were real failures, not staged:

1. **React version resolution** — corrected a nonexistent `19.3.3` pin to `19.3.1`.
2. **Responder constant not imported** in API tests — fixed imports.
3. **Zero events in pagination test** — idempotency keys were shorter than the 8-character minimum; replaced with valid keys.
4. **Glob test expectation was wrong** — `pay*ments` against `payments-worker` should not match; corrected and expanded the assertion.
5. **`isValidServiceName` accepted uppercase** — domain helper now enforces lowercase, matching schema.
6. **Timeline had an extra `responder_assigned`** — the test expected one assignment but the flow performs auto-assignment plus explicit reassignment; updated the expected sequence.
7. **Called `.then` on a synchronous service return** — corrected test to call the sync API.
8. **Persistence login failed** — test used a hardcoded password rather than the shared test password constant; fixed.
9. **Duplicate-incident test did not advance the clock** — the new-evidence guard correctly suppressed a same-timestamp event; the test now advances time.
10. **Concurrency test read an empty cookie jar** — replaced with the actual `Set-Cookie` header from a login response.
11. **E2E login body was consumed twice** — the assertion message eagerly awaited `response.text()` even on success; restructured to read once.
12. **Final state-machine review** — direct open→resolve was allowed; I tightened the domain to require acknowledgement first, updated UI and tests.

Final run: **76 tests passed across 7 files in ~7.3 seconds**.

---

## 8. Phase 8 — End-to-end scenario

`scripts/e2e.ts` starts a real server on a free port with a fresh temporary SQLite database, seeds users and an ingestion key, and performs the required scenario through HTTP:

create service → create rule → ingest 3 errors → verify automatic incident + linked events → acknowledge → assign → note → resolve → verify timeline and global audit → **restart the same server against the same DB** → verify persistence → ingest another qualifying burst → verify the **same incident reopened**, with `reopenCount=1`, automatic provenance and previous resolution preserved.

First run failed because of the double-read described above. After the fix, all 18 assertions passed twice across subsequent runs. The script retains its temp directory and server log on failure and cleans up on success.

On Windows, the restart uses process termination and relies on SQLite WAL recovery; normal graceful handlers are implemented and unit-reviewed, but signal-handler execution is not asserted by the E2E. This is documented.

---

## 9. Phase 9 — Full review

I reviewed the implementation across correctness, security, maintainability, UX and performance.

### Correctness findings fixed

- Enforced linear lifecycle; direct open→resolve rejected.
- Viewer session ingestion denied.
- `first_event_at` used the earliest event among the capped 100 fetched; changed to use the true SQL `MIN(occurred_at)` from the grouped query.
- Rule update could store empty arrays instead of `NULL`; normalized.
- Added service-layer validation for notes, resolution, reopen and edit as defense in depth beyond route schemas.
- Fixed URL/search state synchronization on navigation.
- Login limiter now ignores successful logins.
- Fixed modal focus re-entry on inline `onClose` identity changes; added a focus trap and focus restoration, verified by typing in the rule form.
- Origin guard added before all unsafe writes.
- Ingestion limiter moved before body parsing.
- Activity/audit ordering uses `rowid` for same-millisecond insertion order.
- Service create/update responses normalized to camelCase DTOs.
- Settings response now exposes the true latest update timestamp.

### Security review

- Verified every session mutation calls CSRF (login excluded by design; API-key ingestion excluded).
- Verified no admin route accepts an API key.
- Verified API keys and passwords never appear in responses or logs.
- Verified migration checksum drift aborts startup.
- Verified append-only triggers with direct SQL attempts.
- Verified error envelopes contain no stack traces.
- Documented remaining gaps: no MFA/SSO, no TLS, no encryption at rest, unscoped API keys, in-memory rate limits, no retention.

### UX review

- Inspected all screens and mobile viewports; fixed table density, status visibility, metric layout, clipped settings table and humanized audit labels.
- Confirmed real empty/error/loading states and destructive confirmations.
- Confirmed labels, focus styles, reduced-motion handling and responsive navigation.
- Noted that modals lack a full focus trap and no automated browser test is committed.

### Performance review

- Confirmed indexed query patterns, aggregate SQL, capped page sizes and 100-event linking.
- Known scalability ceilings: single SQLite writer, substring search, offset pagination, repeated dashboard aggregates, in-process worker. These are documented rather than overclaimed.

---

## 10. Phase 10 — Final fixes and delivery

Final actions:

- Re-ran typecheck, all 76 tests, E2E and production build after the last changes.
- Verified backup and restore against a temporary seeded database: backup integrity passed; a post-backup marker was reverted; 2 users remained; integrity passed.
- Wrote README, architecture, schema, API, threat model, testing and engineering report.
- Ensured `.env`, data, builds and backups are git-ignored; `.env.example` is the template.
- Removed temporary QA artifacts and the temporary backup harness.
- Left the seeded local database in `data/` for immediate evaluation, with `.env` credentials generated by setup.

---

## 11. Verification record

Commands actually run and results:

```text
npm run typecheck   → passed (server + web)
npm test            → 7 files, 76 tests passed, 0 failed
npm run test:e2e    → 18 assertions passed (restart + reopen)
npm run build       → server tsc + Vite production build passed
backup/restore CLI  → snapshot ok; restore reverted post-backup write; integrity=ok
browser QA (manual) → login/overview/incidents/detail/events/drawer/rules/services/audit/settings/mobile checked
```

Representative final build sizes: ~418 KiB JS raw (~122 KiB gzip), ~51 KiB CSS raw (~10 KiB gzip), 108 modules.

---

## 12. Known defects and remaining limitations

Documented in detail in the engineering report; summary:

- demo seeding is not one atomic operation and is not self-healing after a partial failure;
- archived rules cannot be restored through the UI/API;
- Windows `SIGTERM` from another process is effectively a hard termination (WAL recovery verified);
- no automated browser test;
- no user disable/delete or password reset;
- API keys and idempotency keys are global, not per-service/per-key;
- substring search and offset pagination are not built for large datasets;
- single process/SQLite writer; no distributed worker coordination;
- no TLS, MFA/SSO, notifications/paging, on-call schedules, retention policy, database encryption, or real-time stream;
- no dependency vulnerability scan gate;
- backup scheduling/rotation is operator-owned.

---

## 13. Definition of done — evidence

| Requirement | Status | Evidence |
| --- | --- | --- |
| Installs | ✓ | `npm ci`/install with pinned lockfile; native modules verified |
| Backend starts | ✓ | E2E and manual `npm run dev:server` / built `npm start` |
| Frontend starts/builds | ✓ | Vite dev proxy and production build; browser QA |
| Migrations execute | ✓ | setup/seed/E2E; checksum and idempotency tests |
| Event ingestion | ✓ | service/API tests, E2E, simulator |
| Alert rules | ✓ | domain/engine tests, UI rule editor, dry-run test |
| Incident lifecycle | ✓ | state tests, HTTP tests, E2E |
| Audit preserved | ✓ | timeline/audit assertions + trigger immutability tests |
| Authentication/authorization | ✓ | auth/RBAC/CSRF/origin tests |
| Data survives restart | ✓ | persistence tests + E2E restart |
| Automated tests executed | ✓ | 76/76 |
| End-to-end scenario succeeds | ✓ | 18/18 assertions |
| Documentation matches implementation | ✓ | docs written from final code, not aspirational |

---

## 14. How to run

```bash
npm ci
npm run setup
npm run dev
```

Open `http://localhost:5173`. Credentials are printed by setup and stored in the git-ignored `.env`.

Verification:

```bash
npm run typecheck
npm test
npm run test:e2e
npm run build
```

Production-minded local run:

```bash
npm run build
NODE_ENV=production COOKIE_SECURE=true PORT=4000 npm start
# require HTTPS / TLS reverse proxy
```

For a local non-TLS evaluation of the production bundle:

```bash
NODE_ENV=development SERVE_STATIC=true COOKIE_SECURE=false PORT=4000 npm start
```

---

## 15. Closing assessment

IncidentDeck is a real working application, not a mock or visual prototype. The riskiest parts — idempotency, rule thresholds/cooldowns, duplicate incident prevention, state transitions, concurrent updates, reopening and audit immutability — are covered by executable tests and an end-to-end restart scenario.

The main deliberate trade-off is scope: it is optimized for a small team on one trusted machine, not for internet-scale or multi-node operation. The documentation is explicit about that boundary, the residual security risks and the remaining engineering work.
