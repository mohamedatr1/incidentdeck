import type { Db } from '../index';
import { immediateTransaction } from '../transaction';

export interface RateLimitHit {
  count: number;
  windowStart: number;
}

/**
 * Database-backed fixed-window counters, shared across processes that
 * point at the same SQLite file (unlike express-rate-limit's in-memory
 * store, which is per-process).
 */
export class RateLimitRepository {
  constructor(private readonly db: Db) {}

  hit(bucket: string, subject: string, windowMs: number, nowMs: number): RateLimitHit {
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    return immediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO rate_limit_counters (bucket, subject, window_start, count)
           VALUES (?, ?, ?, 1)
           ON CONFLICT(bucket, subject, window_start)
           DO UPDATE SET count = count + 1`,
        )
        .run(bucket, subject, windowStart);
      // Opportunistic cleanup of finished windows for this subject.
      this.db
        .prepare('DELETE FROM rate_limit_counters WHERE bucket = ? AND subject = ? AND window_start < ?')
        .run(bucket, subject, windowStart);
      const row = this.db
        .prepare('SELECT count FROM rate_limit_counters WHERE bucket = ? AND subject = ? AND window_start = ?')
        .get(bucket, subject, windowStart) as { count: number };
      return { count: row.count, windowStart };
    });
  }

  decrement(bucket: string, subject: string, windowStart: number): void {
    this.db
      .prepare(
        `UPDATE rate_limit_counters SET count = MAX(count - 1, 0)
         WHERE bucket = ? AND subject = ? AND window_start = ?`,
      )
      .run(bucket, subject, windowStart);
  }
}
