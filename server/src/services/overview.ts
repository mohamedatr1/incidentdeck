import type { Db } from '../db';
import { IncidentRepository } from '../db/repositories/incidents';
import { OverviewRepository } from '../db/repositories/overview';
import { RuleRepository } from '../db/repositories/rules';
import { ServiceRepository } from '../db/repositories/services';
import type { Severity } from '../types';
import type { Clock } from './audit';

export interface OverviewView {
  generatedAt: string;
  organizationName: string;
  services: number;
  activeIncidents: number;
  countsByStatus: Record<'open' | 'acknowledged' | 'resolved', number>;
  resolvedLast24h: number;
  activeBySeverity: Record<Severity, number>;
  events24h: number;
  eventsPrevious24h: number;
  eventsBySeverity24h: Record<Severity, number>;
  hourlyEvents: Array<{ hour: string; count: number }>;
  topServices: Array<{ service: string; count: number }>;
  firings24h: number;
  enabledRules: number;
  auditEvents24h: number;
  mttaSeconds: number | null;
  mttrSeconds: number | null;
  recentIncidents: ReturnType<IncidentRepository['recent']>;
}

export class OverviewService {
  private readonly incidents: IncidentRepository;
  private readonly overview: OverviewRepository;
  private readonly rules: RuleRepository;
  private readonly directory: ServiceRepository;

  constructor(
    db: Db,
    private readonly clock: Clock,
    private readonly organizationName: () => string,
  ) {
    this.incidents = new IncidentRepository(db);
    this.overview = new OverviewRepository(db);
    this.rules = new RuleRepository(db);
    this.directory = new ServiceRepository(db);
  }

  /** Minimal unauthenticated status surface: names and counts only. */
  publicStatus() {
    const now = this.clock.now();
    const since24h = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const services = this.directory.listWithStats(since24h);
    const activeIncidents = services.reduce((sum, service) => sum + service.activeIncidentCount, 0);
    return {
      organizationName: this.organizationName(),
      generatedAt: now.toISOString(),
      status: activeIncidents > 0 ? ('degraded' as const) : ('operational' as const),
      totals: { services: services.length, activeIncidents },
      services: services.map((service) => ({
        name: service.name,
        displayName: service.displayName,
        status: service.activeIncidentCount > 0 ? ('degraded' as const) : ('operational' as const),
        activeIncidents: service.activeIncidentCount,
      })),
    };
  }

  get(): OverviewView {
    const now = this.clock.now();
    const since24h = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const since48h = new Date(now.getTime() - 48 * 3_600_000).toISOString();
    const since30d = new Date(now.getTime() - 30 * 24 * 3_600_000).toISOString();
    const current = this.overview.eventSeverityCounts(since24h);
    const previous = this.overview.eventSeverityCounts(since48h, since24h);
    const statusCounts = this.incidents.countByStatus();

    const chartStart = new Date(now);
    chartStart.setUTCMinutes(0, 0, 0);
    chartStart.setUTCHours(chartStart.getUTCHours() - 23);
    const hourly = new Map(
      this.overview.hourlyEventCounts(chartStart.toISOString()).map((row) => [row.hour, row.count]),
    );
    const hourlyEvents = Array.from({ length: 24 }, (_, index) => {
      const hour = new Date(chartStart.getTime() + index * 3_600_000).toISOString();
      const key = `${hour.slice(0, 13)}:00:00Z`;
      return { hour: key, count: hourly.get(key) ?? 0 };
    });

    return {
      generatedAt: now.toISOString(),
      organizationName: this.organizationName(),
      services: this.overview.serviceCount(),
      activeIncidents: statusCounts.open + statusCounts.acknowledged,
      countsByStatus: statusCounts,
      resolvedLast24h: this.incidents.countResolvedSince(since24h),
      activeBySeverity: this.incidents.countActiveBySeverity(),
      events24h: current.total,
      eventsPrevious24h: previous.total,
      eventsBySeverity24h: current.bySeverity,
      hourlyEvents,
      topServices: this.overview.topServices(since24h, 5),
      firings24h: this.overview.firingCount(since24h),
      enabledRules: this.rules.countEnabled(),
      auditEvents24h: this.overview.auditCount(since24h),
      mttaSeconds: this.incidents.averageAcknowledgeSeconds(since30d),
      mttrSeconds: this.incidents.averageResolveSeconds(since30d),
      recentIncidents: this.incidents.recent(6),
    };
  }
}
