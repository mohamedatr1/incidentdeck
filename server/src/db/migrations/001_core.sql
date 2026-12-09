-- IncidentDeck core schema.
-- All timestamps are ISO-8601 UTC strings. JSON columns are validated by SQLite's JSON1 functions.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'responder', 'viewer')),
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY, -- SHA-256 of the opaque cookie token
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_api_keys_active ON api_keys(revoked_at);

CREATE TABLE services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  owner_team TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL REFERENCES services(name) ON UPDATE CASCADE,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  message TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production',
  metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
  idempotency_key TEXT NOT NULL,
  received_at TEXT NOT NULL,
  ingested_by TEXT,
  CHECK (metadata IS NULL OR json_type(metadata) = 'object')
);
CREATE UNIQUE INDEX ux_events_idempotency ON events(idempotency_key);
CREATE INDEX idx_events_occurred ON events(occurred_at DESC, id DESC);
CREATE INDEX idx_events_service_occurred ON events(service, occurred_at DESC);
CREATE INDEX idx_events_severity_occurred ON events(severity, occurred_at DESC);
CREATE INDEX idx_events_type_occurred ON events(service, event_type, occurred_at DESC);
CREATE INDEX idx_events_environment_occurred ON events(environment, occurred_at DESC);
CREATE INDEX idx_events_received ON events(received_at DESC);

CREATE TABLE alert_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  service_pattern TEXT NOT NULL,
  severities TEXT NOT NULL CHECK (json_valid(severities) AND json_type(severities) = 'array'),
  event_types TEXT CHECK (event_types IS NULL OR (json_valid(event_types) AND json_type(event_types) = 'array')),
  environments TEXT CHECK (environments IS NULL OR (json_valid(environments) AND json_type(environments) = 'array')),
  threshold INTEGER NOT NULL CHECK (threshold >= 1 AND threshold <= 100000),
  window_seconds INTEGER NOT NULL CHECK (window_seconds >= 1 AND window_seconds <= 86400),
  cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds >= 0 AND cooldown_seconds <= 604800),
  incident_severity TEXT NOT NULL CHECK (incident_severity IN ('info', 'warning', 'error', 'critical')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX idx_rules_enabled ON alert_rules(enabled, deleted_at);

CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  service TEXT NOT NULL REFERENCES services(name) ON UPDATE CASCADE,
  environment TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  fingerprint TEXT NOT NULL,
  assigned_to TEXT REFERENCES users(id) ON DELETE SET NULL,
  rule_id TEXT REFERENCES alert_rules(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acknowledged_at TEXT,
  resolved_at TEXT,
  resolution_summary TEXT,
  first_event_at TEXT NOT NULL,
  last_event_at TEXT NOT NULL,
  reopen_count INTEGER NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
-- A fingerprint may only have one non-resolved incident at a time. This is the
-- database-level backstop behind the transactional dedupe check.
CREATE UNIQUE INDEX ux_incidents_active_fingerprint
  ON incidents(fingerprint) WHERE status IN ('open', 'acknowledged');
CREATE INDEX idx_incidents_updated ON incidents(updated_at DESC);
CREATE INDEX idx_incidents_status_updated ON incidents(status, updated_at DESC);
CREATE INDEX idx_incidents_service_created ON incidents(service, created_at DESC);
CREATE INDEX idx_incidents_fingerprint ON incidents(fingerprint, created_at DESC);
CREATE INDEX idx_incidents_assigned ON incidents(assigned_to, status);
CREATE INDEX idx_incidents_severity_status ON incidents(severity, status);

CREATE TABLE alert_firings (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES alert_rules(id),
  service TEXT NOT NULL,
  environment TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  incident_id TEXT NOT NULL REFERENCES incidents(id),
  triggered_at TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  window_seconds INTEGER NOT NULL
);
CREATE INDEX idx_firings_rule_fingerprint ON alert_firings(rule_id, fingerprint, triggered_at DESC);
CREATE INDEX idx_firings_incident ON alert_firings(incident_id);
CREATE INDEX idx_firings_time ON alert_firings(triggered_at DESC);

CREATE TABLE incident_events (
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (incident_id, event_id)
);
CREATE INDEX idx_incident_events_event ON incident_events(event_id);

CREATE TABLE incident_activity (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details)),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_activity_incident_time ON incident_activity(incident_id, created_at ASC, id ASC);
CREATE INDEX idx_activity_type_time ON incident_activity(type, created_at DESC);

CREATE TRIGGER trg_activity_append_only_update
BEFORE UPDATE ON incident_activity
BEGIN
  SELECT RAISE(ABORT, 'incident_activity is append-only');
END;

CREATE TRIGGER trg_activity_append_only_delete
BEFORE DELETE ON incident_activity
BEGIN
  SELECT RAISE(ABORT, 'incident_activity is append-only');
END;

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor_label TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details)),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_time ON audit_log(created_at DESC, id DESC);
CREATE INDEX idx_audit_action ON audit_log(action, created_at DESC);
CREATE INDEX idx_audit_actor ON audit_log(actor_label, created_at DESC);

CREATE TRIGGER trg_audit_append_only_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER trg_audit_append_only_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO settings (key, value, updated_at) VALUES
  ('incident.reopen_window_seconds', '1800', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('organization.name', 'Local Operations', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
