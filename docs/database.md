# Database schema and migrations

SQLite database at `DATABASE_PATH` (default `./data/incidentdeck.db`). The canonical schema is [`server/src/db/migrations/001_core.sql`](../server/src/db/migrations/001_core.sql).

## Migration system

- Files match `NNN_name.sql` and are applied in numeric order.
- Each file runs inside a transaction; failure rolls back only that migration.
- `schema_migrations(version, name, checksum, applied_at)` records what ran.
- Checksums are immutable: editing an applied migration makes startup fail with a checksum mismatch. Create a new migration instead.
- Startup applies pending migrations when `AUTO_MIGRATE=true`; `npm run migrate` does it explicitly.
- There are no down migrations. Rolling back a release means restoring a backup produced before it.
- The build copies migration SQL into `dist/server/db/migrations`; runtime can also read `server/src/db/migrations` or `MIGRATIONS_DIR`.

Pragmas applied to every connection: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `temp_store=MEMORY`.

All timestamps are ISO-8601 UTC strings (e.g. `2026-11-30T13:45:43.123Z`). They are stored and compared lexicographically. JSON columns are `TEXT` validated with SQLite `json_valid`/`json_type` checks where practical.

## Entity overview

```
users ──┬── sessions
        ├── api_keys (created_by)
        ├── incidents.assigned_to
        └── incident_activity.actor_id

services ──┬── events.service (name)
           └── incidents.service (name)

alert_rules ──┬── alert_firings
              └── incidents.rule_id (SET NULL on delete)

incidents ──┬── incident_events ── events
            ├── incident_activity
            └── alert_firings

audit_log        (independent append-only accountability)
settings         (key/value operational configuration)
schema_migrations
```

## Tables

### `users`

`id` (PK), `email` (unique, case-insensitive), `name`, `password_hash` (Argon2id), `role` (`admin|responder|viewer`), `disabled`, `created_at`, `updated_at`.

Users are never deleted. There is no API for disabling users in this release; password change revokes other sessions.

### `sessions`

`id` = SHA-256 of the opaque cookie token (PK), `user_id` FK, `csrf_token`, `created_at`, `expires_at`, `last_seen_at`, `user_agent`, `ip`.

Indexes: `user_id`, `expires_at`. Expired sessions are deleted on access and by a 10-minute cleanup interval.

### `api_keys`

`id`, `name`, `key_hash` (unique SHA-256), `prefix`, `created_by`, `created_at`, `last_used_at`, `revoked_at`.

Only the hash is stored. Revocation is a timestamp; keys are never physically deleted so the audit trail and display remain coherent.

### `services`

`id`, `name` (unique case-insensitive lowercase slug), `display_name`, `description`, `owner_team`, `created_at`, `updated_at`.

Unknown service names received by ingestion are auto-registered with the slug as display name. Explicit create/update is admin-only. No delete, because events and incidents reference the name.

### `events`

`id`, `service` FK → `services.name`, `event_type`, `severity`, `message`, `occurred_at`, `environment`, `metadata` (JSON object or NULL), `idempotency_key` (unique), `received_at`, `ingested_by` (audit label such as `api-key: Local simulator`).

Indexes:

- unique `idempotency_key`
- `(occurred_at DESC, id DESC)` for explorer
- `(service, occurred_at DESC)`
- `(severity, occurred_at DESC)`
- `(service, event_type, occurred_at DESC)`
- `(environment, occurred_at DESC)`
- `(received_at DESC)`

Events are immutable through the application (no update/delete endpoint). Backdated events are accepted; only events in a rule's current rolling window can trigger.

### `alert_rules`

`id`, `name`, `description`, `service_pattern`, `severities` (JSON array), `event_types` (JSON array or NULL), `environments` (JSON array or NULL), `threshold`, `window_seconds`, `cooldown_seconds`, `incident_severity`, `enabled`, `created_by`, `created_at`, `updated_at`, `deleted_at`.

