import type { Db } from '../index';
import type { ActivityType, IncidentRecord, IncidentStatus, Severity } from '../../types';
import { decodeCursor, encodeCursor, pageResult, type Page } from '../../validation/schemas';

interface IncidentRow {
  id: string;
  title: string;
  description: string;
  severity: Severity;
  service: string;
  environment: string;
  status: IncidentStatus;
  fingerprint: string;
  assigned_to: string | null;
  assigned_name: string | null;
  rule_id: string | null;
  created_at: string;
  updated_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
  resolution_summary: string | null;
  first_event_at: string;
  last_event_at: string;
  reopen_count: number;
  version: number;
}

function mapIncident(row: IncidentRow): IncidentRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    severity: row.severity,
    service: row.service,
    environment: row.environment,
    status: row.status,
    fingerprint: row.fingerprint,
    assignedTo: row.assigned_to,
    assignedToName: row.assigned_name,
    ruleId: row.rule_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    acknowledgedAt: row.acknowledged_at,
    resolvedAt: row.resolved_at,
    resolutionSummary: row.resolution_summary,
    firstEventAt: row.first_event_at,
    lastEventAt: row.last_event_at,
    reopenCount: row.reopen_count,
    version: row.version,
  };
}

export interface IncidentRowRecord extends IncidentRecord {}

export interface IncidentFilters {
  status?: IncidentStatus;
  severity?: Severity;
  service?: string;
  assignedTo?: string;
  currentUserId?: string;
  q?: string;
  page: number;
  pageSize: number;
  cursor?: string;
  limit?: number;
}

export interface ActivityRecord {
  id: string;
  incidentId: string;
  type: ActivityType;
  actorId: string | null;
  actorLabel: string;
  details: Record<string, unknown>;
  createdAt: string;
}

interface ActivityRow {
  id: string;
  incident_id: string;
  type: ActivityType;
  actor_id: string | null;
  actor_label: string;
  details: string;
  created_at: string;
}

function mapActivity(row: ActivityRow): ActivityRecord {
  let details: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.details);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      details = parsed as Record<string, unknown>;
    }
  } catch {
    details = {};
  }
  return {
    id: row.id,
    incidentId: row.incident_id,
    type: row.type,
    actorId: row.actor_id,
    actorLabel: row.actor_label,
    details,
    createdAt: row.created_at,
  };
}

export interface IncidentUpdatePatch {
  title?: string;
  description?: string;
  severity?: Severity;
  assignedTo?: string | null;
  status?: IncidentStatus;
  acknowledgedAt?: string | null;
  resolvedAt?: string | null;
  resolutionSummary?: string | null;
  reopenCount?: number;
  firstEventAt?: string;
  lastEventAt?: string;
}

export class IncidentRepository {
  constructor(private readonly db: Db) {}

