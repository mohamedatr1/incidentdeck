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
  VIEWER_EMAIL,
  type TestContext,
} from './helpers';

function sessionCookie(response: request.Response): string {
  const raw = response.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : [raw].filter(Boolean);
  const cookie = cookies.find((entry) => String(entry).startsWith('id_session='));
  if (!cookie) throw new Error('Session cookie not set');
  return cookie;
}

describe('authentication, authorization and CSRF', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('stores passwords as Argon2id hashes and never returns them', async () => {
    const row = ctx.db.prepare('SELECT password_hash FROM users WHERE email = ?').get(ADMIN_EMAIL) as {
      password_hash: string;
    };
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(row.password_hash).not.toContain(TEST_PASSWORD);
    const response = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain('password');
    expect(JSON.stringify(response.body)).not.toContain('argon2');
    expect(JSON.stringify(response.body)).not.toContain(TEST_PASSWORD);
  });

  it('returns the same generic error for unknown users and wrong passwords', async () => {
    const unknown = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'nobody@test.local', password: TEST_PASSWORD });
    const wrong = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'definitely-wrong-password' });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
    expect(unknown.body.error.message).toBe('Invalid email or password');
  });

  it('issues a hardened session cookie and supports /me and logout', async () => {
    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const cookie = sessionCookie(login);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\//i);
    expect(cookie).toMatch(/Max-Age=/i);
    expect(cookie).not.toMatch(/Secure/i);

    const me = await request(ctx.app).get('/api/auth/me').set('cookie', cookie.split(';')[0]!);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(ADMIN_EMAIL);
    expect(me.body.csrfToken).toBe(login.body.csrfToken);

    const logout = await request(ctx.app)
      .post('/api/auth/logout')
      .set('cookie', cookie.split(';')[0]!)
      .set('x-csrf-token', login.body.csrfToken);
    expect(logout.status).toBe(204);
    const after = await request(ctx.app).get('/api/auth/me').set('cookie', cookie.split(';')[0]!);
    expect(after.status).toBe(401);
  });

  it('sets the Secure cookie flag when configured', async () => {
    const secureCtx = await createTestContext({ cookieSecure: true });
    try {
      const login = await request(secureCtx.app)
        .post('/api/auth/login')
        .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
      expect(sessionCookie(login)).toMatch(/Secure/i);
    } finally {
      secureCtx.cleanup();
    }
  });

  it('rejects unauthenticated reads and mutations', async () => {
    expect((await request(ctx.app).get('/api/overview')).status).toBe(401);
    expect((await request(ctx.app).get('/api/incidents')).status).toBe(401);
    expect((await request(ctx.app).post('/api/rules').send(createRuleInput())).status).toBe(401);
    expect((await request(ctx.app).get('/api/health')).status).toBe(200);
  });

  it('requires a valid CSRF token on session mutations', async () => {
    const { agent } = await loginAgent(ctx.app, ADMIN_EMAIL);
    const missing = await agent.post('/api/rules').send(createRuleInput());
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('csrf_failed');

    const wrong = await agent
      .post('/api/rules')
      .set('x-csrf-token', 'not-the-token')
      .send(createRuleInput());
    expect(wrong.status).toBe(403);

    const logoutMissing = await agent.post('/api/auth/logout');
    expect(logoutMissing.status).toBe(403);
  });

  it('enforces role boundaries', async () => {
    const viewer = await loginAgent(ctx.app, VIEWER_EMAIL);
    const responder = await loginAgent(ctx.app, RESPONDER_EMAIL);
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);

    expect((await viewer.agent.get('/api/overview')).status).toBe(200);
    expect(
      (
        await viewer.agent
          .post('/api/rules')
          .set('x-csrf-token', viewer.csrfToken)
          .send(createRuleInput())
      ).status,
    ).toBe(403);
    expect(
      (
        await responder.agent
          .post('/api/rules')
          .set('x-csrf-token', responder.csrfToken)
          .send(createRuleInput())
      ).status,
    ).toBe(403);
    expect((await responder.agent.get('/api/auth/api-keys')).status).toBe(403);
    expect(
      (
        await viewer.agent
          .post('/api/events')
          .set('x-csrf-token', viewer.csrfToken)
          .send(eventPayload())
      ).status,
    ).toBe(403);
    expect((await admin.agent.get('/api/auth/api-keys')).status).toBe(200);

    const created = await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ threshold: 1, cooldownSeconds: 0 }));
    expect(created.status).toBe(201);

    const ingest = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload());
    expect(ingest.status).toBe(201);
    const incidents = await responder.agent.get('/api/incidents');
    const incident = incidents.body.items[0];
    expect(incident).toBeTruthy();

    const viewerAck = await viewer.agent
      .post(`/api/incidents/${incident.id}/acknowledge`)
      .set('x-csrf-token', viewer.csrfToken)
      .send({ version: incident.version });
    expect(viewerAck.status).toBe(403);

    const responderAck = await responder.agent
      .post(`/api/incidents/${incident.id}/acknowledge`)
      .set('x-csrf-token', responder.csrfToken)
      .send({ version: incident.version });
    expect(responderAck.status).toBe(200);
    expect(responderAck.body.incident.status).toBe('acknowledged');
  });

  it('allows API-key ingestion but not session-only reads', async () => {
    const ingest = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload());
    expect(ingest.status).toBe(201);
    expect((await request(ctx.app).get('/api/overview').set('x-api-key', ctx.apiKey)).status).toBe(401);
    expect((await request(ctx.app).post('/api/events').send(eventPayload())).status).toBe(401);
  });

  it('expires sessions server-side', async () => {
    const { agent } = await loginAgent(ctx.app, ADMIN_EMAIL);
    expect((await agent.get('/api/auth/me')).status).toBe(200);
    ctx.clock.advanceSeconds(12 * 60 * 60 + 1);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
  });

  it('revokes other sessions when a password changes', async () => {
    const first = await loginAgent(ctx.app, ADMIN_EMAIL);
    const second = await loginAgent(ctx.app, ADMIN_EMAIL);
    const changed = await first.agent
      .post('/api/auth/change-password')
      .set('x-csrf-token', first.csrfToken)
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'new-password-987654321' });
    expect(changed.status).toBe(204);
    expect((await first.agent.get('/api/auth/me')).status).toBe(200);
    expect((await second.agent.get('/api/auth/me')).status).toBe(401);

    const oldLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'new-password-987654321' });
    expect(newLogin.status).toBe(200);
  });

  it('rejects mass-assignment fields when creating users', async () => {
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const response = await admin.agent
      .post('/api/auth/users')
      .set('x-csrf-token', admin.csrfToken)
      .send({
        name: 'Injected Admin',
        email: 'inject@test.local',
        role: 'responder',
        password: 'a-strong-initial-password',
        disabled: false,
        id: 'usr_attacker_controlled',
      });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('validation_error');
  });

  it('rejects browser writes with a mismatched Origin', async () => {
    const evil = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .set('origin', 'https://evil.example')
      .send(eventPayload());
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe('origin_rejected');

    const evilLogin = await request(ctx.app)
      .post('/api/auth/login')
      .set('origin', 'https://evil.example')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    expect(evilLogin.status).toBe(403);

    const sameOrigin = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .set('host', 'localhost:5173')
      .set('origin', 'http://localhost:5173')
      .send(eventPayload());
    expect(sameOrigin.status).toBe(201);

    const serverClient = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send(eventPayload());
    expect(serverClient.status).toBe(201);
  });

  it('does not leak stack traces on validation errors', async () => {
    const response = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .send({ service: 'x' });
    expect(response.status).toBe(400);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toMatch(/\.ts:\d+|at Object\.|stack/i);
    expect(serialized).not.toContain(ctx.apiKey);
  });
});

describe('rate limiting', () => {
  it('rate limits failed logins', async () => {
    const ctx = await createTestContext({ loginRateLimit: 2 });
    try {
      const statuses: number[] = [];
      for (let index = 0; index < 3; index += 1) {
        const response = await request(ctx.app)
          .post('/api/auth/login')
          .send({ email: ADMIN_EMAIL, password: 'wrong-password' });
        statuses.push(response.status);
        if (index === 2) expect(response.body.error.code).toBe('rate_limited');
      }
      expect(statuses).toEqual([401, 401, 429]);
    } finally {
      ctx.cleanup();
    }
  });

  it('rate limits event ingestion at the boundary', async () => {
    const ctx = await createTestContext({ ingestRateLimit: 2 });
    try {
      const first = await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(eventPayload({ idempotencyKey: 'rate-limit-key-1' }));
      const second = await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(eventPayload({ idempotencyKey: 'rate-limit-key-2' }));
      const third = await request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .send(eventPayload({ idempotencyKey: 'rate-limit-key-3' }));
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('rate_limited');
    } finally {
      ctx.cleanup();
    }
  });
});
