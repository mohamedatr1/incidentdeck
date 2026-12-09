import type { Db } from '../db';
import { immediateTransaction } from '../db/transaction';

export interface PruneResult {
  matched: number;
  deleted: number;
}

/**
 * Deletes events older than the cutoff that are not linked to any incident.
 * Linked evidence is never pruned here: incidents, firings, activity and the
 * audit log are the record of record and are retained indefinitely (the
 * audit/activity tables are append-only by database trigger).
 */
export function pruneUnlinkedEvents(db: Db, olderThanIso: string, apply: boolean): PruneResult {
  const matched = (
    db
      .prepare(
        `SELECT COUNT(*) AS count FROM events
         WHERE occurred_at < ? AND id NOT IN (SELECT event_id FROM incident_events)`,
      )
      .get(olderThanIso) as { count: number }
  ).count;
  if (!apply || matched === 0) return { matched, deleted: 0 };
  const deleted = immediateTransaction(db, () => {
    const result = db
      .prepare(
        `DELETE FROM events
         WHERE occurred_at < ? AND id NOT IN (SELECT event_id FROM incident_events)`,
      )
      .run(olderThanIso);
    return result.changes;
  });
  return { matched, deleted };
}
