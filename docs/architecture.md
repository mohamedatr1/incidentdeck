# Architecture

## 1. Goals and constraints

IncidentDeck is a **single-machine, local-first incident response application** for a small engineering team. It must run with Node.js 22+, SQLite and no paid APIs, cloud services, Docker, external queue or external identity provider. The design optimizes for correctness, auditability and straightforward local operation over horizontal scale.

Explicit non-goals:

- distributed consensus or multi-node guarantee;
- multi-tenant isolation;
- on-call scheduling, paging delivery, chat integrations or status pages;
- long-term metrics storage or full-text search at scale.

## 2. Technology decisions

| Area | Choice | Why |
| --- | --- | --- |
| Runtime | Node.js 22+ (tested 24.14.1) | Constraint; native `fetch`, modern crypto |
| Language | TypeScript, strict | Domain invariants and API contracts need compile-time checks |
| HTTP | Express 5 | Minimal, well understood; native async error propagation |
| Storage | SQLite via `better-sqlite3` | Zero service dependency; synchronous transactions; WAL; excellent local latency |
| Validation | Zod 4 | Strict schemas, one source of truth for API/domain boundaries |
| Auth | Opaque sessions + Argon2id + API keys | No third-party identity dependency; simple revocation |
| Logging | pino | Structured JSON with redaction and low overhead |
| Frontend | React 19, Vite 7, React Router 7, TanStack Query 5 | Fast local build, explicit data fetching/caching, no design-system dependency |
| Styling | Hand-written CSS with design tokens | Dense ops UI without a utility framework or component library |
| Tests | Vitest, Supertest | Fast TypeScript-native tests, real HTTP integration |

Deliberately avoided: ORM (SQL is small and explicit), Docker, Redis, a job queue, WebSockets, an external scheduler, Tailwind, chart libraries.

## 3. Process and layers

```
Browser (React SPA)
   │  HTTP /api, same origin (Vite proxy in development)
   ▼
Express app
   ├─ request context + structured request logs
   ├─ Helmet headers, hardening
   ├─ Origin guard (for browser writes)
   ├─ JSON body limit
   ├─ ingestion rate limiter (before body parsing)
   ├─ cookie parsing + session/API-key resolution
   ├─ route-level validation (Zod, strict objects)
   ├─ authentication / role / CSRF checks
   ▼
Service layer
   ├─ AuthService, EventService, RuleService, IncidentService
   ├─ RuleEngine (orchestrates evaluation + firings)
   ├─ ServiceDirectoryService, SettingsService, AuditService, OverviewService
   ▼
Domain + persistence
   ├─ pure rule evaluation / service matching
   ├─ pure incident state machine / fingerprinting / reopen window
   ├─ repositories (parameterized SQL)
   ▼
SQLite (WAL, foreign keys, migrations, partial unique indexes, append-only triggers)
```

HTTP handlers stay thin: parse and authorize, call a service, return a DTO. Business invariants and transaction boundaries live in services/domain. SQL lives only in repositories.

### Composition

`server/src/server.ts` loads validated config, opens the database, applies migrations, constructs the app and worker, then listens. `createServices()` wires concrete repositories/services; tests call the same composition with an injected clock and temporary database.

### Frontend data flow

TanStack Query owns server state. Mutations invalidate the affected query families. The API client attaches the CSRF header and handles session expiry by emitting `id:unauthorized`, which clears the auth context and query cache. No server data is hardcoded in screens; all counters and tables come from `/api` responses.

## 4. Event ingestion

```
POST /api/events
  → origin guard → ingest rate limit → JSON limit
  → API key or session auth (viewer sessions rejected; CSRF required for sessions)
  → eventIngestSchema.parse (strict, bounded)
  → future-timestamp check (≤ now + 5 minutes)
  → BEGIN IMMEDIATE
      existing event by idempotency key?
        identical canonical payload → return replay (HTTP 200)
        different payload          → 409 idempotency_conflict
      auto-register unknown service
      INSERT event (unique idempotency index is the backstop)
    COMMIT
  → evaluate rules for this service synchronously (failures logged, event still accepted)
  → HTTP 201 (created) or 200 (replay)
```

Idempotency semantics are **global**: each key identifies one event payload for the installation. Metadata is canonicalized with sorted object keys so semantically identical JSON is treated as the same payload. Reusing a key with different content is a conflict, never a silent overwrite.

