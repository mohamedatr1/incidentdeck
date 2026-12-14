-- Covering indexes for overview aggregates and incident time averages,
-- so 24h/48h event windows and MTTA/MTTR scans stay index-only.
CREATE INDEX idx_events_occurred_severity_service ON events(occurred_at, severity, service);
CREATE INDEX idx_incidents_created_status ON incidents(created_at, status);
CREATE INDEX idx_incidents_created_ack ON incidents(created_at, acknowledged_at, resolved_at);
CREATE INDEX idx_incidents_status_resolved ON incidents(status, resolved_at);
