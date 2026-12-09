# Threat model

Scope: the IncidentDeck application as shipped (server, React client, SQLite data, local scripts). This is a **single-node, local-first** system. The threat model assumes the operator host and OS account are trusted; it does not defend against a local administrator who can read files, attach a debugger, modify SQLite directly or replace binaries.

## 1. Deployment assumptions

- Runs on one trusted workstation or VM, bound to loopback by default.
- If exposed to a network, a TLS-terminating reverse proxy and host firewall are supplied by the operator.
- `COOKIE_SECURE=true` is mandatory in `NODE_ENV=production`; browsers require HTTPS to send the cookie.
- No multi-tenancy: every authenticated user can read all events, incidents and audit data.
- The SQLite file, `.env`, backups and process memory are as sensitive as the data they contain.

If these assumptions do not hold (hostile multi-tenant users, untrusted host, internet exposure without TLS), additional controls outside this release are required.

## 2. Assets

| Asset | Sensitivity | Where it lives |
| --- | --- | --- |
| Operator passwords | Critical | Argon2id hashes in SQLite; plaintext only at creation time |
| Session tokens | Critical | Opaque in HTTP-only cookie; SHA-256 hash in `sessions` |
| CSRF tokens | High | `sessions.csrf_token`; returned to the authenticated browser |
| Ingestion API keys | High | SHA-256 hash in `api_keys`; plaintext shown once |
| Event messages/metadata | Potentially sensitive | Plaintext `events.metadata`; may include customer identifiers |
| Incident/audit history | High integrity | SQLite append-only tables |
| `.env` seed secrets | Critical | Git-ignored local file |
| Database backups | Critical | `backups/` plaintext SQLite snapshots |
| Logs | Medium | stdout/files; request bodies are not logged, common secrets redacted |

## 3. Actors

- **Admin** — trusted operator; can configure rules, keys, users, settings.
- **Responder** — authenticated responder; can mutate incidents and test rules.
- **Viewer** — authenticated read-only user; can see all operational data.
- **Integration** — holder of an ingestion API key; can submit events only.
- **Anonymous network client** — can reach `/api/health` and the login endpoint.
- **Malicious/compromised browser tab** — may attempt CSRF, XSS or origin abuse.
- **Local power user** — OS/file access; outside the application boundary.

## 4. Trust boundaries

```
Untrusted browser ── HTTP(S) ──▶ Express (trust boundary 1)
                                     │
                                service/domain
                                     │
                     SQLite file ◀───┴──▶ trusted local host (boundary 2)
                                     │
                                stdout logs / backups (boundary 3)

Untrusted event producer ── API key ──▶ ingestion route (boundary 1)
```

1. **HTTP boundary** — all input is untrusted. Enforced by Helmet, body limits, Origin checks, Zod strict schemas, auth, role and CSRF checks, parameterized SQL.
2. **Filesystem boundary** — the host account can read/alter the database, `.env` and backups. The app cannot defend against this.
3. **Log/backup boundary** — data leaves the process. Redaction applies to logs, but backups are full plaintext copies and must be protected.

## 5. Threats and controls

### Spoofing

| Threat | Control | Residual |
| --- | --- | --- |
| Password guessing / credential stuffing | Argon2id (19 MiB, t=2); generic 401; login rate limit 10/15 min/IP; dummy verification for unknown accounts | Rotating IPs; no MFA/lockout. Add MFA or upstream auth for exposed deployments. |
| Stolen session cookie | HTTP-only, SameSite=Strict, Secure in production, 12h server-side expiry, token hashed at rest; password change revokes other sessions | Cookie theft via a compromised OS/browser remains effective until expiry; no device list or IP binding. |
| Stolen API key | 192-bit random, hash-only storage, one-time display, revocable in Settings | A key authorizes all event ingestion; no per-key scope, service restriction or rotation grace. |
| Forged login response | Server-side session creation; cookie never contains user data; CSRF token bound to session row | — |

### Tampering

| Threat | Control | Residual |
| --- | --- | --- |
| Mass assignment / role escalation | Every mutation uses a strict Zod object; unknown keys rejected; server never accepts `role`/`id` from event/incident payloads; user creation is admin-only | — |
| SQL injection | All values are bound parameters; dynamic column/placeholder construction uses fixed allowlists; LIKE metacharacters escaped | — |
| Audit/activity rewrite | No API update/delete routes; `BEFORE UPDATE/DELETE` triggers abort; writes cooperate in the same transaction as state change | A host-level attacker can drop triggers; out of scope. |
| Idempotency replay with changed body | Key + canonical payload comparison; different body → 409, never overwrite | Global keys: a holder of an ingestion key could intentionally reuse a known key to cause conflicts for another integration. |
| Duplicate active incidents | Application transaction + partial unique index on active fingerprint | Only within one SQLite database; no multi-node coordination claimed. |
| Client-controlled authorization | IDs are treated as data; authorization comes from session role/API-key validity only | — |

### Repudiation

| Threat | Control | Residual |
| --- | --- | --- |
| Actor denies action | Activity and audit rows store actor label/user id, action, target, details and timestamp in the same transaction | Actor identity is only as strong as the credential; no cryptographic signing of audit rows. |
| Missing record of failure | Login failures, rule changes, settings changes, key revocation and incident transitions are audited | Read-only GETs and event ingestion are not individually written to `audit_log`; events themselves are persisted. |

### Information disclosure

