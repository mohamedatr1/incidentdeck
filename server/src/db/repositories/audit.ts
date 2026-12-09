import type { Db } from '../index';
import { decodeCursor, encodeCursor, pageResult, type Page } from '../../validation/schemas';

export interface AuditRecord {
  id: string;
  actorLabel: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

interface AuditRow {
  id: string;
  actor_label: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: string;
  created_at: string;
}

function mapAudit(row: AuditRow): AuditRecord {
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
    actorLabel: row.actor_label,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    details,
    createdAt: row.created_at,
  };
}

export interface AuditFilters {
  action?: string;
  actor?: string;
  q?: string;
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
  cursor?: string;
  limit?: number;
}

export class AuditRepository {
  constructor(private readonly db: Db) {}

  append(input: {
    id: string;
    actorLabel: string;
    action: string;
    targetType: string;
    targetId: string | null;
    details: Record<string, unknown>;
    now: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (id, actor_label, action, target_type, target_id, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.actorLabel,
        input.action,
        input.targetType,
        input.targetId,
        JSON.stringify(input.details),
        input.now,
      );
  }

  list(filters: AuditFilters): Page<AuditRecord> {
    const conditions: string[] = [];
    const params: string[] = [];
    if (filters.action) {
      conditions.push("action LIKE ? ESCAPE '\\'");
      params.push(`${filters.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (filters.actor) {
      conditions.push("actor_label LIKE ? ESCAPE '\\'");
      params.push(`%${filters.actor.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (filters.q) {
      conditions.push(
        "(target_id LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\')",
      );
      const escaped = filters.q.replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }
    if (filters.from) {
      conditions.push('created_at >= ?');
      params.push(filters.from);
    }
    if (filters.to) {
      conditions.push('created_at <= ?');
      params.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM audit_log ${where}`).get(...params) as {
        count: number;
      }
    ).count;
    if (filters.cursor !== undefined) {
      const limit = filters.limit ?? filters.pageSize;
      const position = decodeCursor(filters.cursor);
      const cursorConditions = [...conditions];
      const cursorParams: Array<string | number> = [...params];
      if (position) {
        cursorConditions.push('(created_at < ? OR (created_at = ? AND rowid < ?))');
        cursorParams.push(position.key, position.key, Number(position.id));
      }
      const cursorWhere = cursorConditions.length ? `WHERE ${cursorConditions.join(' AND ')}` : '';
      const rows = this.db
        .prepare(
          `SELECT *, rowid AS _rowid FROM audit_log ${cursorWhere} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(...cursorParams, limit + 1) as Array<AuditRow & { _rowid: number }>;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      return {
        items: pageRows.map(mapAudit),
        page: 1,
        pageSize: limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        nextCursor: hasMore && last ? encodeCursor(last.created_at, String(last._rowid)) : null,
      };
    }
    const offset = (filters.page - 1) * filters.pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_log ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, filters.pageSize, offset) as AuditRow[];
    return pageResult(rows.map(mapAudit), total, filters.page, filters.pageSize);
  }

  recent(limit = 8): AuditRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as AuditRow[];
    return rows.map(mapAudit);
  }

  countSince(since: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE created_at >= ?').get(since) as {
        count: number;
      }
    ).count;
  }
}
