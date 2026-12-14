-- Hourly rollup maintained by triggers so the overview chart reads
-- pre-aggregated buckets instead of grouping the whole events table
-- (strftime over 100k rows measured ~160ms; the rollup reads ~24 rows).
CREATE TABLE event_hourly_stats (
  hour TEXT NOT NULL,
  severity TEXT NOT NULL,
  service TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, severity, service)
);
CREATE INDEX idx_event_hourly_stats_hour ON event_hourly_stats(hour);

INSERT INTO event_hourly_stats (hour, severity, service, count)
SELECT substr(occurred_at, 1, 13) || ':00:00Z', severity, service, COUNT(*)
FROM events
GROUP BY 1, 2, 3;

CREATE TRIGGER trg_events_stats_ai AFTER INSERT ON events BEGIN
  INSERT INTO event_hourly_stats (hour, severity, service, count)
  VALUES (substr(NEW.occurred_at, 1, 13) || ':00:00Z', NEW.severity, NEW.service, 1)
  ON CONFLICT(hour, severity, service) DO UPDATE SET count = count + 1;
END;

CREATE TRIGGER trg_events_stats_ad AFTER DELETE ON events BEGIN
  UPDATE event_hourly_stats SET count = count - 1
  WHERE hour = substr(OLD.occurred_at, 1, 13) || ':00:00Z'
    AND severity = OLD.severity AND service = OLD.service;
  DELETE FROM event_hourly_stats
  WHERE hour = substr(OLD.occurred_at, 1, 13) || ':00:00Z'
    AND severity = OLD.severity AND service = OLD.service AND count <= 0;
END;
