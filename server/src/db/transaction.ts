import type { Db } from './index';

let savepointCounter = 0;

function runInSavepoint<T>(db: Db, fn: () => T): T {
  savepointCounter += 1;
  const name = `sp_${savepointCounter}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    } catch {
      // The savepoint may already have been rolled back by SQLite.
    }
    throw error;
  }
}

/**
 * Runs a write transaction in IMMEDIATE mode. The write lock is acquired before
 * reading, which prevents two concurrent read-then-write sequences from both
 * observing the same pre-update state. When a transaction is already active
 * (e.g. the atomic demo seed), the work joins it via a SAVEPOINT instead, so
 * nested service calls roll back independently without aborting the outer unit.
 */
export function immediateTransaction<T>(db: Db, fn: () => T): T {
  if (db.inTransaction) return runInSavepoint(db, fn);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction may already have been rolled back by SQLite.
    }
    throw error;
  }
}

export function deferredTransaction<T>(db: Db, fn: () => T): T {
  if (db.inTransaction) return runInSavepoint(db, fn);
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors; preserve the original failure.
    }
    throw error;
  }
}
