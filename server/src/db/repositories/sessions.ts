import type { Db } from '../index';
import type { Role } from '../../types';

export interface SessionRecord {
  id: string;
  userId: string;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  userEmail: string;
  userName: string;
  userRole: Role;
  userDisabled: number;
}

export class SessionRepository {
  constructor(private readonly db: Db) {}

  create(input: {
    id: string;
    userId: string;
    csrfToken: string;
    createdAt: string;
    expiresAt: string;
    userAgent: string | null;
    ip: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, csrf_token, created_at, expires_at, last_seen_at, user_agent, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.userId,
        input.csrfToken,
        input.createdAt,
        input.expiresAt,
        input.createdAt,
        input.userAgent,
        input.ip,
      );
  }

  findWithUser(tokenHash: string): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT s.id, s.user_id AS userId, s.csrf_token AS csrfToken, s.created_at AS createdAt,
                s.expires_at AS expiresAt, s.last_seen_at AS lastSeenAt,
                u.email AS userEmail, u.name AS userName, u.role AS userRole, u.disabled AS userDisabled
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ?`,
      )
      .get(tokenHash) as SessionRecord | undefined;
    return row;
  }

  touch(id: string, at: string): void {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(at, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteAllForUser(userId: string, exceptId?: string): void {
    if (exceptId) {
      this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, exceptId);
    } else {
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    }
  }

  deleteExpired(now: string): number {
    const result = this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    return result.changes;
  }
}
