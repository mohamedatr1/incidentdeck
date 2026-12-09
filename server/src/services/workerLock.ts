import crypto from 'node:crypto';
import type { Db } from '../db';
import { immediateTransaction } from '../db/transaction';

/**
 * Single-leader lock for the background rule worker, backed by a SQLite
 * row with a heartbeat expiry. Only the holder runs evaluation sweeps;
 * if it dies, the lock expires and another process takes over.
 */
export class WorkerLock {
  private readonly holder: string;

  constructor(
    private readonly db: Db,
    holderId?: string,
  ) {
    this.holder = holderId ?? crypto.randomUUID();
  }

  tryAcquire(now: Date, ttlMs: number): boolean {
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    return immediateTransaction(this.db, () => {
      const row = this.db
        .prepare('SELECT holder, expires_at FROM worker_locks WHERE name = ?')
        .get('rule-worker') as { holder: string; expires_at: string } | undefined;
      if (!row) {
        this.db
          .prepare('INSERT INTO worker_locks (name, holder, expires_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('rule-worker', this.holder, expiresAt, nowIso);
        return true;
      }
      if (row.holder === this.holder || row.expires_at <= nowIso) {
        this.db
          .prepare('UPDATE worker_locks SET holder = ?, expires_at = ?, updated_at = ? WHERE name = ?')
          .run(this.holder, expiresAt, nowIso, 'rule-worker');
        return true;
      }
      return false;
    });
  }

  release(): void {
    try {
      this.db.prepare('DELETE FROM worker_locks WHERE name = ? AND holder = ?').run('rule-worker', this.holder);
    } catch {
      // Best effort: the expiry still guarantees takeover.
    }
  }
}
