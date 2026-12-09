import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../src/config';
import { RateLimitRepository } from '../src/db/repositories/rateLimits';
import { generateTotp, verifyTotp } from '../src/services/totp';
import { WorkerLock } from '../src/services/workerLock';
import {
  ADMIN_EMAIL,
  TEST_PASSWORD,
  createRuleInput,
  createTestContext,
  eventPayload,
  loginAgent,
  type TestContext,
} from './helpers';

async function ingest(ctx: TestContext, overrides: Record<string, unknown> = {}, apiKey = ctx.apiKey) {
  return request(ctx.app).post('/api/events').set('x-api-key', apiKey).send(eventPayload(overrides));
}

describe('scale and security tranche', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('searches events by substring through the FTS trigram index', async () => {
    await ingest(ctx, { message: 'POST /v2/checkout returned 503', idempotencyKey: 'fts-one-0001' });
    await ingest(ctx, { service: 'search-svc', message: 'Inventory cache warmed for region', idempotencyKey: 'fts-two-0002' });

    const bySubstring = ctx.services.events.list({ q: 'heckou', page: 1, pageSize: 10 });
    expect(bySubstring.items.map((e) => e.message)).toEqual(['POST /v2/checkout returned 503']);
    const byPartialToken = ctx.services.events.list({ q: 'invent', page: 1, pageSize: 10 });
    expect(byPartialToken.items.map((e) => e.message)).toEqual(['Inventory cache warmed for region']);
    const shortTerm = ctx.services.events.list({ q: '50', page: 1, pageSize: 10 });
    expect(shortTerm.items.length).toBeGreaterThanOrEqual(0); // LIKE fallback path does not error
  });

  it('pages events with an opaque cursor without overlap', async () => {
    for (let i = 0; i < 5; i += 1) {
      await ingest(ctx, { service: 'cursor-svc', idempotencyKey: `cursor-000${i}` });
    }
    const seen = new Set<string>();
    let cursor: string | undefined = '';
    for (let page = 0; page < 3; page += 1) {
      const result = ctx.services.events.list({ page: 1, pageSize: 25, cursor, limit: 2 });
      for (const item of result.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(seen.size).toBe(5);
    expect(() => ctx.services.events.list({ page: 1, pageSize: 25, cursor: 'not-a-cursor' })).toThrow(/cursor/i);
  });

  it('scopes idempotency keys per API key', async () => {
    const keyOne = ctx.apiKey;
    const first = await ingest(ctx, { idempotencyKey: 'shared-key-001' }, keyOne);
    expect(first.status).toBe(201);
    const replay = await ingest(ctx, { idempotencyKey: 'shared-key-001' }, keyOne);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const other = ctx.services.auth.createApiKey(ctx.users.admin, 'other-key');
    const secondKey = await ingest(ctx, { idempotencyKey: 'shared-key-001' }, other.key);
    expect(secondKey.status).toBe(201);
    expect(secondKey.body.event.id).not.toBe(first.body.event.id);
  });

  it('enforces a per-key per-minute ingestion quota', async () => {
    const created = ctx.services.auth.createApiKey(ctx.users.admin, 'quota-key', { rateLimitPerMinute: 2 });
    expect((await ingest(ctx, { idempotencyKey: 'quota-0001' }, created.key)).status).toBe(201);
    expect((await ingest(ctx, { idempotencyKey: 'quota-0002' }, created.key)).status).toBe(201);
    const third = await ingest(ctx, { idempotencyKey: 'quota-0003' }, created.key);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('rate_limited');
  });

  it('counts rate limits in the database so processes share them', () => {
    const repo = new RateLimitRepository(ctx.db);
    const t0 = 1_780_000_000_000;
    expect(repo.hit('login', '1.2.3.4', 60_000, t0).count).toBe(1);
    const second = repo.hit('login', '1.2.3.4', 60_000, t0 + 1000);
    expect(second.count).toBe(2);
    repo.decrement('login', '1.2.3.4', second.windowStart);
    expect(repo.hit('login', '1.2.3.4', 60_000, t0 + 2000).count).toBe(2);
    expect(repo.hit('login', '9.9.9.9', 60_000, t0).count).toBe(1);
  });

  it('elects a single worker leader with expiry takeover', () => {
    const a = new WorkerLock(ctx.db, 'holder-a');
    const b = new WorkerLock(ctx.db, 'holder-b');
    const t0 = new Date('2026-06-01T12:00:00.000Z');
    expect(a.tryAcquire(t0, 60_000)).toBe(true);
    expect(b.tryAcquire(t0, 60_000)).toBe(false);
    expect(a.tryAcquire(new Date(t0.getTime() + 30_000), 60_000)).toBe(true); // renew
    expect(b.tryAcquire(new Date(t0.getTime() + 45_000), 60_000)).toBe(false);
    expect(b.tryAcquire(new Date(t0.getTime() + 120_000), 60_000)).toBe(true); // expired takeover
    b.release();
    expect(a.tryAcquire(new Date(t0.getTime() + 121_000), 60_000)).toBe(true);
  });

  it('rotates on-call assignment by period', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const service = await admin.agent.post('/api/services').set('x-csrf-token', admin.csrfToken).send({
      name: 'rotate-svc',
      displayName: 'Rotate SVC',
      onCallRotation: {
        userIds: [ctx.users.responder.id, ctx.users.admin.id],
        periodMinutes: 1440,
      },
    });
    expect(service.status).toBe(201);
    await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ name: 'Rotate rule', servicePattern: 'rotate-svc', threshold: 1, cooldownSeconds: 0 }));

    await ingest(ctx, { service: 'rotate-svc', idempotencyKey: 'rotate-0001' });
    const first = ctx.services.incidents.list({ page: 1, pageSize: 10 }).items[0]!;
    expect(first.assignedTo).toBe(ctx.users.responder.id);
    const acked = ctx.services.incidents.acknowledge(first.id, ctx.users.admin, first.version);
    ctx.services.incidents.resolve(first.id, ctx.users.admin, acked.version, 'Resolved for rotation test purposes.');

    ctx.clock.advance(25 * 3_600_000);
    await ingest(ctx, { service: 'rotate-svc', idempotencyKey: 'rotate-0002' });
    const all = ctx.services.incidents.list({ page: 1, pageSize: 10 });
    const second = all.items.find((incident) => incident.id !== first.id)!;
    expect(second.assignedTo).toBe(ctx.users.admin.id);
  });

  it('matches the RFC 4226 TOTP test vector', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII 12345678901234567890
    expect(generateTotp(secret, 59_000)).toBe('287082');
    expect(verifyTotp(secret, '287082', 59_000)).toBe(true);
    expect(verifyTotp(secret, '287082', 89_000)).toBe(true); // one step grace
    expect(verifyTotp(secret, '000000', 59_000)).toBe(false);
  });

  it('requires a valid TOTP code after password when MFA is enabled', async () => {
    ctx.cleanup();
    ctx = await createTestContext({ mfaEncryptionKey: 'ab'.repeat(32) });
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const setup = await admin.agent.post('/api/auth/mfa/setup').set('x-csrf-token', admin.csrfToken).send({});
    expect(setup.status).toBe(200);
    const secret = setup.body.secret as string;

    const codeNow = () => generateTotp(secret, ctx.clock.now().getTime());
    const confirm = await admin.agent
      .post('/api/auth/mfa/confirm')
      .set('x-csrf-token', admin.csrfToken)
      .send({ code: codeNow() });
    expect(confirm.status).toBe(200);
    expect(confirm.body.backupCodes).toHaveLength(8);

    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.mfaRequired).toBe(true);
    expect(login.headers['set-cookie']).toBeUndefined();
    const challenge = login.body.challengeToken as string;

    const wrong = codeNow() === '000000' ? '111111' : '000000';
    const badMfa = await request(ctx.app).post('/api/auth/login/mfa').send({ challengeToken: challenge, code: wrong });
    expect(badMfa.status).toBe(401);

    const mfaAgent = request.agent(ctx.app);
    const goodMfa = await mfaAgent.post('/api/auth/login/mfa').send({ challengeToken: challenge, code: codeNow() });
    expect(goodMfa.status).toBe(200);
    const me = await mfaAgent.get('/api/auth/me');
    expect(me.status).toBe(200);
  });

  it('streams realtime events over SSE to authenticated operators', async () => {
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
      const stream = await fetch(`${base}/api/realtime`, {
        headers: { cookie },
        signal: controller.signal,
      });
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toContain('text/event-stream');

      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const ingestResponse = await fetch(`${base}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': ctx.apiKey },
        body: JSON.stringify(eventPayload({ service: 'sse-svc', idempotencyKey: 'sse-probe-001' })),
      });
      expect(ingestResponse.status).toBe(201);
      await ingestResponse.body?.cancel();

      const deadline = Date.now() + 10_000;
      while (!buffer.includes('event.created') && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('sse timeout')), 10_000)),
        ]);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      controller.abort();
      expect(buffer).toContain('event.created');
      expect(buffer).toContain('sse-svc');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('validates TLS configuration pairing and file existence', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', DATABASE_PATH: ':memory:', TLS_CERT_PATH: '/tmp/cert.pem' }))
      .toThrow(/together/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        DATABASE_PATH: ':memory:',
        TLS_CERT_PATH: '/tmp/nope-cert.pem',
        TLS_KEY_PATH: '/tmp/nope-key.pem',
      }),
    ).toThrow(/does not exist/);
  });
});