Validation bounds include: service name (lowercase, 80 chars), event type (80), severity enum, message (4,000 chars), environment (40), idempotency key (8–128), metadata ≤ 50 keys and ≤ 8 KiB serialized, body ≤ 64 KiB. Events may be backdated; they are stored, but only events inside a rule's current window can trigger it.

The background worker reevaluates all enabled rules every `RULE_EVAL_INTERVAL_MS` (default 5s), so delayed events and time-window passage are still handled if the synchronous path fails or the process was busy.

## 5. Alert rule engine

A rule contains:

- service glob (`checkout-api`, `payments-*`, `*`),
- allowed severities,
- optional event types,
- optional environments,
- threshold count,
- rolling window seconds,
- cooldown seconds,
- incident severity,
- enabled flag (plus soft-delete timestamp).

Evaluation is grouped by **rule × service × environment**. This is important when a wildcard rule matches multiple services or when one service emits to several environments: each group produces its own fingerprint and incident. Overlapping rules intentionally produce independent incidents; no priority/suppression model is claimed.

### Pure evaluation contract

`evaluateRule()` takes rule limits, matching-event count, latest event time, last firing time and an injected `now`. It returns condition/cooldown/new-evidence state and a reason. No database or wall clock is read, making threshold and cooldown behavior deterministic and unit-testable.

Semantics, documented in code and tests:

1. Window is inclusive: `occurred_at >= now - windowSeconds` and `<= now`.
2. Condition is met when `count >= threshold`.
3. Cooldown begins at the firing timestamp; a new firing is blocked while `now < lastFiring + cooldown`.
4. Even with `cooldownSeconds = 0`, at least one matching event must be newer than the last firing. Without this, the same events would fire on every evaluation tick.
5. Cooldown/fingerprint state is persisted in `alert_firings`, so restarts do not reset suppression.

### SQL shape

Counts use indexed filters, never loading full histories:

```sql
SELECT service, environment, COUNT(*), MAX(occurred_at)
FROM events
WHERE service LIKE ? ESCAPE '\'
  AND occurred_at >= ? AND occurred_at <= ?
  AND severity IN (?, ...)
  [AND event_type IN (...)]
  [AND environment IN (...)]
GROUP BY service, environment
ORDER BY service, environment;
```

`*` is translated to `%`; `%`, `_` and `\` are escaped. Only the latest 100 matching events are loaded for incident linking; the full count is retained in the firing record.

### From firing to incident

`IncidentService.raiseFromRule()` runs inside `BEGIN IMMEDIATE`:

1. Recheck cooldown and new-evidence using the persisted firing.
2. Find an active incident by fingerprint.
   - exists → link new events, update `last_event_at`, optionally escalate severity, append `alert_triggered`, record firing.
3. Else find the latest resolved incident with that fingerprint.
   - resolved within the configured reopen window → reopen it, increment `reopen_count`, clear current resolution fields, preserve the previous resolution in activity details, append `incident_reopened` + `alert_triggered`.
4. Else create a new incident, link events, append `incident_created` + `alert_triggered`.
5. Insert the firing row and global audit entry in the same transaction.

### Fingerprint

```
sha256(ruleId + "\0" + lowercase(service) + "\0" + lowercase(environment))[0..31]
```

A partial unique index enforces at most one `open`/`acknowledged` incident per fingerprint. Resolved incidents remain historical. The fingerprint is internal and not returned as an authorization token.

## 6. Incident lifecycle

```
             acknowledge                resolve
   OPEN ───────────────────▶ ACKNOWLEDGED ─────────▶ RESOLVED
     ▲                                                 │
     └──────────────── reopen (manual/automatic) ───────┘
```

- Every transition is validated by `assertTransition`; direct `OPEN → RESOLVED` is invalid.
- Manual mutations require the caller to send the incident's current `version`. The UPDATE uses `WHERE id = ? AND version = ?` and increments the version. A stale write returns `409 version_conflict` with the current version.
- Acknowledge auto-assigns the acting user if unassigned. Resolve also auto-assigns the resolver when the incident is unassigned.
- Manual reopen is available indefinitely to responders/admins and requires a reason. Automatic reopen is allowed only within the configured reopen window (default 30 minutes; 0 disables it).
- Severity changes, title/description edits, assignments and notes all append activity and update `updated_at`/`version` in one transaction.
- No incident delete endpoint exists. Rule deletion is soft; incident and audit history survive.

### Audit model

- `incident_activity` — the incident timeline. Types: created, alert triggered, acknowledged, assigned/unassigned, severity changed, updated, note added, resolved, reopened.
- `audit_log` — global accountability for incidents, rules, services, users, API keys, settings and authentication events.

Both tables have `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort. There are no API routes to modify them. Activity writes happen in the same transaction as the state change, so a committed mutation always has its audit entry.

