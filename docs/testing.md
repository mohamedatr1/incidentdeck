# Testing and verification

## Commands

```bash
npm run typecheck   # server + web TypeScript, no emit
npm test            # Vitest: domain, services, HTTP, security, concurrency, persistence
npm run test:e2e    # real server process + temporary SQLite + restart/reopen
npm run build       # compile server and build Vite production assets
```

Tests use temporary databases under the OS temp directory, a mutable injected clock (`TestClock`), real Argon2 hashing and real HTTP requests through Supertest. Rate-limit test contexts use low limits. No database or service is mocked away.

## Actual final results

Environment: Windows, Node.js **24.14.1**, npm 11.11.0, Vitest 3.2.7.

```
npm test
  ✓ server/tests/api.test.ts              (10 tests)
  ✓ server/tests/auth-security.test.ts    (15 tests)
  ✓ server/tests/events.test.ts           (12 tests)
  ✓ server/tests/rules-engine.test.ts      (9 tests)
  ✓ server/tests/incidents.test.ts         (8 tests)
  ✓ server/tests/persistence.test.ts       (4 tests)
  ✓ server/tests/domain.test.ts           (18 tests)

  Test Files  7 passed (7)
  Tests       76 passed (76)
  Duration    7.26s
```

```
npm run test:e2e
  PASS  Database migrated and seeded with admin, responder and ingestion key
  PASS  Server started and health endpoint returned ok
  PASS  Admin and responder authenticated
  PASS  Service checkout-api created
  PASS  Alert rule created (threshold 3 / 120s)
  PASS  Three error events ingested with the API key
  PASS  Incident created automatically: inc_...
  PASS  Triggering events linked to the incident
  PASS  Incident acknowledged
  PASS  Responder assigned
  PASS  Response note added
  PASS  Incident resolved with a resolution summary
  PASS  Audit timeline contains the complete response history
  PASS  Global append-only audit log records the resolution
  PASS  Server restarted against the same database file
  PASS  Incident, events and audit history survived the restart
  PASS  Qualifying burst automatically reopened the same incident within the window
  PASS  Reopen activity preserves the previous resolution and automatic provenance

  E2E PASS — 18 assertions passed.
```

```
npm run build
  server tsc + migration copy: passed
  vite: 108 modules transformed, built in ~2.2s
  dist assets: ~416 KiB JS / ~51 KiB CSS before gzip
  (gzip: ~122 KiB JS / ~10 KiB CSS)

npm run typecheck: passed
```

## Coverage matrix