| Threat | Control | Residual |
| --- | --- | --- |
| Password/hash leakage | Argon2id; never serialized; API returns a fixed public user shape; logs redact password fields | Database compromise exposes hashes (offline cracking still costly). |
| Session/API-key leakage | Session token hash stored; key hash stored; cookie HTTP-only; API responses never include key after creation | `.env` and backups contain the seed API key / operational data; protect them. |
| Stack traces/SQL errors | Central error handler returns generic messages and request IDs; only AppError messages are exposed; 5xx details logged server-side | Verbose server logs may contain internal paths/SQL errors; keep logs local. |
| Event metadata exposure | Requires authenticated session; no public event endpoint; JSON rendered as text | All roles (including viewer) can see all metadata; metadata is plaintext at rest and may contain PII. Avoid putting secrets in metadata. |
| Health information | Only status/version/uptime/database ok | Version disclosure is intended and minimal. |

### Denial of service

| Threat | Control | Residual |
| --- | --- | --- |
| Request floods | Global 64 KiB JSON limit; ingestion 600/min/IP enforced **before** body parsing; login 10/15 min/IP; 30s request timeout; pagination cap 100 | In-memory counters reset on restart and are per-process; no L7 proxy/WAF. |
| Huge event histories | Bounded pages, aggregate SQL, 100-event linking cap | Dashboard aggregates and substring search still consume CPU/IO as the DB grows. |
| Expensive password hashing (login DoS) | Rate limit before handler; at most 10 attempts/IP/15 min | Distributed sources can still create CPU load on an exposed host. |
| Oversized metadata/range attacks | 8 KiB metadata cap, 50 keys, bounded strings, inclusive time filters | No global query-cost budget. |

### Elevation of privilege

| Threat | Control | Residual |
| --- | --- | --- |
| Viewer performs response actions | Route-level `requireRole('admin','responder')`; service independently validates assignees; viewer ingestion blocked | Viewer can read all data, by design. |
| API key used for admin API | Admin/read routes require a session; API key only authorizes ingestion | A user with both credentials gets user privileges only. |
| CSRF to mutate data | Per-session token on all unsafe session requests, constant-time compare; Origin/Host check; no CORS | Any XSS in the app would bypass CSRF defenses; CSP and React escaping reduce that risk. |
| Login CSRF | Strict Origin check also applies to login; SameSite=Strict cookie | Non-browser clients without Origin are allowed by design. |
| Path traversal | No user-supplied filesystem paths in HTTP routes; restore/backup paths are CLI-only and require local access | — |

### Cross-site scripting and client-side risks

- React escapes all event messages, metadata, titles, notes and audit details. No `dangerouslySetInnerHTML` is used.
- JSON blocks are rendered as text inside `<pre>`.
- Session cookie is not accessible to JavaScript. CSRF tokens live in module memory, not localStorage.
- Production Helmet CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'`. `unsafe-inline` for styles is required by React style attributes used for severity/chart widths; there is no inline script.
- Residual: any dependency-level XSS or a browser extension with page access can act as the user.

### Supply chain and build

- Exact dependency versions in `package.json` and a committed `package-lock.json`; `npm ci` reproduces installs.
- Native modules (`better-sqlite3`, `argon2`) execute native code; pin and review upgrades.
- No `npm audit` gate was run in this build. Run `npm audit --omit=dev` and your organization's scanner before exposure.
- `npm run setup` generates secrets locally; no secrets are embedded in source.

## 6. Out of scope / known gaps

- **No TLS termination**; Secure cookies require HTTPS in production. A reverse proxy is operator responsibility.
- **No MFA, SSO/SAML/OIDC, password reset, email verification or account lockout.**
- **No encrypted database or per-field encryption**; full-disk encryption is the host's responsibility.
- **No multi-tenancy or field-level authorization.**
- **No notifications/paging** (email, Slack, SMS), escalation policies, on-call rotations, status pages or runbooks.
- **No real-time streaming**; the UI polls every 30s.
- **No automatic retention/legal hold**; data persists until an operator maintains it.
- **API keys can be scoped** to a service pattern/environment; unscoped keys remain intentionally global, and there are no per-key quotas.
- **No audit log signing/export**; integrity is enforced by the local SQLite triggers. The live database can be SQLCipher-encrypted (`DATABASE_ENCRYPTION_KEY`), backups can be encrypted (`npm run backup -- --encrypt`), and event metadata can be encrypted with `METADATA_ENCRYPTION_KEY`; key custody/rotation is operator-owned.
- **Single host**: rate limits are database-backed and the rule worker is leader-elected across same-host processes, but there is no cross-host coordination and SQLite is a single writer per tenant database. Host-based tenants are isolated by separate database files.
- **Browser test is interaction-level** (`npm run test:ui`); it is not a security-focused browser audit and there are no pixel baselines (see testing docs).
- **Windows signal semantics** can make `SIGTERM` behave as a hard termination when sent by another process; data integrity relies on SQLite WAL recovery, which the E2E restart verified. Normal Ctrl+C uses the registered handler.

## 7. Security verification evidence

Automated tests cover login success/failure, cookie attributes, session expiry, CSRF rejection, origin rejection, RBAC boundaries, viewer ingestion denial, Argon2id storage, mass-assignment rejection, API-key creation/revocation, rate limiting, idempotency conflict, future timestamps, payload limits, version conflicts, invalid transitions, append-only triggers and persistence. See [`testing.md`](testing.md). These are tests of implemented controls, not a formal penetration test.
