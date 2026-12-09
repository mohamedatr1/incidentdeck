import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  ADMIN_EMAIL,
  createRuleInput,
  createTestContext,
  eventPayload,
  loginAgent,
  RESPONDER_EMAIL,
  TEST_PASSWORD,
  type TestContext,
} from './helpers';

describe('HTTP API integration', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('exposes health without internals and returns JSON 404s', async () => {
    const health = await request(ctx.app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: 'ok', database: 'ok', version: '1.0.0' });
    expect(Object.keys(health.body).sort()).toEqual(
      ['database', 'status', 'timestamp', 'uptimeSeconds', 'version'].sort(),
    );
    const missing = await request(ctx.app).get('/api/no-such-route');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');
    expect(missing.body.error.requestId).toMatch(/[0-9a-f-]{36}/);
  });

  it('rejects invalid rule payloads and unknown fields', async () => {
    const { agent, csrfToken } = await loginAgent(ctx.app, ADMIN_EMAIL);
    const invalid = await agent
      .post('/api/rules')
      .set('x-csrf-token', csrfToken)
      .send(createRuleInput({ threshold: 0 }));
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('validation_error');
    const unknown = await agent
      .post('/api/rules')
      .set('x-csrf-token', csrfToken)
      .send(createRuleInput({ id: 'rule_attacker' }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details[0].message).toMatch(/Unrecognized key/);
  });

  it('runs the full incident lifecycle through HTTP and records audit history', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const responder = await loginAgent(ctx.app, RESPONDER_EMAIL);

    const ruleResponse = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(
        createRuleInput({
          threshold: 2,
          windowSeconds: 120,
          cooldownSeconds: 60,
          incidentSeverity: 'critical',
        }),
      );
    expect(ruleResponse.status).toBe(201);
    const rule = ruleResponse.body.rule;

    const first = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ idempotencyKey: 'api-flow-1', occurredAt: '2026-06-01T11:59:00.000Z' }));
    expect(first.status).toBe(201);
    const before = await admin.agent.get('/api/incidents');
    expect(before.body.total).toBe(0);

    const second = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ idempotencyKey: 'api-flow-2', occurredAt: '2026-06-01T11:59:10.000Z' }));
    expect(second.status).toBe(201);
    expect(second.body.replayed).toBe(false);

    const replay = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ idempotencyKey: 'api-flow-2', occurredAt: '2026-06-01T11:59:10.000Z' }));
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const incidents = await admin.agent.get('/api/incidents?status=open');
    expect(incidents.status).toBe(200);
    expect(incidents.body.total).toBe(1);
    const incident = incidents.body.items[0];
    expect(incident.ruleId).toBe(rule.id);
    expect(incident.severity).toBe('critical');

    const detail = await admin.agent.get(`/api/incidents/${incident.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.counts.events).toBe(2);
    expect(detail.body.counts.activity).toBe(2);

    const ack = await responder.agent
      .post(`/api/incidents/${incident.id}/acknowledge`)
      .set('x-csrf-token', responder.csrfToken)
      .send({ version: incident.version });
    expect(ack.status).toBe(200);
    expect(ack.body.incident.status).toBe('acknowledged');
    expect(ack.body.incident.assignedTo).toBe(responder.user.id);

    const users = await admin.agent.get('/api/auth/users');
    const adminUser = users.body.users.find(
      (user: { email: string }) => user.email === ADMIN_EMAIL,
    );
    const assigned = await admin.agent
      .post(`/api/incidents/${incident.id}/assign`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ version: ack.body.incident.version, userId: adminUser.id });
    expect(assigned.status).toBe(200);
    expect(assigned.body.incident.assignedToName).toBe(adminUser.name);

    const note = await admin.agent
      .post(`/api/incidents/${incident.id}/notes`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ body: 'Inventory failover verified; monitoring error rate.', version: assigned.body.incident.version });
    expect(note.status).toBe(201);

    const resolved = await responder.agent
      .post(`/api/incidents/${incident.id}/resolve`)
      .set('x-csrf-token', responder.csrfToken)
      .send({
        version: note.body.incident.version,
        resolutionSummary: 'Rolled back the release and confirmed error rate returned to baseline.',
      });
    expect(resolved.status).toBe(200);
    expect(resolved.body.incident.status).toBe('resolved');

    const invalid = await responder.agent
      .post(`/api/incidents/${incident.id}/acknowledge`)
      .set('x-csrf-token', responder.csrfToken)
      .send({ version: resolved.body.incident.version });
    expect(invalid.status).toBe(409);
    expect(invalid.body.error.code).toBe('invalid_transition');

    const timeline = await admin.agent.get(`/api/incidents/${incident.id}/activity?pageSize=100`);
    const types = timeline.body.items.map((entry: { type: string }) => entry.type);
    expect(types).toContain('incident_created');
    expect(types).toContain('incident_acknowledged');
    expect(types).toContain('responder_assigned');
    expect(types).toContain('note_added');
    expect(types).toContain('incident_resolved');

    const linked = await admin.agent.get(`/api/incidents/${incident.id}/events?pageSize=10`);
    expect(linked.body.total).toBe(2);

    const audit = await admin.agent.get('/api/audit?pageSize=100');
    const actions = audit.body.items.map((entry: { action: string }) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'rule.created',
        'incident.created',
        'incident.acknowledged',
        'incident.assigned',
        'incident.note_added',
        'incident.resolved',
      ]),
    );

    const search = await admin.agent.get(
      `/api/incidents?q=${encodeURIComponent('Checkout error burst')}`,
    );
    expect(search.body.total).toBe(1);
    const reference = `INC-${incident.id.replace(/^inc_/, '').slice(0, 8).toUpperCase()}`;
    const byReference = await admin.agent.get(`/api/incidents?q=${reference}`);
    expect(byReference.body.total).toBe(1);
    expect(byReference.body.items[0].id).toBe(incident.id);
    const filteredOut = await admin.agent.get('/api/incidents?severity=info');
    expect(filteredOut.body.total).toBe(0);

    const overview = await admin.agent.get('/api/overview');
    expect(overview.status).toBe(200);
    expect(overview.body.activeIncidents).toBe(0);
    expect(overview.body.countsByStatus.resolved).toBe(1);
    expect(overview.body.events24h).toBe(2);
    expect(overview.body.firings24h).toBe(1);
    expect(overview.body.recentIncidents[0].id).toBe(incident.id);
  });

  it('lists and filters events with bounded pagination', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    for (let index = 0; index < 5; index += 1) {
      await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(
          eventPayload({
            idempotencyKey: `list-key-000${index}`,
            severity: index < 2 ? 'critical' : 'info',
            service: index === 4 ? 'auth-gateway' : 'checkout-api',
            occurredAt: new Date(Date.parse('2026-06-01T11:50:00.000Z') + index * 1000).toISOString(),
          }),
        );
    }
    const all = await admin.agent.get('/api/events?page=1&pageSize=2');
    expect(all.body.total).toBe(5);
    expect(all.body.items).toHaveLength(2);
    expect(all.body.totalPages).toBe(3);
    const critical = await admin.agent.get('/api/events?severity=critical');
    expect(critical.body.total).toBe(2);
    const service = await admin.agent.get('/api/events?service=auth-gateway');
    expect(service.body.total).toBe(1);
    const range = await admin.agent.get(
      '/api/events?from=2026-06-01T11:50:02.000Z&to=2026-06-01T11:50:04.000Z',
    );
    expect(range.body.total).toBe(3);
    const invalidPage = await admin.agent.get('/api/events?pageSize=1000');
    expect(invalidPage.status).toBe(400);
    const invalidService = await admin.agent.get('/api/events?service=not%20valid');
    expect(invalidService.body.total).toBe(0);
  });

  it('supports service directory and settings administration', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const responder = await loginAgent(ctx.app, RESPONDER_EMAIL);
    const created = await admin.agent
      .post('/api/services')
      .set('x-csrf-token', admin.csrfToken)
      .send({
        name: 'payments-worker',
        displayName: 'Payments Worker',
        description: 'Async payments',
        ownerTeam: 'Payments',
      });
    expect(created.status).toBe(201);
    const duplicate = await admin.agent
      .post('/api/services')
      .set('x-csrf-token', admin.csrfToken)
      .send({ name: 'payments-worker' });
    expect(duplicate.status).toBe(409);

    const list = await responder.agent.get('/api/services');
    expect(list.status).toBe(200);
    expect(list.body.services[0].name).toBe('payments-worker');

    const forbidden = await responder.agent
      .post('/api/services')
      .set('x-csrf-token', responder.csrfToken)
      .send({ name: 'other' });
    expect(forbidden.status).toBe(403);

    const settings = await responder.agent.get('/api/settings');
    expect(settings.body.settings.reopenWindowSeconds).toBe(1800);
    const update = await admin.agent
      .patch('/api/settings')
      .set('x-csrf-token', admin.csrfToken)
      .send({ reopenWindowSeconds: 600, organizationName: 'Test Ops' });
    expect(update.status).toBe(200);
    expect(update.body.settings.reopenWindowSeconds).toBe(600);
    expect(update.body.settings.organizationName).toBe('Test Ops');

    const denied = await responder.agent
      .patch('/api/settings')
      .set('x-csrf-token', responder.csrfToken)
      .send({ organizationName: 'Nope' });
    expect(denied.status).toBe(403);
  });

  it('creates, lists and revokes ingestion keys with one-time secret disclosure', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const created = await admin.agent
      .post('/api/auth/api-keys')
      .set('x-csrf-token', admin.csrfToken)
      .send({ name: 'deploy-shipper' });
    expect(created.status).toBe(201);
    expect(created.body.apiKey.key).toMatch(/^idk_/);
    const key = created.body.apiKey.key;

    const listed = await admin.agent.get('/api/auth/api-keys');
    expect(listed.body.apiKeys.length).toBe(2);
    expect(JSON.stringify(listed.body)).not.toContain(key);

    const ingest = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', key)
      .send(eventPayload({ idempotencyKey: 'created-key-event' }));
    expect(ingest.status).toBe(201);

    const revoked = await admin.agent
      .delete(`/api/auth/api-keys/${created.body.apiKey.id}`)
      .set('x-csrf-token', admin.csrfToken);
    expect(revoked.status).toBe(204);
    const rejected = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', key)
      .send(eventPayload({ idempotencyKey: 'revoked-key-event' }));
    expect(rejected.status).toBe(401);
    expect(rejected.body.error.code).toBe('unauthorized');
  });

  it('rejects future timestamps and idempotency conflicts at the API boundary', async () => {
    const first = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ idempotencyKey: 'conflict-key' }));
    expect(first.status).toBe(201);
    const conflict = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ idempotencyKey: 'conflict-key', message: 'different' }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');

    const future = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload({ occurredAt: '2026-06-01T12:10:00.000Z' }));
    expect(future.status).toBe(422);
    expect(future.body.error.code).toBe('timestamp_in_future');
  });
});

describe('concurrent operations', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('serializes concurrent acknowledgements with optimistic version checks', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ threshold: 1, cooldownSeconds: 0 }));
    const ingest = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload());
    expect(ingest.status).toBe(201);
    const incidents = await admin.agent.get('/api/incidents');
    const incident = incidents.body.items[0];

    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const cookie = String(login.headers['set-cookie']![0]).split(';')[0]!;
    const makeRequest = () =>
      request(ctx.app)
        .post(`/api/incidents/${incident.id}/acknowledge`)
        .set('cookie', cookie)
        .set('x-csrf-token', login.body.csrfToken)
        .send({ version: incident.version });
    const [first, second] = await Promise.all([makeRequest(), makeRequest()]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const failed = first.status === 409 ? first : second;
    expect(failed.body.error.code).toBe('version_conflict');
    const detail = await admin.agent.get(`/api/incidents/${incident.id}`);
    expect(detail.body.incident.status).toBe('acknowledged');
    const timeline = await admin.agent.get(`/api/incidents/${incident.id}/activity?pageSize=100`);
    expect(
      timeline.body.items.filter((entry: { type: string }) => entry.type === 'incident_acknowledged'),
    ).toHaveLength(1);
  });

  it('deduplicates concurrent identical ingestions without double-counting', async () => {
    const payload = eventPayload({ idempotencyKey: 'concurrent-idempotency-key' });
    const send = () =>
      request(ctx.app).post('/api/events').set('x-api-key', ctx.apiKey).send(payload);
    const [first, second] = await Promise.all([send(), send()]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 201]);
    const count = ctx.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number };
    expect(count.count).toBe(1);
  });

  it('rejects one of two concurrent conflicting idempotency writes', async () => {
    const base = eventPayload({ idempotencyKey: 'concurrent-conflict-key' });
    const send = (message: string) =>
      request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send({ ...base, message });
    const [first, second] = await Promise.all([send('First message'), send('Second message')]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const count = ctx.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number };
    expect(count.count).toBe(1);
  });
});
