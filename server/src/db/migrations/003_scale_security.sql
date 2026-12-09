-- Scale and security additions:
--  * FTS5 trigram index over event text for substring full-text search
--  * per-API-key idempotency namespace + optional per-minute quota
--  * TOTP MFA columns on users (secret stored encrypted by the app)
--  * database-backed fixed-window rate limits (shared across processes)
--  * single-leader worker lock row
--  * per-service on-call rotations

CREATE VIRTUAL TABLE events_fts USING fts5(service, event_type, message, content='events', content_rowid='rowid', tokenize='trigram');
INSERT INTO events_fts(events_fts) VALUES('rebuild');

CREATE TRIGGER trg_events_fts_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, service, event_type, message) VALUES (new.rowid, new.service, new.event_type, new.message);
END;
CREATE TRIGGER trg_events_fts_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, service, event_type, message) VALUES ('delete', old.rowid, old.service, old.event_type, old.message);
END;
CREATE TRIGGER trg_events_fts_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, service, event_type, message) VALUES ('delete', old.rowid, old.service, old.event_type, old.message);
  INSERT INTO events_fts(rowid, service, event_type, message) VALUES (new.rowid, new.service, new.event_type, new.message);
END;

ALTER TABLE events ADD COLUMN api_key_id TEXT;
DROP INDEX ux_events_idempotency;
CREATE UNIQUE INDEX ux_events_idem_global ON events(idempotency_key) WHERE api_key_id IS NULL;
CREATE UNIQUE INDEX ux_events_idem_per_key ON events(api_key_id, idempotency_key) WHERE api_key_id IS NOT NULL;

ALTER TABLE api_keys ADD COLUMN rate_limit_per_minute INTEGER
  CHECK (rate_limit_per_minute IS NULL OR rate_limit_per_minute >= 1);

ALTER TABLE users ADD COLUMN totp_secret TEXT;
ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (totp_enabled IN (0, 1));

CREATE TABLE rate_limit_counters (
  bucket TEXT NOT NULL,
  subject TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, subject, window_start)
);

CREATE TABLE worker_locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE on_call_rotations (
  service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
  user_ids TEXT NOT NULL CHECK (json_valid(user_ids) AND json_type(user_ids) = 'array'),
  period_minutes INTEGER NOT NULL DEFAULT 1440 CHECK (period_minutes >= 1 AND period_minutes <= 10080),
  anchor_at TEXT NOT NULL
);