| Required area | Where covered | Representative assertions |
| --- | --- | --- |
| Event validation | `events.test.ts`, `auth-security.test.ts` | missing/empty fields, invalid severity/service/idempotency, unknown keys, 9 KB metadata, invalid JSON, 80 KB body → 413, future timestamp → 422, offset normalized to UTC |
| Idempotency | `events.test.ts`, `api.test.ts`, concurrency tests | identical replay returns same event; canonical metadata order; conflicting reuse → 409; simultaneous identical → one row; simultaneous conflicting → one 201 + one 409 |
| Alert thresholds | `domain.test.ts`, `rules-engine.test.ts` | below/at threshold; latest event outside window; dry-run count; condition filters (severity/type/environment) |
| Cooldowns | `domain.test.ts`, `rules-engine.test.ts` | active cooldown suppression; exact boundary; no new evidence with cooldown 0; persisted firing count; update same active incident after cooldown |
| Incident creation | `rules-engine.test.ts`, `api.test.ts`, E2E | one incident at threshold; rule/service/environment/severity provenance; events linked; no incident below threshold |
| Incident transitions | `domain.test.ts`, `incidents.test.ts`, `api.test.ts` | linear state machine; direct open→resolved rejected; invalid transition leaves state; resolve summary/note validation |
| Reopening | `rules-engine.test.ts`, E2E | automatic within window (same id, count+1, previous summary preserved); new incident outside window; manual reopen with reason |
| Concurrent updates | `api.test.ts` | two parallel acknowledgements → one 200, one 409 `version_conflict`; exactly one acknowledgement activity |
| Audit immutability | `incidents.test.ts`, `persistence.test.ts` | API has no edit route; direct UPDATE/DELETE on `incident_activity` and `audit_log` abort with append-only trigger |
| Authentication | `auth-security.test.ts` | Argon2id hash, no secrets in responses, generic wrong/unknown error, hardened cookie, Secure config, `/me`, logout, server-side expiry |
| Authorization | `auth-security.test.ts` | viewer read allowed, viewer mutations/ingestion denied; responder cannot create rules or view keys; admin allowed; API key read denied |
| CSRF / origin | `auth-security.test.ts` | missing/wrong CSRF → 403; logout requires token; mismatched Origin → 403 even with API key; same-origin/API client allowed |
| Rate limiting | `auth-security.test.ts` | third failed login → 429; third ingestion over limit → 429 |
| Backup/restore | temporary CLI harness | snapshot integrity; restore reverts post-backup write; 2 users remain; integrity ok |
| API integration | `api.test.ts` | full lifecycle, filters/pagination, service/settings admin, key create/revoke, audit assertions, error envelopes |
| Database persistence | `persistence.test.ts`, E2E | close/reopen file retains events/incidents/activity/audit; fresh app reads existing DB; migrations idempotent; checksum drift rejected |
| Migrations | `persistence.test.ts` | expected tables/indexes, second migrate is no-op, tamper detection |
| Operational | E2E, manual | health, startup, restart, static build, backup/restore scripts available |

## Negative-case coverage (examples)

- malformed JSON and unknown JSON fields;
- empty/overlong message, invalid enum, uppercase service, invalid environment;
- idempotency key too short, reuse with different payload, concurrent conflict;
- timestamp too far in future;
- payload above 64 KiB, metadata above 8 KiB;
- login unknown user vs wrong password (same response), expired session, revoked session after password change;
- missing/incorrect CSRF on rule creation and logout;
- cross-origin write with a valid API key;
- viewer mutate/ingest; responder admin action;
- rate limits;
- stale incident version; duplicate concurrent acknowledgement;
- direct open→resolved transition; resolving below minimum summary; blank note;
- assigning a viewer as responder;
- archived rule lookup; invalid state;
- tampered migration checksum; attempted audit mutation.

## End-to-end scenario details

`npm run test:e2e`:

1. creates a temp directory, builds a validated test config, migrates SQLite and seeds admin/responder/API key;
2. spawns the real server via `tsx` and waits for `/api/health`;
3. logs in admin and responder, creates `checkout-api`, creates a rule (threshold 3, 120s window, cooldown 0);
4. ingests 3 error events through `POST /api/events` with the API key;
5. asserts one automatically-created open incident and ≥3 linked events;
6. acknowledges, assigns the responder, adds a note, resolves with a summary;
7. asserts the activity type sequence and global audit entry;
8. terminates and restarts the server against the same database file;
9. logs in again and verifies incident, resolution, events and audit survived;
10. sends 3 new qualifying events and verifies the **same incident** reopened, `reopenCount=1`, automatic provenance and previous resolution preserved;
11. cleans up the temp directory on success (retains diagnostics on failure).

The Windows child process is stopped with `SIGTERM`/`SIGKILL`; SQLite WAL recovery is exercised on restart. The application registers `SIGINT`/`SIGTERM` handlers for graceful shutdown in normal operation; the E2E does not assert signal-handler execution because Windows child-process signal delivery is not equivalent to a terminal Ctrl+C.

## Backup / restore verification

A temporary seeded database was backed up, mutated with a post-backup settings write, and restored with the CLI. Result:

```
Backup written to ...\snapshot.db
marker inserted
Restore complete: ...\source.db (13 tables)
restore verified: marker=0, users=2, integrity=ok
```

This verifies the online SQLite backup snapshot, integrity check, safety backup, WAL/SHM handling, file swap and post-restore integrity. The test database was removed afterwards.

