# HTTP API

Base path: `/api`. JSON in, JSON out. In development the Vite server proxies `/api` to `http://127.0.0.1:4000`; in production the API can serve the built SPA from the same origin. There is no CORS support; use the same origin or a server-side proxy.

## Authentication

Two credentials exist:

1. **Browser session** — `POST /api/auth/login` sets `id_session` (HTTP-only, SameSite=Strict, Secure when configured). The response body contains a `csrfToken`. Send `X-CSRF-Token: <token>` on every non-GET session request.
2. **Ingestion API key** — `X-API-Key: idk_...` on `POST /api/events`. Keys are created in Settings and shown once.

A session cookie alone is enough for reads. A viewer session may read but may not mutate incidents/rules or ingest events. A valid API key is machine authentication for ingestion only; it cannot read data or administer.

A strict Origin/Host check also rejects browser-originated unsafe requests whose `Origin` does not match the serving host. Requests without an `Origin` header (integrations, curl) are allowed and still require their credential.

### Login

```http
POST /api/auth/login
Content-Type: application/json

{"email":"admin@incidentdeck.local","password":"..."}
```

`200 OK`:

```json
{
  "user": {"id":"usr_...","email":"admin@incidentdeck.local","name":"Ada Okafor","role":"admin"},
  "csrfToken": "…",
  "expiresAt": "2026-11-30T23:00:00.000Z"
}
```

`Set-Cookie: id_session=<opaque>; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`.

Failure: `401` generic `Invalid email or password`; rate limit `429`.

### Session endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/auth/logout` | session + CSRF | Delete current session, clear cookie → `204` |
| GET | `/auth/me` | session | `{user, csrfToken}` |
| POST | `/auth/change-password` | session + CSRF | `{currentPassword,newPassword}`; revokes other sessions |
| GET | `/auth/users` | session | `{users, assignableUsers}` |
| POST | `/auth/users` | admin + CSRF | Create local user (strict schema) |
| GET | `/auth/api-keys` | admin | List key metadata (never key values) |
| POST | `/auth/api-keys` | admin + CSRF | Create key; full secret returned once |
| DELETE | `/auth/api-keys/:id` | admin + CSRF | Revoke key → `204` |

Password policy: minimum 12 characters, maximum 200. Argon2id hashing. Email is normalized to lowercase and unique.

## Error format

```json
{
  "error": {
    "code": "validation_error",
    "message": "Request validation failed",
    "requestId": "f8c1…",
    "details": [{"path": "threshold", "message": "Too small: expected number to be >=1"}]
  }
}
```

Stack traces, SQL details, password hashes, session tokens and plaintext API keys are never returned.

Common codes: `validation_error`, `invalid_json`, `payload_too_large`, `unauthorized`, `forbidden`, `csrf_failed`, `origin_rejected`, `rate_limited`, `not_found`, `conflict`, `version_conflict`, `invalid_transition`, `idempotency_conflict`, `timestamp_in_future`, `email_exists`, `service_exists`, `invalid_assignee`, `internal_error`.

## Pagination

Collections use page/pageSize, default 25 (max 100; activity max 200):

```json
{"items":[],"page":1,"pageSize":25,"total":0,"totalPages":1}
```

## Health

`GET /api/health` — public, no database internals beyond a connectivity check.

```json
{"status":"ok","version":"1.0.0","uptimeSeconds":123,"database":"ok","timestamp":"..."}
```

`503` with `"status":"degraded"` if SQLite cannot answer `SELECT 1`.

## Events

### Ingest

```http
POST /api/events
X-API-Key: idk_…
Content-Type: application/json
```

```json
{
  "service": "checkout-api",
  "eventType": "http.request.failed",
  "severity": "error",
  "message": "POST /v2/checkout returned 503",
  "occurredAt": "2026-11-30T13:45:00.000Z",
  "environment": "production",
  "metadata": {"route": "/v2/checkout", "status": 503},
  "idempotencyKey": "checkout-503-2026-11-30T13:45:00Z"
}
```

