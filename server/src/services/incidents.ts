import type { Db } from '../db';
import { immediateTransaction } from '../db/transaction';
import { EventRepository } from '../db/repositories/events';
import { IncidentRepository, type IncidentFilters } from '../db/repositories/incidents';
import { RuleRepository } from '../db/repositories/rules';
import { ServiceRepository } from '../db/repositories/services';
import { UserRepository } from '../db/repositories/users';
import { AppError, conflict, notFound } from '../errors';
import {
  assertTransition,
  canAutoReopen,
  incidentFingerprint,
  InvalidIncidentTransitionError,
  severityRank,
} from '../domain/incidents';
import {
  newId,
  type Actor,
  type ActivityType,
  type AlertRule,
  type EventRecord,
  type IncidentRecord,
  type UserIdentity,
} from '../types';
import { AuditService, type Clock } from './audit';

function toActor(user: UserIdentity): Actor {
  return { kind: 'user', id: user.id, label: user.name };
}

function actorFields(actor: Actor): { actorId: string | null; actorLabel: string } {
  return actor.kind === 'user'
    ? { actorId: actor.id, actorLabel: actor.label }
    : { actorId: null, actorLabel: actor.label };
}

function transitionAppError(error: unknown): never {
  if (error instanceof InvalidIncidentTransitionError) {
    throw new AppError(409, 'invalid_transition', error.message, {
      from: error.from,
      to: error.to,
    });
  }
  throw error;
}

export interface IncidentEventNotification {
  type: 'created' | 'resolved' | 'reopened' | 'updated';
  incident: IncidentRecord;
}

export interface RaiseIncidentInput {
  rule: AlertRule;
  service: string;
  environment: string;
  eventCount: number;
  firstEventAt: string;
  matchingEvents: EventRecord[];
  reopenWindowSeconds: number;
}

export interface RaiseIncidentResult {
  incident: IncidentRecord | null;
  action: 'created' | 'updated' | 'reopened' | 'suppressed';
  reason?: string;
}

