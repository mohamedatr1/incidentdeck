import type { Db } from '../index';
import { newId } from '../../types';

export interface ServiceRow {
  id: string;
  name: string;
  display_name: string;
  description: string | null;
  owner_team: string | null;
  on_call_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface OnCallRotation {
  userIds: string[];
  periodMinutes: number;
  anchorAt: string;
}

export interface ServiceSummary {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  ownerTeam: string | null;
  onCallUserId: string | null;
  onCallUserName: string | null;
  onCallRotation: { userIds: string[]; periodMinutes: number } | null;
  createdAt: string;
  updatedAt: string;
  activeIncidentCount: number;
  eventCount24h: number;
  lastEventAt: string | null;
}

function parseRotation(
  userIdsJson: string | null | undefined,
  periodMinutes: number | null | undefined,
): { userIds: string[]; periodMinutes: number } | null {
  if (!userIdsJson || periodMinutes === null || periodMinutes === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(userIdsJson);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return { userIds: parsed.map(String), periodMinutes };
  } catch {
    return null;
  }
}

export class ServiceRepository {
  constructor(private readonly db: Db) {}

  findByName(name: string): ServiceRow | undefined {
    return this.db.prepare('SELECT * FROM services WHERE name = ? COLLATE NOCASE').get(name) as
      | ServiceRow
      | undefined;
  }

  findById(id: string): ServiceRow | undefined {
    return this.db.prepare('SELECT * FROM services WHERE id = ?').get(id) as ServiceRow | undefined;
  }

  ensure(name: string, now: string): ServiceRow {
    this.db
      .prepare(
        `INSERT INTO services (id, name, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO NOTHING`,
      )
      .run(newId('svc'), name, name, now, now);
    return this.findByName(name)!;
  }

  create(input: {
    id: string;
    name: string;
    displayName: string;
    description: string | null;
    ownerTeam: string | null;
    onCallUserId?: string | null;
    now: string;
  }): ServiceRow {
    this.db
      .prepare(
        `INSERT INTO services (id, name, display_name, description, owner_team, on_call_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.name,
        input.displayName,
        input.description,
        input.ownerTeam,
        input.onCallUserId ?? null,
        input.now,
        input.now,
      );
    return this.findById(input.id)!;
  }

  update(
    id: string,
    patch: {
      displayName?: string;
      description?: string | null;
      ownerTeam?: string | null;
      onCallUserId?: string | null;
    },
    now: string,
  ): void {
    const current = this.findById(id);
    if (!current) return;
    this.db
      .prepare(
        'UPDATE services SET display_name = ?, description = ?, owner_team = ?, on_call_user_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        patch.displayName ?? current.display_name,
        patch.description === undefined ? current.description : patch.description,
        patch.ownerTeam === undefined ? current.owner_team : patch.ownerTeam,
        patch.onCallUserId === undefined ? current.on_call_user_id : patch.onCallUserId,
        now,
        id,
      );
  }

  listWithStats(since: string): ServiceSummary[] {
    const rows = this.db
      .prepare(
        `SELECT s.*,
           (SELECT COUNT(*) FROM incidents i
             WHERE i.service = s.name AND i.status IN ('open', 'acknowledged')) AS active_incident_count,
           (SELECT COUNT(*) FROM events e
             WHERE e.service = s.name AND e.occurred_at >= ?) AS event_count_24h,
           (SELECT MAX(e.occurred_at) FROM events e WHERE e.service = s.name) AS last_event_at,
           (SELECT u.name FROM users u WHERE u.id = s.on_call_user_id) AS on_call_user_name,
           ocr.user_ids AS rotation_user_ids, ocr.period_minutes AS rotation_period_minutes
         FROM services s
         LEFT JOIN on_call_rotations ocr ON ocr.service_id = s.id
         ORDER BY active_incident_count DESC, event_count_24h DESC, s.name ASC`,
      )
      .all(since) as Array<
      ServiceRow & {
        active_incident_count: number;
        event_count_24h: number;
        last_event_at: string | null;
        on_call_user_name: string | null;
        rotation_user_ids: string | null;
        rotation_period_minutes: number | null;
      }
    >;
    return rows.map((row) => ({
      onCallRotation: parseRotation(row.rotation_user_ids, row.rotation_period_minutes),
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      description: row.description,
      ownerTeam: row.owner_team,
      onCallUserId: row.on_call_user_id,
      onCallUserName: row.on_call_user_name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      activeIncidentCount: row.active_incident_count,
      eventCount24h: row.event_count_24h,
      lastEventAt: row.last_event_at,
    }));
  }

  getRotation(serviceId: string): OnCallRotation | undefined {
    const row = this.db
      .prepare('SELECT user_ids, period_minutes, anchor_at FROM on_call_rotations WHERE service_id = ?')
      .get(serviceId) as { user_ids: string; period_minutes: number; anchor_at: string } | undefined;
    if (!row) return undefined;
    const parsed = parseRotation(row.user_ids, row.period_minutes);
    return parsed ? { ...parsed, anchorAt: row.anchor_at } : undefined;
  }

  upsertRotation(serviceId: string, rotation: Omit<OnCallRotation, 'anchorAt'>, anchorAt: string): void {
    this.db
      .prepare(
        `INSERT INTO on_call_rotations (service_id, user_ids, period_minutes, anchor_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(service_id) DO UPDATE SET
           user_ids = excluded.user_ids,
           period_minutes = excluded.period_minutes,
           anchor_at = excluded.anchor_at`,
      )
      .run(serviceId, JSON.stringify(rotation.userIds), rotation.periodMinutes, anchorAt);
  }

  deleteRotation(serviceId: string): void {
    this.db.prepare('DELETE FROM on_call_rotations WHERE service_id = ?').run(serviceId);
  }

  toSummary(row: ServiceRow): Omit<ServiceSummary, 'activeIncidentCount' | 'eventCount24h' | 'lastEventAt'> {
    return {
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      description: row.description,
      ownerTeam: row.owner_team,
      onCallUserId: row.on_call_user_id,
      onCallUserName: null,
      onCallRotation: null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
