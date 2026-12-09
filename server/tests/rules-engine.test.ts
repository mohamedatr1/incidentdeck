import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '../src/types';
import {
  createRuleInput,
  createTestContext,
  eventPayload,
  type TestContext,
} from './helpers';

const system: Actor = { kind: 'system', label: 'test-harness' };

function createRule(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return ctx.services.rules.create(ctx.users.admin, createRuleInput(overrides) as never);
}

function ingest(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return ctx.services.events.ingest(system, eventPayload(overrides));
}

describe('alert rules and rule engine', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('creates, updates, tests and archives a rule with audit records', () => {
    const rule = createRule(ctx);
    expect(rule.threshold).toBe(3);
    expect(rule.enabled).toBe(true);
    const updated = ctx.services.rules.update(ctx.users.admin, rule.id, {
      threshold: 7,
      enabled: false,
    });
    expect(updated.threshold).toBe(7);
    expect(updated.enabled).toBe(false);
    ctx.services.rules.delete(ctx.users.admin, rule.id);
    expect(() => ctx.services.rules.get(rule.id)).toThrow(/not found/i);
    const deleted = ctx.db
      .prepare('SELECT deleted_at FROM alert_rules WHERE id = ?')
      .get(rule.id) as { deleted_at: string | null };
    expect(deleted.deleted_at).not.toBeNull();
    const actions = ctx.db
      .prepare("SELECT action FROM audit_log WHERE action LIKE 'rule.%' ORDER BY rowid")
      .all() as Array<{ action: string }>;
    expect(actions.map((row) => row.action)).toEqual([
      'rule.created',
      'rule.updated',
      'rule.deleted',
    ]);
  });

  it('counts matching events for a dry-run test without creating an incident', () => {
    const rule = createRule(ctx, { threshold: 3 });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:00.000Z' });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:10.000Z' });
    const result = ctx.services.rules.test(rule.id);
    expect(result.matchingEventCount).toBe(2);
    expect(result.conditionMet).toBe(false);
    expect(ctx.services.incidents.list({ page: 1, pageSize: 5 }).total).toBe(0);
  });

  it('does not create an incident below threshold, then creates exactly one at threshold', () => {
    const rule = createRule(ctx, { threshold: 3, windowSeconds: 60, cooldownSeconds: 300 });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:00.000Z' });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:10.000Z' });
    let summary = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(summary.fired).toBe(0);
    expect(ctx.services.incidents.list({ page: 1, pageSize: 10 }).total).toBe(0);

    ingest(ctx, { occurredAt: '2026-06-01T11:59:20.000Z' });
    summary = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(summary.created).toBe(1);
    const incidents = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items;
    expect(incidents).toHaveLength(1);
    const incident = incidents[0]!;
    expect(incident.status).toBe('open');
    expect(incident.service).toBe('checkout-api');
    expect(incident.ruleId).toBe(rule.id);
    expect(incident.title).toContain('Checkout error burst');

    const activity = ctx.services.incidents.activity(incident.id, 1, 50).items;
    expect(activity.map((entry) => entry.type)).toEqual(['incident_created', 'alert_triggered']);
    const firings = ctx.db.prepare('SELECT COUNT(*) AS count FROM alert_firings').get() as {
      count: number;
    };
    expect(firings.count).toBe(1);
  });

  it('suppresses repeated firings during cooldown, then updates the same active incident after cooldown', () => {
    const rule = createRule(ctx, { threshold: 3, windowSeconds: 60, cooldownSeconds: 300 });
    for (let index = 0; index < 3; index += 1) {
      ingest(ctx, { occurredAt: new Date(Date.parse('2026-06-01T11:59:00.000Z') + index * 1000).toISOString() });
    }
    expect(ctx.services.ruleEngine.evaluateService('checkout-api').created).toBe(1);
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;

    ingest(ctx, { occurredAt: '2026-06-01T11:59:30.000Z' });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:40.000Z' });
    const suppressed = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(suppressed.fired).toBe(0);
    expect(ctx.services.incidents.list({ page: 1, pageSize: 5 }).total).toBe(1);
    expect(ctx.services.incidents.activity(incident.id, 1, 50).items).toHaveLength(2);
    expect(ctx.db.prepare('SELECT COUNT(*) AS count FROM alert_firings').get()).toEqual({ count: 1 });

    ctx.clock.advanceSeconds(301);
    for (let index = 0; index < 3; index += 1) {
      ingest(ctx, {
        occurredAt: new Date(ctx.clock.now().getTime() - 5000 + index * 500).toISOString(),
      });
    }
    const firedAgain = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(firedAgain.updated).toBe(1);
    const incidents = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items;
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.id).toBe(incident.id);
    const activity = ctx.services.incidents.activity(incident.id, 1, 50).items;
    expect(activity.filter((entry) => entry.type === 'alert_triggered')).toHaveLength(2);
    expect(ctx.db.prepare('SELECT COUNT(*) AS count FROM alert_firings').get()).toEqual({ count: 2 });
    expect(rule.cooldownSeconds).toBe(300);
  });

  it('handles overlapping rules independently', () => {
    createRule(ctx, { name: 'Rule A', threshold: 1, cooldownSeconds: 0 });
    createRule(ctx, { name: 'Rule B', threshold: 1, cooldownSeconds: 0 });
    ingest(ctx);
    const summary = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(summary.created).toBe(2);
    const incidents = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items;
    expect(incidents).toHaveLength(2);
    expect(new Set(incidents.map((incident) => incident.ruleId)).size).toBe(2);
  });

  it('applies severity, event type and environment conditions', () => {
    const rule = createRule(ctx, {
      name: 'Staging deploy failures',
      threshold: 1,
      severities: ['critical'],
      eventTypes: ['deploy.failed'],
      environments: ['staging'],
      cooldownSeconds: 0,
    });
    ingest(ctx, { severity: 'error', eventType: 'http.request.failed', environment: 'staging' });
    ingest(ctx, { severity: 'critical', eventType: 'deploy.failed', environment: 'production' });
    expect(ctx.services.ruleEngine.evaluateService('checkout-api').fired).toBe(0);
    ingest(ctx, { severity: 'critical', eventType: 'deploy.failed', environment: 'staging' });
    const result = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(result.created).toBe(1);
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    expect(incident.environment).toBe('staging');
    expect(incident.ruleId).toBe(rule.id);
    expect(incident.severity).toBe('error');
  });

  it('requires new evidence even when cooldown is zero', () => {
    createRule(ctx, { threshold: 1, cooldownSeconds: 0 });
    ingest(ctx);
    expect(ctx.services.ruleEngine.evaluateService('checkout-api').created).toBe(1);
    const secondRun = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(secondRun.fired).toBe(0);
    expect(ctx.services.incidents.list({ page: 1, pageSize: 5 }).total).toBe(1);
  });

  it('automatically reopens within the window and creates a new incident outside it', () => {
    const rule = createRule(ctx, { threshold: 1, windowSeconds: 120, cooldownSeconds: 0 });
    ingest(ctx, { occurredAt: '2026-06-01T11:59:00.000Z' });
    expect(ctx.services.ruleEngine.evaluateService('checkout-api').created).toBe(1);
    const original = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    const originalAck = ctx.services.incidents.acknowledge(
      original.id,
      ctx.users.admin,
      original.version,
    );

    ctx.services.incidents.resolve(
      original.id,
      ctx.users.admin,
      originalAck.version,
      'Mitigated by rolling back the deployment.',
    );

    ctx.clock.advanceSeconds(60);
    ingest(ctx, { occurredAt: ctx.clock.now().toISOString() });
    const reopened = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(reopened.reopened).toBe(1);
    const afterReopen = ctx.services.incidents.get(original.id);
    expect(afterReopen.status).toBe('open');
    expect(afterReopen.reopenCount).toBe(1);
    expect(afterReopen.resolutionSummary).toBeNull();
    const activity = ctx.services.incidents.activity(original.id, 1, 50).items;
    expect(activity.some((entry) => entry.type === 'incident_reopened')).toBe(true);
    const reopenEntry = activity.find((entry) => entry.type === 'incident_reopened')!;
    expect(reopenEntry.details.automatic).toBe(true);

    const reopenedAck = ctx.services.incidents.acknowledge(
      original.id,
      ctx.users.admin,
      afterReopen.version,
    );
    const resolvedAgain = ctx.services.incidents.resolve(
      original.id,
      ctx.users.admin,
      reopenedAck.version,
      'Verified recovered after second observation window.',
    );
    expect(resolvedAgain.status).toBe('resolved');

    ctx.clock.advanceSeconds(2000);
    ingest(ctx, { occurredAt: ctx.clock.now().toISOString() });
    const outsideWindow = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(outsideWindow.created).toBe(1);
    const incidents = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items;
    expect(incidents).toHaveLength(2);
    const fresh = incidents.find((incident) => incident.id !== original.id)!;
    expect(fresh.status).toBe('open');
    expect(rule.id).toBeTruthy();
  });

  it('does not create duplicate active incidents for the same fingerprint', () => {
    createRule(ctx, { threshold: 1, cooldownSeconds: 0 });
    ingest(ctx);
    ctx.services.ruleEngine.evaluateService('checkout-api');
    const first = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    ctx.clock.advanceSeconds(1);
    ingest(ctx, { occurredAt: ctx.clock.now().toISOString() });
    const second = ctx.services.ruleEngine.evaluateService('checkout-api');
    expect(second.updated).toBe(1);
    const incidents = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items;
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.id).toBe(first.id);
  });
});
