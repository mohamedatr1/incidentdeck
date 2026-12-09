import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/errors';
import type { Actor } from '../src/types';
import {
  createRuleInput,
  createTestContext,
  eventPayload,
  type TestContext,
} from './helpers';

const system: Actor = { kind: 'system', label: 'test-harness' };

async function contextWithIncident(): Promise<TestContext> {
  const ctx = await createTestContext();
  ctx.services.rules.create(
    ctx.users.admin,
    createRuleInput({ threshold: 1, windowSeconds: 120, cooldownSeconds: 300 }) as never,
  );
  ctx.services.events.ingest(system, eventPayload({ occurredAt: '2026-06-01T11:59:30.000Z' }));
  ctx.services.ruleEngine.evaluateService('checkout-api');
  return ctx;
}

describe('IncidentService lifecycle', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await contextWithIncident();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('rejects a stale version before mutating the incident', () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    try {
      ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version + 10);
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(409);
      expect((error as AppError).code).toBe('version_conflict');
      expect((error as AppError).details).toEqual({ currentVersion: incident.version });
    }
    expect(ctx.services.incidents.get(incident.id).status).toBe('open');
  });

  it('runs acknowledge, assign, note, severity change and resolve with an append-only timeline', () => {
    let incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;

    incident = ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version);
    expect(incident.status).toBe('acknowledged');
    expect(incident.acknowledgedAt).not.toBeNull();
    expect(incident.assignedTo).toBe(ctx.users.admin.id);
    expect(incident.version).toBe(2);

    incident = ctx.services.incidents.assign(
      incident.id,
      ctx.users.admin,
      incident.version,
      ctx.users.responder.id,
    );
    expect(incident.assignedTo).toBe(ctx.users.responder.id);
    expect(incident.assignedToName).toBe(ctx.users.responder.name);

    const noted = ctx.services.incidents.addNote(
      incident.id,
      ctx.users.responder,
      'Investigated upstream inventory latency; failover warmed up.',
      incident.version,
    );
    incident = noted.incident;
    expect(incident.version).toBe(4);

    incident = ctx.services.incidents.update(incident.id, ctx.users.admin, incident.version, {
      severity: 'critical',
    });
    expect(incident.severity).toBe('critical');

    incident = ctx.services.incidents.resolve(
      incident.id,
      ctx.users.responder,
      incident.version,
      'Rolled back the faulty deployment and verified checkout success rate for 15 minutes.',
    );
    expect(incident.status).toBe('resolved');
    expect(incident.resolutionSummary).toContain('Rolled back');
    expect(incident.version).toBe(6);

    const activity = ctx.services.incidents.activity(incident.id, 1, 50).items;
    expect(activity.map((entry) => entry.type)).toEqual([
      'incident_created',
      'alert_triggered',
      'incident_acknowledged',
      'responder_assigned',
      'responder_assigned',
      'note_added',
      'severity_changed',
      'incident_resolved',
    ]);
    expect(activity.find((entry) => entry.type === 'note_added')!.details.body).toContain('failover');
    expect(activity.find((entry) => entry.type === 'severity_changed')!.details).toMatchObject({
      from: 'error',
      to: 'critical',
    });

    const auditActions = ctx.db
      .prepare("SELECT action FROM audit_log WHERE action LIKE 'incident.%' ORDER BY rowid")
      .all() as Array<{ action: string }>;
    expect(auditActions.map((row) => row.action)).toContain('incident.resolved');
    expect(auditActions.map((row) => row.action)).toContain('incident.severity_changed');
  });

  it('rejects invalid transitions without changing state', () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    try {
      ctx.services.incidents.resolve(
        incident.id,
        ctx.users.admin,
        incident.version,
        'Attempted to skip acknowledgement.',
      );
      throw new Error('expected invalid transition');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(409);
      expect((error as AppError).code).toBe('invalid_transition');
    }
    expect(ctx.services.incidents.get(incident.id).status).toBe('open');

    const acknowledged = ctx.services.incidents.acknowledge(
      incident.id,
      ctx.users.admin,
      incident.version,
    );
    const resolved = ctx.services.incidents.resolve(
      incident.id,
      ctx.users.admin,
      acknowledged.version,
      'Acknowledged then resolved for the transition test.',
    );
    expect(resolved.status).toBe('resolved');
    expect(() =>
      ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, resolved.version),
    ).toThrow(/Cannot transition/);
  });

  it('allows manual reopen and preserves the previous resolution in the timeline', () => {
    let incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    incident = ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version);
    incident = ctx.services.incidents.resolve(
      incident.id,
      ctx.users.admin,
      incident.version,
      'Initial mitigation summary for reopen history.',
    );
    incident = ctx.services.incidents.reopen(
      incident.id,
      ctx.users.admin,
      incident.version,
      'Customer errors resumed after the mitigation was applied.',
    );
    expect(incident.status).toBe('open');
    expect(incident.resolvedAt).toBeNull();
    expect(incident.resolutionSummary).toBeNull();
    expect(incident.reopenCount).toBe(1);
    const reopenEntry = ctx.services.incidents
      .activity(incident.id, 1, 50)
      .items.find((entry) => entry.type === 'incident_reopened')!;
    expect(reopenEntry.details.previousResolution).toContain('Initial mitigation');
    expect(reopenEntry.details.automatic).toBe(false);
  });

  it('validates resolution summaries and notes inside the service layer', async () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    expect(() =>
      ctx.services.incidents.resolve(incident.id, ctx.users.admin, incident.version, 'no'),
    ).toThrow(/Resolution summary/);
    expect(() =>
      ctx.services.incidents.addNote(incident.id, ctx.users.admin, '   ', incident.version),
    ).toThrow(/Note/);
    expect(ctx.services.incidents.get(incident.id).status).toBe('open');
  });

  it('does not assign viewers as responders', () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    try {
      ctx.services.incidents.assign(
        incident.id,
        ctx.users.admin,
        incident.version,
        ctx.users.viewer.id,
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(400);
      expect((error as AppError).code).toBe('invalid_assignee');
    }
  });

  it('keeps incident activity and audit rows immutable at the database layer', () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    expect(() =>
      ctx.db
        .prepare('UPDATE incident_activity SET actor_label = ? WHERE incident_id = ?')
        .run('tampered', incident.id),
    ).toThrow(/append-only/i);
    expect(() =>
      ctx.db.prepare('DELETE FROM incident_activity WHERE incident_id = ?').run(incident.id),
    ).toThrow(/append-only/i);
    expect(() => ctx.db.prepare('UPDATE audit_log SET actor_label = ?').run('tampered')).toThrow(
      /append-only/i,
    );
    expect(() => ctx.db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/i);
  });

  it('preserves the original incident when a rule firing is suppressed during cooldown', () => {
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    ctx.clock.advanceSeconds(10);
    ctx.services.events.ingest(system, eventPayload({ occurredAt: ctx.clock.now().toISOString() }));
    const summary = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(summary.fired).toBe(0);
    const after = ctx.services.incidents.get(incident.id);
    expect(after.version).toBe(incident.version);
  });
});
