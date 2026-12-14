import type { Db } from '../db';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { systemClock, type Clock } from './audit';
import { AuditService } from './audit';
import { AuthService } from './auth';
import { EventService } from './events';
import { IncidentService } from './incidents';
import { NotificationService } from './notify';
import { RealtimeHub } from './realtime';
import { OverviewService } from './overview';
import { RuleEngine } from './ruleEngine';
import { RuleService } from './rules';
import { ServiceDirectoryService } from './services';
import { SettingsService } from './settings';

export interface ServiceContainer {
  audit: AuditService;
  auth: AuthService;
  settings: SettingsService;
  directory: ServiceDirectoryService;
  events: EventService;
  incidents: IncidentService;
  realtime: RealtimeHub;
  rules: RuleService;
  ruleEngine: RuleEngine;
  overview: OverviewService;
}

export function createServices(
  db: Db,
  config: AppConfig,
  logger: Logger,
  clock: Clock = systemClock,
): ServiceContainer {
  const audit = new AuditService(db, clock);
  const auth = new AuthService(db, config, clock, audit);
  const settings = new SettingsService(db, clock, audit, config.sessionTtlMs);
  const directory = new ServiceDirectoryService(db, clock, audit);
  const realtime = new RealtimeHub();
  const events = new EventService(db, clock, audit, (event) => {
    // Full record so the dashboard can patch its caches immediately
    // (delta application) instead of refetching aggregates per event.
    realtime.publish({ type: 'event.created', data: { event } });
  }, config.metadataEncryptionKey);
  const notify = new NotificationService(
    () => settings.getWebhookUrl(),
    config.webhookSecret,
    logger,
    fetch,
    () => settings.getPagingProvider(),
    config.pagerDutyRoutingKey,
  );
  const incidents = new IncidentService(db, clock, audit, (event) => {
    // 'updated' (a further firing on an active incident) is realtime-only:
    // paging/webhook consumers only hear about created/resolved/reopened.
    if (event.type !== 'updated') void notify.notify(event);
    realtime.publish({
      type: `incident.${event.type}`,
      data: { incident: event.incident },
    });
  }, config.metadataEncryptionKey, () => settings.getMaxReopens());
  const rules = new RuleService(db, clock, audit, config.metadataEncryptionKey);
  const ruleEngine = new RuleEngine(
    db,
    clock,
    incidents,
    logger,
    () => settings.getReopenWindowSeconds(),
    config.metadataEncryptionKey,
    config.ruleLinkLimit,
    () => settings.getSuppressionWindowSeconds(),
  );
  const overview = new OverviewService(db, clock, () => settings.get().organizationName);
  return { audit, auth, settings, directory, events, incidents, rules, ruleEngine, overview, realtime };
}
