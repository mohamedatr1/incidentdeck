import type { Db } from '../db';
import { EventRepository } from '../db/repositories/events';
import { RuleRepository } from '../db/repositories/rules';
import { evaluateRule, serviceMatchesPattern } from '../domain/rules';
import { incidentFingerprint } from '../domain/incidents';
import type { AlertRule } from '../types';
import type { Logger } from '../logger';
import type { Clock } from './audit';
import type { IncidentService } from './incidents';

export interface EvaluationSummary {
  rulesEvaluated: number;
  groupsEvaluated: number;
  fired: number;
  created: number;
  updated: number;
  reopened: number;
  suppressed: number;
  errors: number;
}

function emptySummary(): EvaluationSummary {
  return {
    rulesEvaluated: 0,
    groupsEvaluated: 0,
    fired: 0,
    created: 0,
    updated: 0,
    reopened: 0,
    suppressed: 0,
    errors: 0,
  };
}

export class RuleEngine {
  private readonly events: EventRepository;
  private readonly rules: RuleRepository;

  constructor(
    db: Db,
    private readonly clock: Clock,
    private readonly incidents: IncidentService,
    private readonly logger: Logger,
    private readonly getReopenWindowSeconds: () => number,
    metadataKey: Buffer | null = null,
    private readonly linkLimit = 100,
    private readonly getSuppressionWindowSeconds: () => number = () => 0,
  ) {
    this.events = new EventRepository(db, metadataKey);
    this.rules = new RuleRepository(db);
  }

  runOnce(nowOverride?: Date): EvaluationSummary {
    const now = nowOverride ?? this.clock.now();
    const summary = emptySummary();
    const enabledRules = [...this.rules.listEnabled()].sort((a, b) => b.priority - a.priority);
    for (const rule of enabledRules) {
      this.evaluateRule(rule, now, summary);
    }
    if (summary.fired > 0 || summary.errors > 0) {
      this.logger.info(
        { event: 'rule_evaluation', ...summary },
        'Rule evaluation completed',
      );
    }
    return summary;
  }

  evaluateService(service: string, nowOverride?: Date): EvaluationSummary {
    const now = nowOverride ?? this.clock.now();
    const summary = emptySummary();
    const rules = [...this.rules.listEnabled()].sort((a, b) => b.priority - a.priority);
    for (const rule of rules) {
      if (!serviceMatchesPattern(rule.servicePattern, service)) continue;
      this.evaluateRule(rule, now, summary, service);
    }
    return summary;
  }

  private evaluateRule(
    rule: AlertRule,
    now: Date,
    summary: EvaluationSummary,
    serviceFilter?: string,
  ): void {
    summary.rulesEvaluated += 1;
    const windowStart = new Date(now.getTime() - rule.windowSeconds * 1000).toISOString();
    const query = {
      servicePattern: rule.servicePattern,
      severities: rule.severities,
      eventTypes: rule.eventTypes,
      environments: rule.environments,
      windowStart,
      now: now.toISOString(),
    };
    let groups;
    try {
      groups = this.events.ruleMatchGroups(query, serviceFilter);
    } catch (error) {
      summary.errors += 1;
      this.logger.error(
        { err: error, ruleId: rule.id, event: 'rule_group_query_failed' },
        'Rule group query failed',
      );
      return;
    }

    for (const group of groups) {
      summary.groupsEvaluated += 1;
      try {
        const fingerprint = incidentFingerprint(rule.id, group.service, group.environment);
        const lastTriggeredAt = this.rules.lastFiringAt(rule.id, fingerprint);
        const evaluation = evaluateRule({
          rule,
          now,
          matchingEventCount: group.count,
          latestEventAt: group.latestEventAt,
          lastTriggeredAt,
        });
        if (!evaluation.shouldFire) continue;
        const suppressionWindow = this.getSuppressionWindowSeconds();
        if (suppressionWindow > 0) {
          const since = new Date(now.getTime() - suppressionWindow * 1000).toISOString();
          const recent = this.incidents.findRecentActiveByServiceEnvironment(
            group.service,
            group.environment,
            since,
          );
          const suppressedByHigher = recent.some((incident) => {
            if (!incident.ruleId || incident.ruleId === rule.id) return false;
            const other = this.rules.findById(incident.ruleId, true);
            return Boolean(other && other.priority > rule.priority);
          });
          if (suppressedByHigher) {
            summary.suppressed += 1;
            continue;
          }
        }
        const matchingEvents = this.events.matchEventsForRule(
          {
            ...query,
            servicePattern: group.service,
            environments: [group.environment],
          },
          this.linkLimit,
        );
        const result = this.incidents.raiseFromRule({
          rule,
          service: group.service,
          environment: group.environment,
          eventCount: group.count,
          firstEventAt: group.firstEventAt,
          matchingEvents,
          reopenWindowSeconds: rule.reopenWindowSeconds ?? this.getReopenWindowSeconds(),
        });
        if (result.action === 'suppressed') {
          summary.suppressed += 1;
          continue;
        }
        summary.fired += 1;
        if (result.action === 'created') summary.created += 1;
        if (result.action === 'updated') summary.updated += 1;
        if (result.action === 'reopened') summary.reopened += 1;
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          {
            err: error,
            ruleId: rule.id,
            service: group.service,
            environment: group.environment,
            event: 'rule_firing_failed',
          },
          'Rule firing failed',
        );
      }
    }
  }
}
