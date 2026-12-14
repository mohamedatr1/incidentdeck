import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { NotificationService } from '../src/services/notify';
import {
  ADMIN_EMAIL,
  TEST_PASSWORD,
  createRuleInput,
  createTestContext,
  eventPayload,
  loginAgent,
  type TestContext,
} from './helpers';

const logger = { warn: () => undefined, info: () => undefined, error: () => undefined } as never;

function captureFetch() {
  const calls: Array<{ url: string; body: string }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { calls, fakeFetch };
}

const stubIncident = {
  id: 'inc_stub1',
  title: 'Checkout is down',
  severity: 'critical',
  status: 'open',
  service: 'checkout-api',
  environment: 'production',
  assignedTo: null,
  createdAt: '2026-06-01T00:00:00.000Z',
  resolvedAt: null,
} as never;

describe('paging providers and priority suppression', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('formats PagerDuty and Slack payloads and skips PagerDuty without a routing key', async () => {
    const { calls, fakeFetch } = captureFetch();
    const pd = new NotificationService(
      () => 'https://events.pagerduty.com/integration/x/enqueue',
      null,
      logger,
      fakeFetch,
      () => 'pagerduty',
      'pd-routing-key',
    );
    await pd.notify({ type: 'created', incident: stubIncident });
    expect(calls).toHaveLength(1);
    const pdBody = JSON.parse(calls[0]!.body);
    expect(pdBody.routing_key).toBe('pd-routing-key');
    expect(pdBody.event_action).toBe('trigger');
    expect(pdBody.dedup_key).toBe('inc_stub1');
    expect(pdBody.payload.severity).toBe('critical');
    expect(pdBody.payload.component).toBe('checkout-api');

    const { calls: slackCalls, fakeFetch: slackFetch } = captureFetch();
    const slack = new NotificationService(
      () => 'https://hooks.slack.com/services/x',
      null,
      logger,
      slackFetch,
      () => 'slack',
    );
    await slack.notify({ type: 'resolved', incident: stubIncident });
    expect(slackCalls).toHaveLength(1);
    const slackBody = JSON.parse(slackCalls[0]!.body);
    expect(slackBody.text).toContain('Checkout is down');
    expect(slackBody.text).toContain('open');

    const { calls: noneCalls, fakeFetch: noneFetch } = captureFetch();
    const unconfigured = new NotificationService(
      () => 'https://events.pagerduty.com/integration/x/enqueue',
      null,
      logger,
      noneFetch,
      () => 'pagerduty',
      null,
    );
    await unconfigured.notify({ type: 'created', incident: stubIncident });
    expect(noneCalls).toHaveLength(0);
  });

  it('formats Opsgenie payloads with GeniKey authorization', async () => {
    const calls: Array<{ body: string; authorization: string | undefined }> = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ body: String(init?.body ?? ''), authorization: headers.authorization });
      return new Response('{}', { status: 202 });
    }) as typeof fetch;
    const ops = new NotificationService(
      () => 'https://api.opsgenie.com/v2/alerts',
      'geni-key-123',
      logger,
      fakeFetch,
      () => 'opsgenie',
    );
    await ops.notify({ type: 'created', incident: stubIncident });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.authorization).toBe('GeniKey geni-key-123');
    const body = JSON.parse(calls[0]!.body);
    expect(body.alias).toBe('inc_stub1');
    expect(body.priority).toBe('P1');
    expect(body.message).toContain('Checkout is down');
  });

  it('serves hourly overview buckets from the maintained rollup', async () => {
    const actor = { kind: 'system' as const, label: 'test' };
    const first = ctx.services.events.ingest(
      actor,
      eventPayload({ service: 'rollup-svc', occurredAt: '2026-06-01T11:15:00.000Z', idempotencyKey: 'rollup-0001' }),
    );
    ctx.services.events.ingest(
      actor,
      eventPayload({ service: 'rollup-svc', occurredAt: '2026-06-01T11:45:00.000Z', idempotencyKey: 'rollup-0002' }),
    );
    ctx.services.events.ingest(
      actor,
      eventPayload({ service: 'rollup-svc', occurredAt: '2026-06-01T10:05:00.000Z', idempotencyKey: 'rollup-0003' }),
    );
    const overview = ctx.services.overview.get();
    const bucket11 = overview.hourlyEvents.find((entry) => entry.hour.startsWith('2026-06-01T11'));
    const bucket10 = overview.hourlyEvents.find((entry) => entry.hour.startsWith('2026-06-01T10'));
    expect(bucket11?.count).toBe(2);
    expect(bucket10?.count).toBe(1);

    // The delete trigger keeps the rollup in step with prunes.
    ctx.db.prepare('DELETE FROM events WHERE id = ?').run(first.event.id);
    const after = ctx.services.overview.get();
    expect(after.hourlyEvents.find((entry) => entry.hour.startsWith('2026-06-01T11'))?.count).toBe(1);
  });

  it('suppresses lower-priority firings while a higher-priority incident is active', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    ctx.services.settings.update(ctx.users.admin, { suppressionWindowSeconds: 3600 });

    const low = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'Low prio', servicePattern: 'prio-svc', threshold: 1, cooldownSeconds: 0, priority: 0 }));
    const high = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'High prio', servicePattern: 'prio-svc', threshold: 1, cooldownSeconds: 0, priority: 10 }));
    expect(low.status).toBe(201);
    expect(high.status).toBe(201);
    expect(high.body.rule.priority).toBe(10);

    const first = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ service: 'prio-svc', idempotencyKey: 'prio-0001' }));
    expect(first.status).toBe(201);
    const afterFirst = ctx.services.incidents.list({ page: 1, pageSize: 10 });
    expect(afterFirst.total).toBe(1);
    expect(afterFirst.items[0]!.ruleId).toBe(high.body.rule.id);

    // Resolve the high-priority incident and disable its rule: the low rule fires next.
    const incident = afterFirst.items[0]!;
    const acked = ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version);
    ctx.services.incidents.resolve(incident.id, ctx.users.admin, acked.version, 'High priority incident resolved for suppression test.');
    await admin.agent
      .patch(`/api/rules/${high.body.rule.id}`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ enabled: false });

    const second = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ service: 'prio-svc', idempotencyKey: 'prio-0002' }));
    expect(second.status).toBe(201);
    const afterSecond = ctx.services.incidents.list({ page: 1, pageSize: 10 });
    expect(afterSecond.total).toBe(2);
    expect(afterSecond.items.find((entry) => entry.id !== incident.id)?.ruleId).toBe(low.body.rule.id);
  });

  it('publishes incident.updated over SSE when an active incident fires again', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const rule = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'SSE update rule', servicePattern: 'upd-svc', threshold: 1, cooldownSeconds: 0 }));
    expect(rule.status).toBe(201);

    const server = ctx.app.listen(0);
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no ephemeral port');
      const base = `http://127.0.0.1:${address.port}`;
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ADMIN_EMAIL, password: TEST_PASSWORD }),
      });
      expect(login.status).toBe(200);
      const cookie = String(login.headers.getSetCookie()[0] ?? '').split(';')[0]!;
      await login.body?.cancel();

      const controller = new AbortController();
      const stream = await fetch(`${base}/api/realtime`, { headers: { cookie }, signal: controller.signal });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const pump = (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return;
          buffer += decoder.decode(chunk.value, { stream: true });
          if (buffer.includes('incident.updated')) return;
        }
      })();

      const first = await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(eventPayload({ service: 'upd-svc', idempotencyKey: 'upd-0001' }));
      expect(first.status).toBe(201);
      const incidentId = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!.id;

      ctx.clock.advanceSeconds(2);
      const second = await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(eventPayload({ service: 'upd-svc', idempotencyKey: 'upd-0002' }));
      expect(second.status).toBe(201);

      await Promise.race([
        pump,
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('incident.updated not received')), 10000)),
      ]);
      expect(buffer).toContain('incident.created');
      expect(buffer).toContain('incident.updated');
      expect(buffer).toContain(incidentId);
      controller.abort();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
