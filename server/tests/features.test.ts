import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { immediateTransaction } from '../src/db/transaction';
import { NotificationService } from '../src/services/notify';
import { pruneUnlinkedEvents } from '../src/services/retention';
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

const NEW_PASSWORD = 'rotated-password-123';

async function ingest(ctx: TestContext, overrides: Record<string, unknown> = {}, apiKey = ctx.apiKey) {
  return request(ctx.app).post('/api/events').set('x-api-key', apiKey).send(eventPayload(overrides));
}

describe('feature tranche', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('nested transactions roll back independently via savepoints', () => {
    const read = (key: string) =>
      ctx.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;

    // Outer failure rolls back inner writes too (atomic seed foundation).
    expect(() =>
      immediateTransaction(ctx.db, () => {
        immediateTransaction(ctx.db, () => {
          ctx.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('test.inner', 'x', '2026-06-01T00:00:00.000Z')").run();
        });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(read('test.inner')).toBeUndefined();

    // Inner failure caught by the outer unit only rolls back the inner work.
    immediateTransaction(ctx.db, () => {
      try {
        immediateTransaction(ctx.db, () => {
          ctx.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('test.inner2', 'x', '2026-06-01T00:00:00.000Z')").run();
          throw new Error('inner boom');
        });
      } catch {
        // outer continues
      }
      ctx.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('test.outer', 'y', '2026-06-01T00:00:00.000Z')").run();
    });
    expect(read('test.inner2')).toBeUndefined();
    expect(read('test.outer')?.value).toBe('y');
  });

  it('restores an archived rule and rejects restoring a live rule', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const created = await admin.agent.post('/api/rules').set('x-csrf-token', admin.csrfToken).send(createRuleInput());
    expect(created.status).toBe(201);
    const id = created.body.rule.id as string;

    const live = await admin.agent.post(`/api/rules/${id}/restore`).set('x-csrf-token', admin.csrfToken);
    expect(live.status).toBe(409);

    const deleted = await admin.agent.delete(`/api/rules/${id}`).set('x-csrf-token', admin.csrfToken);
    expect(deleted.status).toBe(204);
    const gone = await admin.agent.get(`/api/rules/${id}`);
    expect(gone.status).toBe(404);

    const restored = await admin.agent.post(`/api/rules/${id}/restore`).set('x-csrf-token', admin.csrfToken);
    expect(restored.status).toBe(200);
    expect(restored.body.rule.deletedAt).toBeNull();
    const back = await admin.agent.get(`/api/rules/${id}`);
    expect(back.status).toBe(200);
  });

  it('honours a per-rule reopen window of zero over the global default', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const rule = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ threshold: 2, windowSeconds: 120, cooldownSeconds: 0, reopenWindowSeconds: 0 }));
    expect(rule.status).toBe(201);
    expect(rule.body.rule.reopenWindowSeconds).toBe(0);

    expect((await ingest(ctx)).status).toBe(201);
    expect((await ingest(ctx)).status).toBe(201);
    const first = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items[0]!;
    const acked = ctx.services.incidents.acknowledge(first.id, ctx.users.admin, first.version);
    ctx.services.incidents.resolve(first.id, ctx.users.admin, acked.version, 'Mitigated and verified in the feature test.');

    ctx.clock.advanceSeconds(60); // inside the global 30 min window, outside the per-rule 0s
    expect((await ingest(ctx)).status).toBe(201);
    expect((await ingest(ctx)).status).toBe(201);

    const all = ctx.services.incidents.list({ page: 1, pageSize: 10 });
    expect(all.total).toBe(2);
    expect(all.items.map((incident) => incident.status).sort()).toEqual(['open', 'resolved']);
  });

  it('scopes API keys to a service pattern and environment', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const created = await admin.agent
      .post('/api/auth/api-keys')
      .set('x-csrf-token', admin.csrfToken)
      .send({ name: 'scoped', servicePattern: 'checkout-*', environment: 'production' });
    expect(created.status).toBe(201);
    const key = created.body.apiKey.key as string;

    expect((await ingest(ctx, {}, key)).status).toBe(201);
    expect((await ingest(ctx, { service: 'payments-worker' }, key)).status).toBe(403);
    expect((await ingest(ctx, { environment: 'staging' }, key)).status).toBe(403);
    // The unscoped seed key is unaffected.
    expect((await ingest(ctx, { service: 'payments-worker' })).status).toBe(201);
  });

  it('disables and re-enables a user, revoking sessions and blocking login', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const member = await ctx.services.auth.createUser(ctx.users.admin, {
      email: 'grafana-viewer@test.local',
      name: 'Grafana Viewer',
      role: 'viewer',
      password: TEST_PASSWORD,
    });
    const memberAgent = await loginAgent(ctx.app, 'grafana-viewer@test.local');
    expect((await memberAgent.agent.get('/api/auth/me')).status).toBe(200);

    const disabled = await admin.agent
      .patch(`/api/auth/users/${member.id}`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ disabled: true });
    expect(disabled.status).toBe(200);
    expect(disabled.body.user.disabled).toBe(true);
    expect((await memberAgent.agent.get('/api/auth/me')).status).toBe(401);

    const blocked = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'grafana-viewer@test.local', password: TEST_PASSWORD });
    expect(blocked.status).toBe(401);

    const enabled = await admin.agent
      .patch(`/api/auth/users/${member.id}`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ disabled: false });
    expect(enabled.body.user.disabled).toBe(false);
    const relogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'grafana-viewer@test.local', password: TEST_PASSWORD });
    expect(relogin.status).toBe(200);

    const self = await admin.agent
      .patch(`/api/auth/users/${admin.user.id}`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ disabled: true });
    expect(self.status).toBe(400);
  });

  it('resets a password as admin, revoking old sessions and the old password', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const responderSession = await loginAgent(ctx.app, RESPONDER_EMAIL);
    expect((await responderSession.agent.get('/api/auth/me')).status).toBe(200);

    const reset = await admin.agent
      .post(`/api/auth/users/${ctx.users.responder.id}/reset-password`)
      .set('x-csrf-token', admin.csrfToken)
      .send({ newPassword: NEW_PASSWORD });
    expect(reset.status).toBe(200);
    expect((await responderSession.agent.get('/api/auth/me')).status).toBe(401);

    const oldLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: RESPONDER_EMAIL, password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: RESPONDER_EMAIL, password: NEW_PASSWORD });
    expect(newLogin.status).toBe(200);
  });

  it('signs webhook payloads and stays silent without a URL', async () => {
    const calls: Array<{ url: string; body: string; signature: string | undefined }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), body: String(init?.body ?? ''), signature: headers['x-incidentdeck-signature'] });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const logger = { warn: () => undefined, info: () => undefined, error: () => undefined } as never;

    const incident = {
      id: 'inc_1', title: 'T', severity: 'error', status: 'open', service: 'svc',
      environment: 'production', assignedTo: null, createdAt: '2026-06-01T00:00:00.000Z', resolvedAt: null,
    } as never;

    const silent = new NotificationService(() => '', 'secret', logger, fakeFetch);
    await silent.notify({ type: 'created', incident });
    expect(calls).toHaveLength(0);

    const service = new NotificationService(() => 'https://hooks.example.test/incidents', 's3cret', logger, fakeFetch);
    await service.notify({ type: 'created', incident });
    expect(calls).toHaveLength(1);
    const expected = crypto.createHmac('sha256', 's3cret').update(calls[0]!.body).digest('hex');
    expect(calls[0]!.signature).toBe(expected);
    expect(JSON.parse(calls[0]!.body).type).toBe('incident.created');
  });

  it('prunes only unlinked events older than the cutoff', async () => {
    const actor = { kind: 'system' as const, label: 'test' };
    const old = '2026-03-01T00:00:00.000Z';
    const a = ctx.services.events.ingest(actor, eventPayload({ occurredAt: old, service: 'prune-svc' }));
    const b = ctx.services.events.ingest(actor, eventPayload({ occurredAt: old, service: 'prune-svc' }));
    const linked = ctx.services.events.ingest(actor, eventPayload({ occurredAt: old, service: 'prune-svc' }));
    ctx.db
      .prepare(
        `INSERT INTO incidents (id, title, description, severity, service, environment, status, fingerprint,
         created_at, updated_at, first_event_at, last_event_at, version)
         VALUES ('inc_prune', 't', 'd', 'error', 'prune-svc', 'production', 'resolved', 'fp_prune', ?, ?, ?, ?, 1)`,
      )
      .run(old, old, old, old);
    ctx.db
      .prepare("INSERT INTO incident_events (incident_id, event_id, linked_at) VALUES ('inc_prune', ?, ?)")
      .run(linked.event.id, old);

    const dry = pruneUnlinkedEvents(ctx.db, '2026-05-01T00:00:00.000Z', false);
    expect(dry).toEqual({ matched: 2, deleted: 0 });
    const applied = pruneUnlinkedEvents(ctx.db, '2026-05-01T00:00:00.000Z', true);
    expect(applied).toEqual({ matched: 2, deleted: 2 });
    expect(ctx.services.events.get(a.event.id)).toBeUndefined();
    expect(ctx.services.events.get(b.event.id)).toBeUndefined();
    expect(ctx.services.events.get(linked.event.id)).toBeDefined();
  });

  it('serves a minimal public status without authentication', async () => {
    const before = await request(ctx.app).get('/api/public/status');
    expect(before.status).toBe(200);
    expect(before.body.status).toBe('operational');
    expect(before.body.totals.services).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(before.body)).not.toContain('@test.local');

    await ingest(ctx, { service: 'status-svc' });
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'Status rule', servicePattern: 'status-svc', threshold: 1, cooldownSeconds: 0 }));
    await ingest(ctx, { service: 'status-svc' });

    const after = await request(ctx.app).get('/api/public/status');
    expect(after.body.status).toBe('degraded');
    expect(after.body.services.find((s: { name: string }) => s.name === 'status-svc')?.activeIncidents).toBe(1);
  });

  it('auto-assigns new incidents to the service on-call user', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const service = await admin.agent
      .post('/api/services')
      .set('x-csrf-token', admin.csrfToken)
      .send({ name: 'oncall-svc', displayName: 'Oncall SVC', onCallUserId: ctx.users.responder.id });
    expect(service.status).toBe(201);
    await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'Oncall rule', servicePattern: 'oncall-svc', threshold: 1, cooldownSeconds: 0 }));

    expect((await ingest(ctx, { service: 'oncall-svc' })).status).toBe(201);
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items[0]!;
    expect(incident.assignedTo).toBe(ctx.users.responder.id);
    const activity = ctx.services.incidents.activity(incident.id, 1, 50);
    expect(activity.items.some((entry) => entry.type === 'responder_assigned')).toBe(true);
  });
});