## 7. Authentication and authorization

### Sessions

- Random 256-bit opaque token in cookie `id_session`.
- Only SHA-256(token) is stored in `sessions`; stealing the database does not reveal usable session tokens.
- Cookie: `HttpOnly`, `SameSite=Strict`, `Path=/`, `Secure` when configured, max age = session TTL.
- Server-side expiry (12h default); expired sessions removed on access and periodically.
- Login uses Argon2id (19 MiB, 2 iterations, 1 lane) and a dummy verification for unknown users to reduce timing differences.

### CSRF and origin

- Login response and `/auth/me` expose a per-session CSRF token.
- Session-authenticated unsafe methods must send `X-CSRF-Token`; comparison is constant-time.
- API-key ingestion is exempt because cross-origin browser code cannot set `X-API-Key` without a CORS preflight, and the server emits no CORS headers.
- A strict Origin/Host check rejects browser writes with a mismatched `Origin` (defense in depth, including login CSRF). Requests without `Origin` (server integrations, curl) remain usable.

### Roles

| Capability | Admin | Responder | Viewer |
| --- | ---: | ---: | ---: |
| Read every screen/API | ✓ | ✓ | ✓ |
| Acknowledge/assign/note/resolve/reopen incidents | ✓ | ✓ | — |
| Ingest events via session | ✓ | ✓ | — |
| Test rules | ✓ | ✓ | — |
| Create/edit/archive rules | ✓ | — | — |
| Create/update services, API keys, users, settings | ✓ | — | — |

Event ingestion using a valid API key is machine authorization and is not tied to a user role.

### API keys

192-bit random keys prefixed `idk_`, shown once, stored as SHA-256, revocable. They authorize only `POST /api/events`; they cannot read or administer. `last_used_at` is refreshed at most once per minute to avoid write amplification.

## 8. Concurrency and consistency

IncidentDeck does **not** claim distributed guarantees. It is a single-process application, which allows the following concrete controls:

- `better-sqlite3` is synchronous; a service mutation runs to completion before another request can interleave in the same process.
- Write paths use `BEGIN IMMEDIATE`, acquiring SQLite's write lock before reading mutable state. If two app instances were ever pointed at the same file, the transaction would serialize writers, but the application does not support multi-node operation (memory rate limits, in-process worker).
- Optimistic `version` checks still protect against stale clients across requests and are tested through concurrent HTTP calls.
- Partial unique indexes (`ux_incidents_active_fingerprint`, `ux_events_idempotency`) are database-level backstops against duplicate writes.
- Foreign keys are enabled; `busy_timeout` is 5s; WAL allows readers during writes.

## 9. Persistence and migrations

- Migrations are numbered SQL files, applied in one transaction each.
- `schema_migrations` stores version, name, checksum and timestamp.
- Startup applies pending migrations when `AUTO_MIGRATE=true`; checksum drift aborts startup instead of silently mutating schema.
- Migrations are forward-only. Restore from a verified backup to roll back a release.
- `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `temp_store=MEMORY`.
- Timestamps are ISO-8601 UTC strings; sorting/indexing is lexicographic and correct for this format.

## 10. Performance notes

Positive choices:

- composite indexes for service/severity/type/environment + occurred time;
- rule counts aggregate in SQL and return only counts/latest;
- only 100 matching events are fetched on a firing;
- every API collection has bounded page size and `COUNT(*)` with the same filters;
- list queries join only users for assignee display, no N+1 activity loads;
- overview is a bounded set of aggregate queries, not a walk over all events;
- UI paginates and uses 30s polling instead of holding large arrays.

Known limits:

- dashboard aggregate queries still scan the 24h/30d event/incident ranges; indexes help but this is not a columnar metrics store;
- `LIKE '%term%'` search is not indexable at arbitrary substrings;
- offset pagination degrades on very high offsets;
- rule evaluation is `O(enabled rules × matching groups)` each sweep;
- linking is capped at 100 events per firing;
- SQLite has one writer; sustained ingestion above a few thousand writes/sec is out of scope;
- activity/event retention is not automated.
