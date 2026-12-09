import type { Db } from '../index';
import type { Severity } from '../../types';

export interface OverviewAggregates {
  eventCount24h: number;
  eventsBySeverity24h: Record<Severity, number>;
  hourlyEventCounts: Array<{ hour: string; count: number }>;
  topServices24h: Array<{ service: string; count: number }>;
  firingCount24h: number;
  enabledRuleCount: number;
  auditCount24h: number;
  serviceCount: number;
  trends: {
    eventCountPrevious24h: number;
    previousWindowSeverity: Record<Severity, number>;
  };
}

export class OverviewRepository {
  constructor(private readonly db: Db) {}

  serviceCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM services').get() as { count: number })
      .count;
  }

  eventSeverityCounts(since: string, until?: string): { total: number; bySeverity: Record<Severity, number> } {
    const conditions = ['occurred_at >= ?'];
    const params: string[] = [since];
    if (until) {
      conditions.push('occurred_at < ?');
      params.push(until);
    }
    const rows = this.db
      .prepare(
        `SELECT severity, COUNT(*) AS count FROM events WHERE ${conditions.join(' AND ')} GROUP BY severity`,
      )
      .all(...params) as Array<{ severity: Severity; count: number }>;
    const bySeverity: Record<Severity, number> = { info: 0, warning: 0, error: 0, critical: 0 };
    let total = 0;
    for (const row of rows) {
      bySeverity[row.severity] = row.count;
      total += row.count;
    }
    return { total, bySeverity };
  }

  hourlyEventCounts(since: string): Array<{ hour: string; count: number }> {
    return this.db
      .prepare(
        `SELECT strftime('%Y-%m-%dT%H:00:00Z', occurred_at) AS hour, COUNT(*) AS count
         FROM events WHERE occurred_at >= ?
         GROUP BY hour ORDER BY hour ASC`,
      )
      .all(since) as Array<{ hour: string; count: number }>;
  }

  topServices(since: string, limit = 5): Array<{ service: string; count: number }> {
    return this.db
      .prepare(
        `SELECT service, COUNT(*) AS count FROM events WHERE occurred_at >= ?
         GROUP BY service ORDER BY count DESC, service ASC LIMIT ?`,
      )
      .all(since, limit) as Array<{ service: string; count: number }>;
  }

  firingCount(since: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS count FROM alert_firings WHERE triggered_at >= ?').get(since) as {
        count: number;
      }
    ).count;
  }

  auditCount(since: string): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE created_at >= ?').get(since) as {
        count: number;
      }
    ).count;
  }
}