  findById(id: string): IncidentRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to WHERE i.id = ?`,
      )
      .get(id) as IncidentRow | undefined;
    return row ? mapIncident(row) : undefined;
  }

  findActiveByFingerprint(fingerprint: string): IncidentRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to
         WHERE i.fingerprint = ? AND i.status IN ('open', 'acknowledged')
         LIMIT 1`,
      )
      .get(fingerprint) as IncidentRow | undefined;
    return row ? mapIncident(row) : undefined;
  }

  findRecentActiveByServiceEnvironment(
    service: string,
    environment: string,
    since: string,
  ): IncidentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to
         WHERE i.service = ? AND i.environment = ?
           AND i.status IN ('open', 'acknowledged') AND i.created_at >= ?
         ORDER BY i.created_at DESC LIMIT 20`,
      )
      .all(service, environment, since) as IncidentRow[];
    return rows.map(mapIncident);
  }

  findLatestResolvedByFingerprint(fingerprint: string): IncidentRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to
         WHERE i.fingerprint = ? AND i.status = 'resolved'
         ORDER BY i.resolved_at DESC LIMIT 1`,
      )
      .get(fingerprint) as IncidentRow | undefined;
    return row ? mapIncident(row) : undefined;
  }

  list(filters: IncidentFilters): Page<IncidentRecord> {
    const conditions: string[] = [];
    const params: Array<string> = [];
    if (filters.status) {
      conditions.push('i.status = ?');
      params.push(filters.status);
    }
    if (filters.severity) {
      conditions.push('i.severity = ?');
      params.push(filters.severity);
    }
    if (filters.service) {
      conditions.push('i.service = ?');
      params.push(filters.service);
    }
    if (filters.assignedTo === 'unassigned') {
      conditions.push('i.assigned_to IS NULL');
    } else if (filters.assignedTo === 'me' && filters.currentUserId) {
      conditions.push('i.assigned_to = ?');
      params.push(filters.currentUserId);
    } else if (filters.assignedTo && filters.assignedTo !== 'me') {
      conditions.push('i.assigned_to = ?');
      params.push(filters.assignedTo);
    }
    if (filters.q) {
      const escaped = filters.q.replace(/[\\%_]/g, (character) => `\\${character}`);
      conditions.push(
        "(i.title LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\' OR i.service LIKE ? ESCAPE '\\' OR i.id LIKE ? ESCAPE '\\' OR REPLACE(UPPER(i.id), '_', '-') LIKE ? ESCAPE '\\')",
      );
      const like = `%${escaped}%`;
      params.push(like, like, like, like, `%${escaped.toUpperCase()}%`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM incidents i ${where}`).get(...params) as {
        count: number;
      }
    ).count;
    if (filters.cursor !== undefined) {
      const limit = filters.limit ?? filters.pageSize;
      const position = decodeCursor(filters.cursor);
      const cursorConditions = [...conditions];
      const cursorParams: Array<string | number> = [...params];
      if (position) {
        cursorConditions.push('(i.updated_at < ? OR (i.updated_at = ? AND i.id < ?))');
        cursorParams.push(position.key, position.key, position.id);
      }
      const cursorWhere = cursorConditions.length ? `WHERE ${cursorConditions.join(' AND ')}` : '';
      const rows = this.db
        .prepare(
          `SELECT i.*, u.name AS assigned_name FROM incidents i
           LEFT JOIN users u ON u.id = i.assigned_to
           ${cursorWhere}
           ORDER BY i.updated_at DESC, i.id DESC
           LIMIT ?`,
        )
        .all(...cursorParams, limit + 1) as IncidentRow[];
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map(mapIncident);
      const last = items.at(-1);
      return {
        items,
        page: 1,
        pageSize: limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
      };
    }
    const offset = (filters.page - 1) * filters.pageSize;
    const rows = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to
         ${where}
         ORDER BY i.updated_at DESC, i.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, filters.pageSize, offset) as IncidentRow[];
    return pageResult(rows.map(mapIncident), total, filters.page, filters.pageSize);
  }

  insert(input: {
    id: string;
    title: string;
    description: string;
    severity: Severity;
    service: string;
    environment: string;
    status: 'open';
    fingerprint: string;
    ruleId: string;
    firstEventAt: string;
    lastEventAt: string;
    assignedTo?: string | null;
    now: string;
  }): IncidentRecord {
    this.db
      .prepare(
        `INSERT INTO incidents
          (id, title, description, severity, service, environment, status, fingerprint, rule_id, assigned_to,
           created_at, updated_at, first_event_at, last_event_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        input.id,
        input.title,
        input.description,
        input.severity,
        input.service,
        input.environment,
        input.status,
        input.fingerprint,
        input.ruleId,
        input.assignedTo ?? null,
        input.now,
        input.now,
        input.firstEventAt,
        input.lastEventAt,
      );
    return this.findById(input.id)!;
  }

  updateVersioned(
    id: string,
    expectedVersion: number,
    patch: IncidentUpdatePatch,
    now: string,
  ): number {
    const fields: string[] = [];
    const params: Array<string | number | null> = [];
    const add = (column: string, value: string | number | null | undefined) => {
      if (value === undefined) return;
      fields.push(`${column} = ?`);
      params.push(value);
    };
    add('title', patch.title);
    add('description', patch.description);
    add('severity', patch.severity);
    add('assigned_to', patch.assignedTo);
    add('status', patch.status);
    add('acknowledged_at', patch.acknowledgedAt);
    add('resolved_at', patch.resolvedAt);
    add('resolution_summary', patch.resolutionSummary);
    add('reopen_count', patch.reopenCount);
    add('first_event_at', patch.firstEventAt);
    add('last_event_at', patch.lastEventAt);
    fields.push('updated_at = ?', 'version = version + 1');
    params.push(now);
    const result = this.db
      .prepare(
        `UPDATE incidents SET ${fields.join(', ')} WHERE id = ? AND version = ? AND version >= 1`,
      )
      .run(...params, id, expectedVersion);
    return result.changes;
  }

  bumpVersion(id: string, now: string, expectedVersion?: number): number {
    if (expectedVersion === undefined) {
      return this.db
        .prepare('UPDATE incidents SET updated_at = ?, version = version + 1 WHERE id = ?')
        .run(now, id).changes;
    }
    return this.db
      .prepare('UPDATE incidents SET updated_at = ?, version = version + 1 WHERE id = ? AND version = ?')
      .run(now, id, expectedVersion).changes;
  }

  appendActivity(input: {
    id: string;
    incidentId: string;
    type: ActivityType;
    actorId: string | null;
    actorLabel: string;
    details: Record<string, unknown>;
    now: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO incident_activity (id, incident_id, type, actor_id, actor_label, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.incidentId,
        input.type,
        input.actorId,
        input.actorLabel,
        JSON.stringify(input.details),
        input.now,
      );
  }

  listActivity(incidentId: string, page: number, pageSize: number): Page<ActivityRecord> {
    const total = (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM incident_activity WHERE incident_id = ?')
        .get(incidentId) as { count: number }
    ).count;
    const offset = (page - 1) * pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM incident_activity WHERE incident_id = ?
         ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?`,
      )
      .all(incidentId, pageSize, offset) as ActivityRow[];
    return pageResult(rows.map(mapActivity), total, page, pageSize);
  }

  activityCount(incidentId: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM incident_activity WHERE incident_id = ?')
        .get(incidentId) as { count: number }
    ).count;
  }

  countByStatus(): Record<IncidentStatus, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM incidents GROUP BY status')
      .all() as Array<{ status: IncidentStatus; count: number }>;
    const result: Record<IncidentStatus, number> = { open: 0, acknowledged: 0, resolved: 0 };
    for (const row of rows) result[row.status] = row.count;
    return result;
  }

  countActiveBySeverity(): Record<Severity, number> {
    const rows = this.db
      .prepare(
        "SELECT severity, COUNT(*) AS count FROM incidents WHERE status IN ('open','acknowledged') GROUP BY severity",
      )
      .all() as Array<{ severity: Severity; count: number }>;
    const result: Record<Severity, number> = { info: 0, warning: 0, error: 0, critical: 0 };
    for (const row of rows) result[row.severity] = row.count;
    return result;
  }

  recent(limit = 6): IncidentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT i.*, u.name AS assigned_name FROM incidents i
         LEFT JOIN users u ON u.id = i.assigned_to
         ORDER BY i.updated_at DESC LIMIT ?`,
      )
      .all(limit) as IncidentRow[];
    return rows.map(mapIncident);
  }

  countResolvedSince(since: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM incidents WHERE status = 'resolved' AND resolved_at >= ?")
        .get(since) as { count: number }
    ).count;
  }

  averageAcknowledgeSeconds(since: string): number | null {
    const row = this.db
      .prepare(
        `SELECT AVG((julianday(acknowledged_at) - julianday(created_at)) * 86400.0) AS avg
         FROM incidents WHERE acknowledged_at IS NOT NULL AND created_at >= ?`,
      )
      .get(since) as { avg: number | null };
    return row.avg === null ? null : Math.round(row.avg);
  }

  averageResolveSeconds(since: string): number | null {
    const row = this.db
      .prepare(
        `SELECT AVG((julianday(resolved_at) - julianday(created_at)) * 86400.0) AS avg
         FROM incidents WHERE resolved_at IS NOT NULL AND created_at >= ?`,
      )
      .get(since) as { avg: number | null };
    return row.avg === null ? null : Math.round(row.avg);
  }
}
