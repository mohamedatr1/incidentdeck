import type { Db } from '../index';
import type { EventRecord, Severity } from '../../types';
import { patternToSqlLike } from '../../domain/rules';
import { decodeCursor, encodeCursor, pageResult, type Page } from '../../validation/schemas';
import { decryptText, encryptText } from '../../services/cryptoKey';

const ENCRYPTED_METADATA_KEY = '__incidentdeck_enc_v1';

interface EventRow {
  id: string;
  service: string;
  event_type: string;
  severity: Severity;
  message: string;
  occurred_at: string;
  environment: string;
  metadata: string | null;
  idempotency_key: string;
  received_at: string;
  api_key_id: string | null;
}

function mapEvent(row: EventRow, metadataKey?: Buffer | null): EventRecord {
  let metadata: Record<string, unknown> | null = null;
  if (row.metadata) {
    try {
      const parsed: unknown = JSON.parse(row.metadata);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const encrypted = record[ENCRYPTED_METADATA_KEY];
        if (typeof encrypted === 'string' && Object.keys(record).length === 1) {
          metadata = metadataKey
            ? (JSON.parse(decryptText(metadataKey, encrypted)) as Record<string, unknown>)
            : null;
        } else {
          metadata = record;
        }
      }
    } catch {
      metadata = null;
    }
  }
  return {
    id: row.id,
    service: row.service,
    eventType: row.event_type,
    severity: row.severity,
    message: row.message,
    occurredAt: row.occurred_at,
    environment: row.environment,
    metadata,
    idempotencyKey: row.idempotency_key,
    receivedAt: row.received_at,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export interface EventListFilters {
  service?: string;
  severity?: Severity;
  eventType?: string;
  environment?: string;
  q?: string;
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
  cursor?: string;
  limit?: number;
}

export interface RuleMatchQuery {
  servicePattern: string;
  severities: Severity[];
  eventTypes: string[] | null;
  environments: string[] | null;
  windowStart: string;
  now: string;
}

export interface RuleMatchStats {
  count: number;
  latestEventAt: string | null;
}

export class EventRepository {
  constructor(
    private readonly db: Db,
    private readonly metadataKey: Buffer | null = null,
  ) {}

  insert(input: {
    id: string;
    service: string;
    eventType: string;
    severity: Severity;
    message: string;
    occurredAt: string;
    environment: string;
    metadata: Record<string, unknown> | null;
    idempotencyKey: string;
    receivedAt: string;
    ingestedBy: string;
    apiKeyId?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO events
          (id, service, event_type, severity, message, occurred_at, environment, metadata, idempotency_key, received_at, ingested_by, api_key_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.service,
        input.eventType,
        input.severity,
        input.message,
        input.occurredAt,
        input.environment,
        input.metadata
          ? this.metadataKey
            ? JSON.stringify({ [ENCRYPTED_METADATA_KEY]: encryptText(this.metadataKey, JSON.stringify(input.metadata)) })
            : JSON.stringify(input.metadata)
          : null,
        input.idempotencyKey,
        input.receivedAt,
        input.ingestedBy,
        input.apiKeyId ?? null,
      );
  }

  findByIdempotencyKey(key: string, apiKeyId?: string | null): EventRecord | undefined {
    const row = apiKeyId
      ? (this.db
          .prepare('SELECT * FROM events WHERE api_key_id = ? AND idempotency_key = ?')
          .get(apiKeyId, key) as EventRow | undefined)
      : (this.db
          .prepare('SELECT * FROM events WHERE api_key_id IS NULL AND idempotency_key = ?')
          .get(key) as EventRow | undefined);
    return row ? mapEvent(row, this.metadataKey) : undefined;
  }

  findById(id: string): EventRecord | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    return row ? mapEvent(row, this.metadataKey) : undefined;
  }

  list(filters: EventListFilters): Page<EventRecord> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filters.service) {
      conditions.push('service = ?');
      params.push(filters.service);
    }
    if (filters.severity) {
      conditions.push('severity = ?');
      params.push(filters.severity);
    }
    if (filters.eventType) {
      conditions.push('event_type = ?');
      params.push(filters.eventType);
    }
    if (filters.environment) {
      conditions.push('environment = ?');
      params.push(filters.environment);
    }
    if (filters.q) {
      const term = filters.q.trim();
      if (term.length >= 3) {
        // FTS5 trigram phrase search: substring semantics, indexed.
        conditions.push("rowid IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)");
        params.push(`"${term.replace(/"/g, '""')}"`);
      } else {
        conditions.push("message LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(term)}%`);
      }
    }
    if (filters.from) {
      conditions.push('occurred_at >= ?');
      params.push(filters.from);
    }
    if (filters.to) {
      conditions.push('occurred_at <= ?');
      params.push(filters.to);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM events ${where}`).get(...params) as {
        count: number;
      }
    ).count;

    if (filters.cursor !== undefined) {
      const limit = filters.limit ?? filters.pageSize;
      const position = decodeCursor(filters.cursor);
      const cursorConditions = [...conditions];
      const cursorParams: Array<string | number> = [...params];
      if (position) {
        cursorConditions.push('(occurred_at < ? OR (occurred_at = ? AND id < ?))');
        cursorParams.push(position.key, position.key, position.id);
      }
      const cursorWhere = cursorConditions.length ? `WHERE ${cursorConditions.join(' AND ')}` : '';
      const rows = this.db
        .prepare(`SELECT * FROM events ${cursorWhere} ORDER BY occurred_at DESC, id DESC LIMIT ?`)
        .all(...cursorParams, limit + 1) as EventRow[];
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => mapEvent(row, this.metadataKey));
      const last = items.at(-1);
      return {
        items,
        page: 1,
        pageSize: limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        nextCursor: hasMore && last ? encodeCursor(last.occurredAt, last.id) : null,
      };
    }

    const offset = (filters.page - 1) * filters.pageSize;
    const rows = this.db
      .prepare(
        `SELECT * FROM events ${where} ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, filters.pageSize, offset) as EventRow[];
    return pageResult(rows.map((row) => mapEvent(row, this.metadataKey)), total, filters.page, filters.pageSize);
  }

  ruleMatchQuery(query: RuleMatchQuery): { sql: string; params: Array<string> } {
    const conditions = ["service LIKE ? ESCAPE '\\'", 'occurred_at >= ?', 'occurred_at <= ?'];
    const params: string[] = [patternToSqlLike(query.servicePattern), query.windowStart, query.now];
    if (query.severities.length > 0) {
      conditions.push(`severity IN (${query.severities.map(() => '?').join(', ')})`);
      params.push(...query.severities);
    }
    if (query.eventTypes && query.eventTypes.length > 0) {
      conditions.push(`event_type IN (${query.eventTypes.map(() => '?').join(', ')})`);
      params.push(...query.eventTypes);
    }
    if (query.environments && query.environments.length > 0) {
      conditions.push(`environment IN (${query.environments.map(() => '?').join(', ')})`);
      params.push(...query.environments);
    }
    return { sql: conditions.join(' AND '), params };
  }

  ruleMatchStats(query: RuleMatchQuery): RuleMatchStats {
    const { sql, params } = this.ruleMatchQuery(query);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count, MAX(occurred_at) AS latest FROM events WHERE ${sql}`)
      .get(...params) as { count: number; latest: string | null };
    return { count: row.count, latestEventAt: row.latest };
  }

  ruleMatchGroups(
    query: RuleMatchQuery,
    serviceFilter?: string,
  ): Array<{
    service: string;
    environment: string;
    count: number;
    latestEventAt: string;
    firstEventAt: string;
  }> {
    const built = this.ruleMatchQuery(query);
    const extra = serviceFilter ? ' AND service = ?' : '';
    const params = serviceFilter ? [...built.params, serviceFilter] : built.params;
    return this.db
      .prepare(
        `SELECT service, environment, COUNT(*) AS count, MAX(occurred_at) AS latestEventAt,
                MIN(occurred_at) AS firstEventAt
         FROM events WHERE ${built.sql}${extra}
         GROUP BY service, environment
         ORDER BY service ASC, environment ASC`,
      )
      .all(...params) as Array<{
      service: string;
      environment: string;
      count: number;
      latestEventAt: string;
      firstEventAt: string;
    }>;
  }

  matchEventsForRule(query: RuleMatchQuery, limit = 100): EventRecord[] {
    const { sql, params } = this.ruleMatchQuery(query);
    const rows = this.db
      .prepare(
        `SELECT * FROM events WHERE ${sql} ORDER BY occurred_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit) as EventRow[];
    return rows.map((row) => mapEvent(row, this.metadataKey)).reverse();
  }

  linkToIncident(incidentId: string, eventIds: string[], now: string): number {
    if (eventIds.length === 0) return 0;
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO incident_events (incident_id, event_id, linked_at) VALUES (?, ?, ?)',
    );
    let linked = 0;
    for (const eventId of eventIds) {
      linked += insert.run(incidentId, eventId, now).changes;
    }
    return linked;
  }

  listForIncident(
    incidentId: string,
    page: number,
    pageSize: number,
  ): Page<EventRecord> {
    const total = (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM incident_events WHERE incident_id = ?')
        .get(incidentId) as { count: number }
    ).count;
    const offset = (page - 1) * pageSize;
    const rows = this.db
      .prepare(
        `SELECT e.* FROM incident_events ie
         JOIN events e ON e.id = ie.event_id
         WHERE ie.incident_id = ?
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(incidentId, pageSize, offset) as EventRow[];
    return pageResult(rows.map((row) => mapEvent(row, this.metadataKey)), total, page, pageSize);
  }

  countForIncident(incidentId: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM incident_events WHERE incident_id = ?')
        .get(incidentId) as { count: number }
    ).count;
  }

  serviceOptions(): Array<{ service: string; eventCount: number }> {
    return this.db
      .prepare(
        `SELECT service, COUNT(*) AS eventCount FROM events
         GROUP BY service ORDER BY eventCount DESC, service ASC LIMIT 100`,
      )
      .all() as Array<{ service: string; eventCount: number }>;
  }
}
