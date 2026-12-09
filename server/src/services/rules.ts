import type { Db } from '../db';
import { EventRepository } from '../db/repositories/events';
import { RuleRepository, type RuleWriteInput } from '../db/repositories/rules';
import { AppError, conflict, notFound } from '../errors';
import { serviceMatchesPattern } from '../domain/rules';
import type { AlertRule, UserIdentity } from '../types';
import { newId } from '../types';
import type { z } from 'zod';
import type { ruleCreateSchema, ruleUpdateSchema } from '../validation/schemas';
import { AuditService, type Clock } from './audit';

type RuleCreateInput = z.infer<typeof ruleCreateSchema>;
type RuleUpdateInput = z.infer<typeof ruleUpdateSchema>;

export class RuleService {
  private readonly rules: RuleRepository;
  private readonly events: EventRepository;

  constructor(
    db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    metadataKey: Buffer | null = null,
  ) {
    this.rules = new RuleRepository(db);
    this.events = new EventRepository(db, metadataKey);
  }

  list(filters: {
    enabled?: boolean;
    includeDeleted?: boolean;
    deletedOnly?: boolean;
    q?: string;
    page: number;
    pageSize: number;
  }) {
    return this.rules.list(filters);
  }

  get(id: string): AlertRule {
    const rule = this.rules.findById(id);
    if (!rule) throw notFound('Alert rule not found');
    return rule;
  }

  create(actor: UserIdentity, input: RuleCreateInput): AlertRule {
    const now = this.clock.now().toISOString();
    const rule = this.rules.create({
      ...this.normalize(input),
      id: newId('rule'),
      createdBy: actor.id,
      now,
    });
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'rule.created',
      'alert_rule',
      rule.id,
      { name: rule.name, threshold: rule.threshold, windowSeconds: rule.windowSeconds },
    );
    return rule;
  }

  update(actor: UserIdentity, id: string, patch: RuleUpdateInput): AlertRule {
    const current = this.get(id);
    const merged: RuleWriteInput = {
      name: patch.name ?? current.name,
      description: patch.description === undefined ? current.description : patch.description,
      servicePattern: patch.servicePattern ?? current.servicePattern,
      severities: patch.severities ?? current.severities,
      eventTypes:
        patch.eventTypes === undefined
          ? current.eventTypes
          : patch.eventTypes && patch.eventTypes.length > 0
            ? patch.eventTypes
            : null,
      environments:
        patch.environments === undefined
          ? current.environments
          : patch.environments && patch.environments.length > 0
            ? patch.environments
            : null,
      threshold: patch.threshold ?? current.threshold,
      windowSeconds: patch.windowSeconds ?? current.windowSeconds,
      cooldownSeconds: patch.cooldownSeconds ?? current.cooldownSeconds,
      reopenWindowSeconds:
        patch.reopenWindowSeconds === undefined ? current.reopenWindowSeconds : patch.reopenWindowSeconds,
      priority: patch.priority ?? current.priority,
      incidentSeverity: patch.incidentSeverity ?? current.incidentSeverity,
      enabled: patch.enabled ?? current.enabled,
    };
    this.rules.update(id, merged, this.clock.now().toISOString());
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'rule.updated',
      'alert_rule',
      id,
      { fields: Object.keys(patch) },
    );
    return this.get(id);
  }

  setEnabled(actor: UserIdentity, id: string, enabled: boolean): AlertRule {
    return this.update(actor, id, { enabled });
  }

  delete(actor: UserIdentity, id: string): void {
    this.get(id);
    const deleted = this.rules.softDelete(id, this.clock.now().toISOString());
    if (!deleted) throw notFound('Alert rule not found');
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'rule.deleted',
      'alert_rule',
      id,
      {},
    );
  }

  restore(actor: UserIdentity, id: string): AlertRule {
    const archived = this.rules.findById(id, true);
    if (!archived) throw notFound('Alert rule not found');
    if (!archived.deletedAt) {
      throw new AppError(409, 'rule_not_archived', 'Only an archived rule can be restored');
    }
    void conflict;
    const restored = this.rules.restore(id, this.clock.now().toISOString());
    if (!restored) throw notFound('Alert rule not found');
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'rule.restored',
      'alert_rule',
      id,
      { name: archived.name },
    );
    return this.get(id);
  }

  test(id: string): {
    ruleId: string;
    windowSeconds: number;
    threshold: number;
    matchingEventCount: number;
    conditionMet: boolean;
    latestEventAt: string | null;
    windowStart: string;
  } {
    const rule = this.get(id);
    const now = this.clock.now();
    const windowStart = new Date(now.getTime() - rule.windowSeconds * 1000).toISOString();
    const stats = this.events.ruleMatchStats({
      servicePattern: rule.servicePattern,
      severities: rule.severities,
      eventTypes: rule.eventTypes,
      environments: rule.environments,
      windowStart,
      now: now.toISOString(),
    });
    return {
      ruleId: rule.id,
      windowSeconds: rule.windowSeconds,
      threshold: rule.threshold,
      matchingEventCount: stats.count,
      conditionMet: stats.count >= rule.threshold,
      latestEventAt: stats.latestEventAt,
      windowStart,
    };
  }

  listEnabledForService(service: string): AlertRule[] {
    return this.rules.listEnabled().filter((rule) => serviceMatchesPattern(rule.servicePattern, service));
  }

  private normalize(input: RuleCreateInput): RuleWriteInput {
    return {
      name: input.name,
      description: input.description ?? null,
      servicePattern: input.servicePattern,
      severities: input.severities,
      eventTypes: input.eventTypes && input.eventTypes.length > 0 ? input.eventTypes : null,
      environments:
        input.environments && input.environments.length > 0 ? input.environments : null,
      threshold: input.threshold,
      windowSeconds: input.windowSeconds,
      cooldownSeconds: input.cooldownSeconds,
      reopenWindowSeconds: input.reopenWindowSeconds ?? null,
      priority: input.priority ?? 0,
      incidentSeverity: input.incidentSeverity,
      enabled: input.enabled,
    };
  }
}