| Field | Rules |
| --- | --- |
| `service` | required, lowercase slug `[a-z0-9][a-z0-9._-]{0,79}`; auto-registered |
| `eventType` | required, 1–80, letters/digits/`.`/`_`/`:`/`-` |
| `severity` | `info`, `warning`, `error`, `critical` |
| `message` | required, 1–4,000 characters |
| `occurredAt` | optional ISO-8601 with timezone; defaults to server now; max +5 minutes; stored normalized to UTC |
| `environment` | optional, default `production`, 1–40 slug |
| `metadata` | optional object, ≤50 keys and ≤8 KiB serialized |
| `idempotencyKey` | required, 8–128 chars `[A-Za-z0-9._:-]`; globally unique |

Unknown top-level fields are rejected. Request bodies are limited to 64 KiB (`JSON_LIMIT_KB`). Ingestion is rate-limited per IP (default 600/min).

**Idempotency semantics**

- Same key + canonically identical payload → `200 OK` with original event and `"replayed": true`; no new event, no re-evaluation.
- Same key + different payload → `409 idempotency_conflict`.
- New key → `201 Created`, `"replayed": false`.

Responses:

```json
{"event": {"id":"evt_…","service":"checkout-api", …},"replayed":false}
```

### List

`GET /api/events?service=&severity=&eventType=&environment=&q=&from=&to=&page=&pageSize=`

- `q` is a case-insensitive substring search over messages; `%`/`_` are escaped.
- `from`/`to` are ISO timestamps; both inclusive.
- Newest `occurred_at` first.

`GET /api/events/options` → `{services:[{service,eventCount}]}` for filter UIs.

`GET /api/events/:id` → `{event}`; `404` if absent.

## Alert rules

Rule JSON (camelCase in responses):

```json
{
  "id": "rule_…",
  "name": "Checkout error burst",
  "description": "Five errors in two minutes",
  "servicePattern": "checkout-api",
  "severities": ["error", "critical"],
  "eventTypes": null,
  "environments": null,
  "threshold": 5,
  "windowSeconds": 120,
  "cooldownSeconds": 300,
  "incidentSeverity": "critical",
  "enabled": true,
  "createdBy": "usr_…",
  "createdAt": "...",
  "updatedAt": "...",
  "deletedAt": null
}
```

- `servicePattern` supports `*` globs; matching is case-insensitive.
- `eventTypes`/`environments` `null` or `[]` means "any".
- `threshold` 1–100,000; `windowSeconds` 1–86,400; `cooldownSeconds` 0–604,800.
- `incidentSeverity` is the severity of the created incident, independent of matched event severity.

| Method | Path | Role | Notes |
| --- | --- | --- | --- |
| GET | `/rules?enabled=&includeDeleted=&q=&page=&pageSize=` | any session | Paginated |
| GET | `/rules/:id` | any session | 404 if missing/archived |
| POST | `/rules` | admin + CSRF | 201 |
| PATCH | `/rules/:id` | admin + CSRF | Partial, at least one field; no unknown fields |
| DELETE | `/rules/:id` | admin + CSRF | Soft archive; 204; history preserved |
| POST | `/rules/:id/test` | admin/responder + CSRF | Read-only current-window count |

`POST /rules/:id/test` response:

```json
{"result":{"ruleId":"rule_…","windowSeconds":120,"threshold":5,"matchingEventCount":7,
  "conditionMet":true,"latestEventAt":"...","windowStart":"..."}}
```

This does not evaluate cooldown/new-evidence and never creates an incident.

## Incidents

Incident JSON includes `id`, `title`, `description`, `severity`, `service`, `environment`, `status`, `fingerprint`, `assignedTo`, `assignedToName`, `ruleId`, timestamps, `resolutionSummary`, `firstEventAt`, `lastEventAt`, `reopenCount`, `version`.

### List

`GET /api/incidents?status=&severity=&service=&assignedTo=&q=&page=&pageSize=`

- `assignedTo=me` uses the current session user; `assignedTo=unassigned` or a user id is also accepted.
- `q` searches title, description, service, incident id and the displayed `INC-…` reference.
- Ordered by `updated_at` descending.

### Read

| Path | Response |
| --- | --- |
| `GET /incidents/:id` | `{incident, counts:{activity,events}}` |
| `GET /incidents/:id/activity?page=&pageSize=` | paginated append-only timeline, chronological |
| `GET /incidents/:id/events?page=&pageSize=` | paginated linked events, newest first |

### Mutations

