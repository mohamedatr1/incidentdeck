-- Feature additions: per-rule reopen windows, scoped ingestion keys,
-- and per-service on-call assignment. All columns are nullable so
-- existing rows keep their previous behaviour (global defaults).

ALTER TABLE alert_rules ADD COLUMN reopen_window_seconds INTEGER
  CHECK (reopen_window_seconds IS NULL OR (reopen_window_seconds >= 0 AND reopen_window_seconds <= 604800));

ALTER TABLE api_keys ADD COLUMN service_pattern TEXT;
ALTER TABLE api_keys ADD COLUMN environment TEXT;

ALTER TABLE services ADD COLUMN on_call_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX idx_services_on_call ON services(on_call_user_id);