Checks enforce positive thresholds/windows, non-negative cooldown, valid severity and JSON array types. "Delete" sets `deleted_at` and disables evaluation; no restore API. Index on `(enabled, deleted_at)`.

### `incidents`

`id`, `title`, `description`, `severity`, `service` FK, `environment`, `status`, `fingerprint`, `assigned_to` FK, `rule_id` FK (`SET NULL` if a rule row is ever physically removed), `created_at`, `updated_at`, `acknowledged_at`, `resolved_at`, `resolution_summary`, `first_event_at`, `last_event_at`, `reopen_count`, `version`.

Key invariant:

```sql
CREATE UNIQUE INDEX ux_incidents_active_fingerprint
  ON incidents(fingerprint) WHERE status IN ('open', 'acknowledged');
```

This permits one active incident per fingerprint while retaining any number of resolved historical incidents.

Indexes: `updated_at`, `(status, updated_at)`, `(service, created_at)`, `(fingerprint, created_at)`, `(assigned_to, status)`, `(severity, status)`.

State is a strict linear machine: `open → acknowledged → resolved → open` (reopen). Direct `open → resolved` is rejected in the domain before SQL.

### `alert_firings`

`id`, `rule_id`, `service`, `environment`, `fingerprint`, `incident_id`, `triggered_at`, `event_count`, `window_seconds`.

One row per accepted firing, including firings that update an existing active incident. Indexed by `(rule_id, fingerprint, triggered_at DESC)` for cooldown lookup, by incident and by time. Cooldown is not stored as mutable state; the latest firing is the source of truth.

### `incident_events`

`(incident_id, event_id)` composite PK, `linked_at`. Links the triggering events to an incident; `INSERT OR IGNORE` makes repeated linking idempotent. Indexed by event for reverse lookups. Capped to 100 newly matched events per firing.

### `incident_activity`

`id`, `incident_id` FK, `type`, `actor_id` FK (NULL for system/API-key actors), `actor_label`, `details` (JSON), `created_at`.

Timeline ordering is `created_at ASC, rowid ASC`, so multiple entries written in the same millisecond retain insertion order. Indexed by incident/time and type/time.

### `audit_log`

`id`, `actor_label`, `action`, `target_type`, `target_id`, `details` (JSON), `created_at`.

Global append-only record. Action names are namespaced (`incident.resolved`, `rule.created`, `auth.login`, `api_key.revoked`, `settings.updated`, …). Indexed by time, action and actor.

### Append-only protection

```sql
CREATE TRIGGER trg_activity_append_only_update
BEFORE UPDATE ON incident_activity
BEGIN SELECT RAISE(ABORT, 'incident_activity is append-only'); END;
-- and DELETE, plus equivalent triggers on audit_log
```

The API has no update/delete routes for these tables. Tests attempt direct `UPDATE`/`DELETE` and expect an abort.

### `settings`

`key` PK, `value`, `updated_at`, `updated_by`. Seeded keys:

- `incident.reopen_window_seconds` (default `1800`)
- `organization.name` (default `Local Operations`)
- `seed.demo.version` (only after demo seed)

Operational settings are read on each use, so changes take effect without restart. Reopen window range is 0–604,800 seconds; 0 disables automatic reopen.

### `schema_migrations`

`version` PK, `name`, `checksum`, `applied_at`; managed exclusively by the migrator.

## Retention

No automatic deletion exists for events, incidents, activity or audit. This is intentional for auditability. For long-lived instances, archive using `npm run backup`, then prune with a reviewed offline SQL procedure — there is no supported API-based retention policy in this release.

## Backup and restore

`npm run backup` uses SQLite's online backup API to write a consistent snapshot even while the server runs, then verifies `PRAGMA integrity_check`. `npm run restore -- <file> --yes` requires the server to be stopped, verifies the source, makes a `pre-restore` safety backup of the current file, removes `-wal`/`-shm` sidecars, replaces the database and rechecks integrity.

The database is not encrypted at rest. Protect the data directory with OS permissions and full-disk encryption where appropriate.