export class IncidentService {
  private readonly incidents: IncidentRepository;
  private readonly events: EventRepository;
  private readonly rules: RuleRepository;
  private readonly users: UserRepository;
  private readonly services: ServiceRepository;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly onIncidentEvent?: (event: IncidentEventNotification) => void,
    metadataKey: Buffer | null = null,
    private readonly getMaxReopens?: () => number,
  ) {
    this.incidents = new IncidentRepository(db);
    this.events = new EventRepository(db, metadataKey);
    this.rules = new RuleRepository(db);
    this.users = new UserRepository(db);
    this.services = new ServiceRepository(db);
  }

  list(filters: Omit<IncidentFilters, 'currentUserId'> & { currentUserId?: string }) {
    return this.incidents.list(filters);
  }

  findRecentActiveByServiceEnvironment(service: string, environment: string, since: string): IncidentRecord[] {
    return this.incidents.findRecentActiveByServiceEnvironment(service, environment, since);
  }

  get(id: string): IncidentRecord {
    const incident = this.incidents.findById(id);
    if (!incident) throw notFound('Incident not found');
    return incident;
  }

  activity(id: string, page: number, pageSize: number) {
    this.get(id);
    return this.incidents.listActivity(id, page, pageSize);
  }

  linkedEvents(id: string, page: number, pageSize: number) {
    this.get(id);
    return this.events.listForIncident(id, page, pageSize);
  }

  counts() {
    return {
      byStatus: this.incidents.countByStatus(),
      activeBySeverity: this.incidents.countActiveBySeverity(),
    };
  }

  acknowledge(id: string, user: UserIdentity, expectedVersion: number): IncidentRecord {
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      this.assertVersion(incident, expectedVersion);
      try {
        assertTransition(incident.status, 'acknowledged');
      } catch (error) {
        transitionAppError(error);
      }
      const autoAssign = incident.assignedTo === null;
      this.incidents.updateVersioned(
        id,
        expectedVersion,
        {
          status: 'acknowledged',
          acknowledgedAt: now,
          ...(autoAssign ? { assignedTo: user.id } : {}),
        },
        now,
      );
      this.appendActivity(id, 'incident_acknowledged', actor, {
        from: incident.status,
        to: 'acknowledged',
      }, now);
      if (autoAssign) {
        this.appendActivity(id, 'responder_assigned', actor, {
          assignedTo: { id: user.id, name: user.name },
          automatic: true,
        }, now);
      }
      this.auditIncident(actor, 'incident.acknowledged', id, { from: incident.status });
    });
    return this.get(id);
  }

  assign(
    id: string,
    user: UserIdentity,
    expectedVersion: number,
    assigneeId: string | null,
  ): IncidentRecord {
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    let assigneeName: string | null = null;
    if (assigneeId) {
      const assignee = this.users.findById(assigneeId);
      if (!assignee || assignee.disabled === 1) throw notFound('Assignee not found');
      if (assignee.role !== 'responder' && assignee.role !== 'admin') {
        throw new AppError(400, 'invalid_assignee', 'Only responders and administrators can be assigned');
      }
      assigneeName = assignee.name;
    }
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      this.assertVersion(incident, expectedVersion);
      if (incident.assignedTo === assigneeId) return;
      this.incidents.updateVersioned(id, expectedVersion, { assignedTo: assigneeId }, now);
      if (assigneeId) {
        this.appendActivity(id, 'responder_assigned', actor, {
          assignedTo: { id: assigneeId, name: assigneeName },
          previous: incident.assignedTo,
        }, now);
      } else {
        this.appendActivity(id, 'responder_unassigned', actor, {
          previous: incident.assignedTo,
        }, now);
      }
      this.auditIncident(actor, 'incident.assigned', id, {
        assigneeId,
        assigneeName,
      });
    });
    return this.get(id);
  }

  addNote(
    id: string,
    user: UserIdentity,
    body: string,
    expectedVersion?: number,
  ): { incident: IncidentRecord; activityId: string } {
    if (body.trim().length < 1 || body.length > 5000) {
      throw new AppError(400, 'validation_error', 'Note must be between 1 and 5000 characters');
    }
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    const activityId = newId('act');
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      if (expectedVersion !== undefined) this.assertVersion(incident, expectedVersion);
      this.incidents.appendActivity({
        id: activityId,
        incidentId: id,
        type: 'note_added',
        ...actorFields(actor),
        details: { body },
        now,
      });
      this.incidents.bumpVersion(id, now);
      this.auditIncident(actor, 'incident.note_added', id, { activityId });
    });
    return { incident: this.get(id), activityId };
  }

  resolve(
    id: string,
    user: UserIdentity,
    expectedVersion: number,
    resolutionSummary: string,
  ): IncidentRecord {
    if (resolutionSummary.trim().length < 5 || resolutionSummary.length > 4000) {
      throw new AppError(400, 'validation_error', 'Resolution summary must be between 5 and 4000 characters');
    }
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      this.assertVersion(incident, expectedVersion);
      try {
        assertTransition(incident.status, 'resolved');
      } catch (error) {
        transitionAppError(error);
      }
      const autoAssign = incident.assignedTo === null;
      this.incidents.updateVersioned(
        id,
        expectedVersion,
        {
          status: 'resolved',
          resolvedAt: now,
          resolutionSummary,
          ...(autoAssign ? { assignedTo: user.id } : {}),
        },
        now,
      );
      if (autoAssign) {
        this.appendActivity(id, 'responder_assigned', actor, {
          assignedTo: { id: user.id, name: user.name },
          automatic: true,
        }, now);
      }
      this.appendActivity(id, 'incident_resolved', actor, {
        summary: resolutionSummary,
        from: incident.status,
      }, now);
      this.auditIncident(actor, 'incident.resolved', id, {
        from: incident.status,
        resolutionSummary,
      });
    });
    const resolvedIncident = this.get(id);
    this.onIncidentEvent?.({ type: 'resolved', incident: resolvedIncident });
    return resolvedIncident;
  }

  reopen(
    id: string,
    user: UserIdentity,
    expectedVersion: number,
    reason: string,
  ): IncidentRecord {
    const maxReopens = this.getMaxReopens?.() ?? 0;
    if (reason.trim().length < 3 || reason.length > 1000) {
      throw new AppError(400, 'validation_error', 'Reopen reason must be between 3 and 1000 characters');
    }
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      this.assertVersion(incident, expectedVersion);
      try {
        assertTransition(incident.status, 'open');
      } catch (error) {
        transitionAppError(error);
      }
      if (maxReopens > 0 && incident.reopenCount >= maxReopens) {
        throw new AppError(409, 'reopen_limit_reached', 'This incident has reached the maximum number of reopens');
      }
      const reopenCount = incident.reopenCount + 1;
      this.incidents.updateVersioned(
        id,
        expectedVersion,
        {
          status: 'open',
          resolvedAt: null,
          resolutionSummary: null,
          acknowledgedAt: null,
          reopenCount,
        },
        now,
      );
      this.appendActivity(id, 'incident_reopened', actor, {
        reason,
        automatic: false,
        previousResolution: incident.resolutionSummary,
        reopenCount,
      }, now);
      this.auditIncident(actor, 'incident.reopened', id, {
        automatic: false,
        reason,
        reopenCount,
      });
    });
    const reopenedIncident = this.get(id);
    this.onIncidentEvent?.({ type: 'reopened', incident: reopenedIncident });
    return reopenedIncident;
  }

  update(
    id: string,
    user: UserIdentity,
    expectedVersion: number,
    patch: { title?: string; description?: string; severity?: IncidentRecord['severity'] },
  ): IncidentRecord {
    const actor = toActor(user);
    const now = this.clock.now().toISOString();
    immediateTransaction(this.db, () => {
      const incident = this.get(id);
      this.assertVersion(incident, expectedVersion);
      const changed: Array<'title' | 'description' | 'severity'> = [];
      if (patch.title !== undefined && patch.title !== incident.title) changed.push('title');
      if (patch.description !== undefined && patch.description !== incident.description) {
        changed.push('description');
      }
      if (patch.severity !== undefined && patch.severity !== incident.severity) {
        changed.push('severity');
      }
      if (changed.length === 0) return;
      this.incidents.updateVersioned(
        id,
        expectedVersion,
        {
          ...(changed.includes('title') ? { title: patch.title } : {}),
          ...(changed.includes('description') ? { description: patch.description } : {}),
          ...(changed.includes('severity') ? { severity: patch.severity } : {}),
        },
        now,
      );
      if (changed.includes('severity') && patch.severity) {
        this.appendActivity(id, 'severity_changed', actor, {
          from: incident.severity,
          to: patch.severity,
        }, now);
        this.auditIncident(actor, 'incident.severity_changed', id, {
          from: incident.severity,
          to: patch.severity,
        });
      }
      if (changed.includes('title') || changed.includes('description')) {
        this.appendActivity(id, 'incident_updated', actor, {
          fields: changed.filter((field) => field !== 'severity'),
          ...(changed.includes('title') ? { title: patch.title } : {}),
          ...(changed.includes('description') ? { description: patch.description } : {}),
        }, now);
        this.auditIncident(actor, 'incident.updated', id, {
          fields: changed.filter((field) => field !== 'severity'),
        });
      }
    });
    return this.get(id);
  }

  /**
   * Creates, updates, or automatically reopens an incident from a rule firing.
   * All checks and writes happen under one IMMEDIATE transaction so two firings
   * cannot create duplicate active incidents for a fingerprint.
   */
  raiseFromRule(input: RaiseIncidentInput): RaiseIncidentResult {
    const actor: Actor = { kind: 'system', label: 'rule-engine' };
    const nowDate = this.clock.now();
    const now = nowDate.toISOString();
    const fingerprint = incidentFingerprint(input.rule.id, input.service, input.environment);
    const latest = input.matchingEvents.at(-1);
    if (!latest) return { incident: null as never, action: 'suppressed', reason: 'no_events' };

    const raiseResult = immediateTransaction(this.db, () => {
      const lastTriggeredAt = this.rules.lastFiringAt(input.rule.id, fingerprint);
      if (lastTriggeredAt) {
        const elapsed = nowDate.getTime() - new Date(lastTriggeredAt).getTime();
        if (input.rule.cooldownSeconds > 0 && elapsed < input.rule.cooldownSeconds * 1000) {
          const incident = this.incidents.findActiveByFingerprint(fingerprint);
          return incident
            ? { incident, action: 'suppressed' as const, reason: 'cooldown_active' }
            : { incident: null as never, action: 'suppressed' as const, reason: 'cooldown_active' };
        }
        if (new Date(latest.occurredAt).getTime() <= new Date(lastTriggeredAt).getTime()) {
          const incident = this.incidents.findActiveByFingerprint(fingerprint);
          return incident
            ? { incident, action: 'suppressed' as const, reason: 'no_new_evidence' }
            : { incident: null as never, action: 'suppressed' as const, reason: 'no_new_evidence' };
        }
      }

      const eventIds = input.matchingEvents.map((event) => event.id);
      const active = this.incidents.findActiveByFingerprint(fingerprint);

      if (active) {
        const escalated = severityRank(input.rule.incidentSeverity) > severityRank(active.severity);
        this.incidents.updateVersioned(
          active.id,
          active.version,
          {
            lastEventAt: latest.occurredAt,
            ...(escalated ? { severity: input.rule.incidentSeverity } : {}),
          },
          now,
        );
        const linked = this.events.linkToIncident(active.id, eventIds, now);
        if (escalated) {
          this.appendActivity(active.id, 'severity_changed', actor, {
            from: active.severity,
            to: input.rule.incidentSeverity,
            automatic: true,
            ruleId: input.rule.id,
          }, now);
          this.auditIncident(actor, 'incident.severity_changed', active.id, {
            from: active.severity,
            to: input.rule.incidentSeverity,
            automatic: true,
          });
        }
        this.appendActivity(active.id, 'alert_triggered', actor, {
          ruleId: input.rule.id,
          ruleName: input.rule.name,
          eventCount: input.eventCount,
          windowSeconds: input.rule.windowSeconds,
          linkedEvents: linked,
          latestMessage: latest.message,
          latestSeverity: latest.severity,
        }, now);
        this.recordFiring(input, fingerprint, active.id, now);
        this.auditIncident(actor, 'incident.alert_triggered', active.id, {
          ruleId: input.rule.id,
          eventCount: input.eventCount,
        });
        return { incident: this.get(active.id), action: 'updated' as const };
      }

      const resolved = this.incidents.findLatestResolvedByFingerprint(fingerprint);
      const maxAutoReopens = this.getMaxReopens?.() ?? 0;
      if (
        resolved &&
        canAutoReopen(resolved.resolvedAt, nowDate, input.reopenWindowSeconds) &&
        (maxAutoReopens === 0 || resolved.reopenCount < maxAutoReopens)
      ) {
        const reopenCount = resolved.reopenCount + 1;
        const escalate = severityRank(input.rule.incidentSeverity) > severityRank(resolved.severity);
        this.incidents.updateVersioned(
          resolved.id,
          resolved.version,
          {
            status: 'open',
            resolvedAt: null,
            resolutionSummary: null,
            acknowledgedAt: null,
            reopenCount,
            lastEventAt: latest.occurredAt,
            ...(escalate ? { severity: input.rule.incidentSeverity } : {}),
          },
          now,
        );
        const linked = this.events.linkToIncident(resolved.id, eventIds, now);
        this.appendActivity(resolved.id, 'incident_reopened', actor, {
          reason: 'New qualifying events matched the alert rule within the reopen window',
          automatic: true,
          ruleId: input.rule.id,
          ruleName: input.rule.name,
          previousResolution: resolved.resolutionSummary,
          reopenCount,
        }, now);
        this.appendActivity(resolved.id, 'alert_triggered', actor, {
          ruleId: input.rule.id,
          ruleName: input.rule.name,
          eventCount: input.eventCount,
          windowSeconds: input.rule.windowSeconds,
          linkedEvents: linked,
          latestMessage: latest.message,
          latestSeverity: latest.severity,
        }, now);
        this.recordFiring(input, fingerprint, resolved.id, now);
        this.auditIncident(actor, 'incident.reopened', resolved.id, {
          automatic: true,
          ruleId: input.rule.id,
          reopenCount,
        });
        return { incident: this.get(resolved.id), action: 'reopened' as const };
      }

      const firstEventAt = input.firstEventAt;
      const serviceRow = this.services.findByName(input.service);
      let onCall: { id: string; name: string } | null = null;
      const rotation = serviceRow ? this.services.getRotation(serviceRow.id) : undefined;
      const candidateIds: string[] = [];
      if (rotation && rotation.userIds.length > 0) {
        const periodMs = Math.max(rotation.periodMinutes, 1) * 60_000;
        const elapsed = nowDate.getTime() - new Date(rotation.anchorAt).getTime();
        const index = elapsed >= 0
          ? Math.floor(elapsed / periodMs) % rotation.userIds.length
          : rotation.userIds.length - (Math.abs(Math.floor(elapsed / periodMs)) % rotation.userIds.length || 0) % rotation.userIds.length;
        candidateIds.push(rotation.userIds[index]!);
      }
      if (serviceRow?.on_call_user_id) candidateIds.push(serviceRow.on_call_user_id);
      for (const candidateId of candidateIds) {
        const candidate = this.users.findById(candidateId);
        if (
          candidate &&
          candidate.disabled !== 1 &&
          (candidate.role === 'admin' || candidate.role === 'responder')
        ) {
          onCall = { id: candidate.id, name: candidate.name };
          break;
        }
      }
      const incidentId = newId('inc');
      try {
        this.incidents.insert({
          id: incidentId,
          title: `${input.rule.name} — ${input.service}`,
          description: [
            `Rule "${input.rule.name}" matched ${input.eventCount} event(s) in ${input.rule.windowSeconds}s on ${input.service}/${input.environment}.`,
            `Latest: [${latest.severity}] ${latest.message}`,
          ]
            .join(' ')
            .slice(0, 4000),
          severity: input.rule.incidentSeverity,
          service: input.service,
          environment: input.environment,
          status: 'open',
          fingerprint,
          ruleId: input.rule.id,
          firstEventAt,
          lastEventAt: latest.occurredAt,
          assignedTo: onCall?.id ?? null,
          now,
        });
      } catch (error) {
        if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
          const raced = this.incidents.findActiveByFingerprint(fingerprint);
          if (raced) {
            return { incident: raced, action: 'suppressed' as const, reason: 'duplicate' };
          }
        }
        throw error;
      }
      const linked = this.events.linkToIncident(incidentId, eventIds, now);
      if (onCall) {
        this.appendActivity(incidentId, 'responder_assigned', actor, {
          assignedTo: { id: onCall.id, name: onCall.name },
          automatic: true,
          oncall: true,
        }, now);
      }
      this.appendActivity(incidentId, 'incident_created', actor, {
        ruleId: input.rule.id,
        ruleName: input.rule.name,
        threshold: input.rule.threshold,
        windowSeconds: input.rule.windowSeconds,
        eventCount: input.eventCount,
        environment: input.environment,
      }, now);
      this.appendActivity(incidentId, 'alert_triggered', actor, {
        ruleId: input.rule.id,
        ruleName: input.rule.name,
        eventCount: input.eventCount,
        windowSeconds: input.rule.windowSeconds,
        linkedEvents: linked,
        latestMessage: latest.message,
        latestSeverity: latest.severity,
      }, now);
      this.recordFiring(input, fingerprint, incidentId, now);
      this.auditIncident(actor, 'incident.created', incidentId, {
        ruleId: input.rule.id,
        service: input.service,
        environment: input.environment,
        eventCount: input.eventCount,
      });
      return { incident: this.get(incidentId), action: 'created' as const };
    });
    if (raiseResult.action === 'created' || raiseResult.action === 'reopened' || raiseResult.action === 'updated') {
      this.onIncidentEvent?.({ type: raiseResult.action, incident: raiseResult.incident });
    }
    return raiseResult;
  }

  private recordFiring(
    input: RaiseIncidentInput,
    fingerprint: string,
    incidentId: string,
    now: string,
  ): void {
    this.rules.insertFiring({
      id: newId('fire'),
      ruleId: input.rule.id,
      service: input.service,
      environment: input.environment,
      fingerprint,
      incidentId,
      triggeredAt: now,
      eventCount: input.eventCount,
      windowSeconds: input.rule.windowSeconds,
    });
  }

  private appendActivity(
    incidentId: string,
    type: ActivityType,
    actor: Actor,
    details: Record<string, unknown>,
    now: string,
  ): void {
    this.incidents.appendActivity({
      id: newId('act'),
      incidentId,
      type,
      ...actorFields(actor),
      details,
      now,
    });
  }

  private auditIncident(
    actor: Actor,
    action: string,
    incidentId: string,
    details: Record<string, unknown>,
  ): void {
    this.audit.append(actor, action, 'incident', incidentId, details);
  }

  private assertVersion(incident: IncidentRecord, expectedVersion: number): void {
    if (incident.version !== expectedVersion) {
      throw conflict(
        'This incident was updated by another request. Reload and try again.',
        'version_conflict',
        { currentVersion: incident.version },
      );
    }
  }
}