## Browser QA performed

Browser coverage is automated by `npm run test:ui` (`scripts/ui-e2e.ts`, Playwright-core against the production build): sign-in including a rejected attempt, the full acknowledge → note → resolve flow in the UI, the event drawer, the rule dry-run modal plus archive/restore via the Archived filter, every section, the Settings administration flows (create an ingestion key in the UI, prove it authenticates, revoke it and prove it no longer does; add a team member; disable and re-enable them; change password and sign in with the rotated password), the public status page, MFA enrolment → backup-code sign-in → regenerate → disable, sign-out route guard, and a 390×844 mobile pass with a no-horizontal-overflow assertion and zero tolerated console/page errors — 35 assertions, 43 with `--visual` (8 screens compared). `-- --screenshots` regenerates the committed screenshots in `docs/screenshots/`; `-- --visual` additionally compares login/overview/incidents/settings/rules/incident-detail/services/event-drawer against committed pixel baselines in `docs/screenshots/baselines/` (2% differing-pixel budget, which absorbs clock-text churn — observed diffs are ≤0.14%), and `-- --visual --update-visual` regenerates those baselines. The development path (`npm run dev`) was also exercised through the Vite proxy: page load, health, login, overview, and an Origin-bearing login all returned `200`. Findings fixed during review:

- mobile incident rows now show status inline and hide low-priority columns instead of forcing a wide horizontal table;
- mobile metric cards use a 2×2 layout;
- settings team table no longer clips the created column;
- audit summaries render human-readable actions instead of raw detail key names;
- removed a decorative nav rail that looked like an accidental divider;
- fixed a modal focus effect that could jump back to the first field on each keystroke; focus trapping, Escape close and focus restoration were verified in the rule form.

Screenshots are committed under `docs/screenshots/` and regenerated by the UI E2E. The visual baselines are smoke-level (2% pixel budget): they catch theme/layout breakage, not subtle glyph changes.

`npm run test:load` (`scripts/load-smoke.ts`) is a local smoke, not a benchmark: 600 API-key ingestions at concurrency 25 (observed: ~3.1 s, 194 events/s, 0 failures), then timed overview/incidents/events/audit reads (observed: 5–10 ms each). `--duration=10` runs sustained ingestion instead (observed: 3,484 events, 346 events/s, p50 80 ms, p95 111 ms, 0 failures). Budgets are generous by design.

## What is not tested automatically

- Graceful shutdown signal handler timing on Windows (restart persistence is tested).
- Cross-host/multi-node behavior. Same-host multi-process is covered for rate limits and worker leadership (database-backed), not by a spawned two-process test.
- Very large datasets or long-running memory profiles (burst + 10s sustained smokes only).
- Penetration testing. (`npm audit` is clean: 0 vulnerabilities.)
- Notification/escalation flows (not implemented).

These are not claimed as passing. See the engineering report for limitations.

## Reproducing

```bash
npm ci
npm run typecheck
npm test
npm run test:e2e
npm run build
npm run test:ui -- --visual
npm run test:load
```

Encryption/tenancy coverage (`server/tests/tenancy.test.ts`): SQLCipher file at rest rejects wrong keys and reads back with the right key, plain databases stay plain without a key, Host-header tenant routing falls back correctly, and `TENANTS` parsing validates duplicates/shape. The `rekey-db` conversion was smoke-verified plaintext→encrypted→plaintext with row counts preserved. Live header/cookie smoke (built server): CSP, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `HttpOnly; SameSite=Strict` session cookie observed. Windows `SIGTERM` and `SIGINT` to spawned servers were empirically checked: both terminate the process without running the JS graceful handler (no shutdown log), so restart safety relies on WAL recovery as the E2E proves. This is a self-assessment, not a formal penetration test; no third-party pentest has been performed.

`npm test` and `npm run test:e2e` create and remove their own temporary databases; they do not modify `./data/incidentdeck.db`.
