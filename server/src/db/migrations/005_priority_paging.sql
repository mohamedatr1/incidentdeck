-- Alert rule priority (higher fires first; during the suppression window a
-- higher-priority active incident for the same service/environment
-- suppresses lower-priority firings) and the global suppression window.
ALTER TABLE alert_rules ADD COLUMN priority INTEGER NOT NULL DEFAULT 0
  CHECK (priority >= -100 AND priority <= 100);

INSERT INTO settings (key, value, updated_at) VALUES
  ('incident.suppression_window_seconds', '0', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('notifications.provider', 'webhook', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
