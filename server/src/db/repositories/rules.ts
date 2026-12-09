import type { Db } from '../index';
import type { AlertRule, Severity } from '../../types';
import { parseJsonArray } from '../../types';
import { pageResult, type Page } from '../../validation/schemas';

interface RuleRow {
  id: string;
  name: string;
  description: string | null;
  service_pattern: string;
  severities: string;
  event_types: string | null;
  environments: string | null;
  threshold: number;
  window_seconds: number;
  cooldown_seconds: number;
  reopen_window_seconds: number | null;
  priority: number;
  incident_severity: Severity;
  enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function mapRule(row: RuleRow): AlertRule {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    servicePattern: row.service_pattern,
    severities: (parseJsonArray(row.severities) ?? []).filter(
      (value): value is Severity =>
        value === 'info' || value === 'warning' || value === 'error' || value === 'critical',
    ),
    eventTypes: parseJsonArray(row.event_types),
    environments: parseJsonArray(row.environments),
    threshold: row.threshold,
    windowSeconds: row.window_seconds,
    cooldownSeconds: row.cooldown_seconds,
    reopenWindowSeconds: row.reopen_window_seconds,
    priority: row.priority,
    incidentSeverity: row.incident_severity,
    enabled: row.enabled === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export interface RuleFilters {
  enabled?: boolean;
  includeDeleted?: boolean;
  deletedOnly?: boolean;
  q?: string;
  page: number;
  pageSize: number;
}

export interface RuleWriteInput {
  name: string;
  description: string | null;
  servicePattern: string;
  severities: Severity[];
  eventTypes: string[] | null;
  environments: string[] | null;
  threshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
  reopenWindowSeconds: number | null;
  priority: number;
  incidentSeverity: Severity;
  enabled: boolean;
}

export interface FiringRow {
  id: string;
  rule_id: string;
  service: string;
  environment: string;
  incident_id: string;
  triggered_at: string;
  event_count: number;
  window_seconds: number;
}

export class RuleRepository {
  constructor(private readonly db: Db) {}

  findById(id: string, includeDeleted = false): AlertRule | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM alert_rules WHERE id = ?${includeDeleted ? '' : ' AND deleted_at IS NULL'}`,
      )
      .get(id) as RuleRow | undefined;
    return row ? mapRule(row) : undefined;
  }

  listEnabled(): AlertRule[] {
    const rows = this.db
      .prepare('SELECT * FROM alert_rules WHERE enabled = 1 AND deleted_at IS NULL ORDER BY created_at ASC, id ASC')
      .all() as RuleRow[];
    return rows.map(mapRule);
  }

  list(filters: RuleFilters): Page<AlertRule> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filters.deletedOnly) conditions.push('deleted_at IS NOT NULL');
    else if (!filters.includeDeleted) conditions.push('deleted_at IS NULL');
    if (filters.enabled !== undefined) {
      conditions.push('enabled = ?');
      params.push(filters.enabled ? 1 : 0);
    }
    if (filters.q) {
      conditions.push("(name LIKE ? ESCAPE '\\' OR service_pattern LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
      const escaped = filters.q.replace(/[\\%_]/g, (character) => `\\${character}`);
      params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM alert_rules ${where}`).get(...params) as {
        count: number;
      }
    ).count;
    const offset = (filters.page - 1) * filters.pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM alert_rules ${where} ORDER BY enabled DESC, updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, filters.pageSize, offset) as RuleRow[];
    return pageResult(rows.map(mapRule), total, filters.page, filters.pageSize);
  }

  create(input: RuleWriteInput & { id: string; createdBy: string; now: string }): AlertRule {
    this.db
      .prepare(
        `INSERT INTO alert_rules
          (id, name, description, service_pattern, severities, event_types, environments,
           threshold, window_seconds, cooldown_seconds, reopen_window_seconds, priority, incident_severity, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.name,
        input.description,
        input.servicePattern,
        JSON.stringify(input.severities),
        input.eventTypes ? JSON.stringify(input.eventTypes) : null,
        input.environments ? JSON.stringify(input.environments) : null,
        input.threshold,
        input.windowSeconds,
        input.cooldownSeconds,
        input.reopenWindowSeconds,
        input.priority,
        input.incidentSeverity,
        input.enabled ? 1 : 0,
        input.createdBy,
        input.now,
        input.now,
      );
    return this.findById(input.id)!;
  }

  update(id: string, input: RuleWriteInput, now: string): void {
    this.db
      .prepare(
        `UPDATE alert_rules SET
          name = ?, description = ?, service_pattern = ?, severities = ?, event_types = ?,
          environments = ?, threshold = ?, window_seconds = ?, cooldown_seconds = ?,
          reopen_window_seconds = ?, priority = ?, incident_severity = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(
        input.name,
        input.description,
        input.servicePattern,
        JSON.stringify(input.severities),
        input.eventTypes ? JSON.stringify(input.eventTypes) : null,
        input.environments ? JSON.stringify(input.environments) : null,
        input.threshold,
        input.windowSeconds,
        input.cooldownSeconds,
        input.reopenWindowSeconds,
        input.priority,
        input.incidentSeverity,
        input.enabled ? 1 : 0,
        now,
        id,
      );
  }

  restore(id: string, now: string): boolean {
    return (
      this.db
        .prepare(
          'UPDATE alert_rules SET deleted_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL',
        )
        .run(now, id).changes > 0
    );
  }

  softDelete(id: string, now: string): boolean {
    return (
      this.db
        .prepare(
          'UPDATE alert_rules SET deleted_at = ?, enabled = 0, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        )
        .run(now, now, id).changes > 0
    );
  }

  lastFiringAt(ruleId: string, fingerprint: string): string | null {
    const row = this.db
      .prepare(
        'SELECT MAX(triggered_at) AS at FROM alert_firings WHERE rule_id = ? AND fingerprint = ?',
      )
      .get(ruleId, fingerprint) as { at: string | null };
    return row.at;
  }

  insertFiring(input: {
    id: string;
    ruleId: string;
    service: string;
    environment: string;
    fingerprint: string;
    incidentId: string;
    triggeredAt: string;
    eventCount: number;
    windowSeconds: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO alert_firings
          (id, rule_id, service, environment, fingerprint, incident_id, triggered_at, event_count, window_seconds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.ruleId,
        input.service,
        input.environment,
        input.fingerprint,
        input.incidentId,
        input.triggeredAt,
        input.eventCount,
        input.windowSeconds,
      );
  }

  recentFirings(limit = 10): FiringRow[] {
    return this.db
      .prepare('SELECT * FROM alert_firings ORDER BY triggered_at DESC LIMIT ?')
      .all(limit) as FiringRow[];
  }

  countFiringsSince(since: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM alert_firings WHERE triggered_at >= ?')
        .get(since) as { count: number }
    ).count;
  }

  countEnabled(): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM alert_rules WHERE enabled = 1 AND deleted_at IS NULL')
        .get() as { count: number }
    ).count;
  }
}
