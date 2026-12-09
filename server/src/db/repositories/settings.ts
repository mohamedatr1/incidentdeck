import type { Db } from '../index';

export class SettingsRepository {
  constructor(private readonly db: Db) {}

  getAll(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  get(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  latestUpdatedAt(): string | null {
    const row = this.db.prepare('SELECT MAX(updated_at) AS updated FROM settings').get() as {
      updated: string | null;
    };
    return row.updated;
  }

  set(key: string, value: string, now: string, updatedBy: string | null): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(key, value, now, updatedBy);
  }
}