Responder/admin session + CSRF. Every mutation that changes incident state requires the current `version`; a stale value returns `409 version_conflict` with `details.currentVersion`.

| Method | Path | Body | Rules |
| --- | --- | --- | --- |
| POST | `/incidents/:id/acknowledge` | `{version}` | open → acknowledged; auto-assigns actor if unassigned |
| POST | `/incidents/:id/assign` | `{version,userId\|null}` | assignee must be active responder/admin |
| POST | `/incidents/:id/notes` | `{body, version?}` | 1–5,000 chars; allowed on any status; returns `{incident,activityId}` |
| POST | `/incidents/:id/resolve` | `{version,resolutionSummary}` | acknowledged → resolved; summary 5–4,000 chars |
| POST | `/incidents/:id/reopen` | `{version,reason}` | resolved → open; manual reopen anytime; 3–1,000 char reason |
| PATCH | `/incidents/:id` | `{version,title?,description?,severity?}` | at least one editable field |

Invalid transitions return `409 invalid_transition` and leave state unchanged. Direct `open → resolved` is rejected; acknowledge first.

### Automatic behavior

- A matching rule creates an incident when the threshold is met and cooldown/new-evidence checks pass.
- One active incident is allowed per `ruleId + service + environment` fingerprint (database partial unique index).
- Further firings on an active incident append `alert_triggered`, link new events and may escalate severity; they do not create a duplicate.
- A resolved incident is reopened (same id) when a qualifying firing occurs within `incident.reopen_window_seconds` (default 1,800; 0 disables automatic reopen). The previous resolution remains in activity details.
- Outside the window, a new incident is created; the resolved one is preserved.

## Services

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/services` | any session | `{services:[{id,name,displayName,description,ownerTeam,activeIncidentCount,eventCount24h,lastEventAt,...}]}` |
| GET | `/services/:id` | any session | summary + 5 recent incidents + 10 recent events |
| POST | `/services` | admin + CSRF | `{name,displayName?,description?,ownerTeam?}`; 201 |
| PATCH | `/services/:id` | admin + CSRF | update display metadata |

Ingestion auto-registers unknown services. Services cannot be deleted because their names are referenced by immutable events/incidents.

## Overview

`GET /api/overview` (any session) returns real aggregates:

```json
{
  "generatedAt": "...",
  "organizationName": "Local Operations",
  "services": 4,
  "activeIncidents": 2,
  "countsByStatus": {"open":1,"acknowledged":1,"resolved":1},
  "resolvedLast24h": 0,
  "activeBySeverity": {"critical":1,"error":1,"warning":0,"info":0},
  "events24h": 34,
  "eventsPrevious24h": 0,
  "eventsBySeverity24h": {"critical":4,"error":8,"warning":8,"info":14},
  "hourlyEvents": [{"hour":"2026-11-30T13:00:00Z","count":34}],
  "topServices": [{"service":"checkout-api","count":14}],
  "firings24h": 3,
  "enabledRules": 3,
  "auditEvents24h": 15,
  "mttaSeconds": 12,
  "mttrSeconds": 480,
  "recentIncidents": [ ... ]
}
```

MTTA is the average time from creation to acknowledgement over the last 30 days; MTTR is creation to resolution, among incidents created in that period. `hourlyEvents` covers 24 UTC hour buckets including zeros.

## Audit

`GET /api/audit?action=&actor=&q=&from=&to=&page=&pageSize=` (any session). Action supports a prefix filter such as `incident.`. Newest first. Audit rows cannot be changed or deleted through the API.

## Settings

- `GET /api/settings` — any session:
  ```json
  {"settings":{"reopenWindowSeconds":1800,"organizationName":"Local Operations",
    "sessionTtlHours":12,"updatedAt":"..."}}
  ```
- `PATCH /api/settings` — admin + CSRF:
  `{reopenWindowSeconds?: 0..604800, organizationName?: 1..80}`.

## Rate limits

| Scope | Default | Storage |
| --- | --- | --- |
| Failed login (`POST /auth/login`) | 10 / 15 min / IP; successful logins are not counted | In-memory, per process |
| Ingestion (`POST /events`) | 600 / min / IP | In-memory, per process |

Responses include IETF draft-8 `RateLimit` headers. `429` body code is `rate_limited`. Limits reset when the process restarts and are not shared across processes; this is a single-node deployment.
