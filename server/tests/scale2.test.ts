import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { generateTotp } from '../src/services/totp';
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

async function raiseIncident(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
  const rule = await admin.agent
    .post('/api/rules')
    .set('x-csrf-token', admin.csrfToken)
    .send(createRuleInput({ threshold: 1, cooldownSeconds: 0, windowSeconds: 120, ...overrides }));
  expect(rule.status).toBe(201);
  const response = await ingest(ctx, { idempotencyKey: `raise-${crypto.randomUUID()}` });
  expect(response.status).toBe(201);
  return ctx.services.incidents.list({ page: 1, pageSize: 10 }).items[0]!;
}

describe('remaining-work tranche', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('encrypts event metadata at rest and decrypts it on read', async () => {
    ctx.cleanup();
    ctx = await createTestContext({ metadataEncryptionKey: 'cd'.repeat(32) });
    const response = await ingest(ctx, {
      metadata: { token: 'super-secret-value' },
      idempotencyKey: 'enc-meta-0001',
    });
    expect(response.status).toBe(201);
    const raw = ctx.db.prepare('SELECT metadata FROM events WHERE id = ?').get(response.body.event.id) as {
      metadata: string;
    };
    expect(raw.metadata).toContain('__incidentdeck_enc_v1');
    expect(raw.metadata).not.toContain('super-secret-value');
    expect(response.body.event.metadata.token).toBe('super-secret-value');
    const listed = ctx.services.events.list({ page: 1, pageSize: 5 });
    expect(listed.items[0]!.metadata?.token).toBe('super-secret-value');
  });

  it('enforces a configurable maximum number of reopens', async () => {
    ctx.services.settings.update(ctx.users.admin, { maxReopens: 1 });
    const incident = await raiseIncident(ctx);
    const acked = ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version);
    const resolved = ctx.services.incidents.resolve(incident.id, ctx.users.admin, acked.version, 'First resolution for the limit test.');
    const reopened = ctx.services.incidents.reopen(incident.id, ctx.users.admin, resolved.version, 'Regression came back.');
    expect(reopened.reopenCount).toBe(1);
    const ackedAgain = ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, reopened.version);
    const resolvedAgain = ctx.services.incidents.resolve(incident.id, ctx.users.admin, ackedAgain.version, 'Second resolution for the limit test.');
    expect(() =>
      ctx.services.incidents.reopen(incident.id, ctx.users.admin, resolvedAgain.version, 'Try to reopen again.'),
    ).toThrow(/maximum number of reopens/);
  });

  it('links at most RULE_LINK_LIMIT events per firing', async () => {
    ctx.cleanup();
    ctx = await createTestContext({ ruleLinkLimit: 2 });
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    await admin.agent
      .post('/api/rules')
      .set('x-csrf-token', admin.csrfToken)
      .send(createRuleInput({ threshold: 5, windowSeconds: 300, cooldownSeconds: 0 }));
    for (let i = 0; i < 5; i += 1) {
      expect((await ingest(ctx, { idempotencyKey: `link-limit-${i}` })).status).toBe(201);
    }
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    expect(ctx.services.events.countForIncident(incident.id)).toBe(2);
  });

  it('issues single-use MFA backup codes and rotation invalidates old ones', async () => {
    ctx.cleanup();
    ctx = await createTestContext({ mfaEncryptionKey: 'ab'.repeat(32) });
    const admin = await loginAgent(ctx.app, ADMIN_EMAIL);
    const setup = await admin.agent.post('/api/auth/mfa/setup').set('x-csrf-token', admin.csrfToken).send({});
    const secret = setup.body.secret as string;
    const confirm = await admin.agent
      .post('/api/auth/mfa/confirm')
      .set('x-csrf-token', admin.csrfToken)
      .send({ code: generateTotp(secret, ctx.clock.now().getTime()) });
    expect(confirm.status).toBe(200);
    const codes = confirm.body.backupCodes as string[];
    expect(codes).toHaveLength(8);

    const login1 = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const challenge1 = login1.body.challengeToken as string;
    const withBackup = await request(ctx.app)
      .post('/api/auth/login/mfa')
      .send({ challengeToken: challenge1, code: codes[0] });
    expect(withBackup.status).toBe(200);

    // Reusing the consumed backup code must fail.
    const login2 = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const challenge2 = login2.body.challengeToken as string;
    const reuse = await request(ctx.app)
      .post('/api/auth/login/mfa')
      .send({ challengeToken: challenge2, code: codes[0] });
    expect(reuse.status).toBe(401);

    const session = request.agent(ctx.app);
    const sessionLogin = await session
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const sessionChallenge = sessionLogin.body.challengeToken as string;
    const sessionMfa = await session
      .post('/api/auth/login/mfa')
      .send({ challengeToken: sessionChallenge, code: generateTotp(secret, ctx.clock.now().getTime()) });
    expect(sessionMfa.status).toBe(200);
    const me = await session.get('/api/auth/me');
    const csrf = me.body.csrfToken as string;
    const regenerated = await session
      .post('/api/auth/mfa/backup-codes')
      .set('x-csrf-token', csrf)
      .send({});
    expect(regenerated.status).toBe(200);
    const freshCodes = regenerated.body.backupCodes as string[];
    expect(freshCodes).toHaveLength(8);
    expect(freshCodes).not.toContain(codes[1]);

    const login3 = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: ADMIN_EMAIL, password: TEST_PASSWORD });
    const oldCode = await request(ctx.app)
      .post('/api/auth/login/mfa')
      .send({ challengeToken: login3.body.challengeToken, code: codes[1] });
    expect(oldCode.status).toBe(401);
  });

  it('completes a generic OIDC SSO flow against a mock issuer', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as object), kid: 'test-key', alg: 'RS256', use: 'sig' };
    let issuer = '';
    let expectedNonce = '';
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const mock = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', issuer);
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/.well-known/openid-configuration') {
        res.end(JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }));
        return;
      }
      if (url.pathname === '/jwks') {
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const header = b64({ alg: 'RS256', typ: 'JWT', kid: 'test-key' });
        const payload = b64({
          iss: issuer,
          aud: 'incidentdeck-test',
          sub: 'sso-user-1',
          email: 'sso.operator@example.com',
          email_verified: true,
          name: 'SSO Operator',
          nonce: expectedNonce,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
        });
        const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), {
          key: privateKey,
          padding: crypto.constants.RSA_PKCS1_PADDING,
        });
        res.end(JSON.stringify({ id_token: `${header}.${payload}.${signature.toString('base64url')}` }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    try {
      const port = (mock.address() as AddressInfo).port;
      issuer = `http://127.0.0.1:${port}`;
      ctx.cleanup();
      ctx = await createTestContext({
        oidc: { issuerUrl: issuer, clientId: 'incidentdeck-test', clientSecret: 'test-secret' },
      });

      const config = await request(ctx.app).get('/api/auth/config');
      expect(config.body.ssoEnabled).toBe(true);

      const login = await request(ctx.app).get('/api/auth/oidc/login');
      expect(login.status).toBe(302);
      const location = new URL(login.headers.location!);
      expect(location.origin + location.pathname).toBe(`${issuer}/authorize`);
      const state = location.searchParams.get('state')!;
      expectedNonce = location.searchParams.get('nonce')!;

      const agent = request.agent(ctx.app);
      const callback = await agent.get(`/api/auth/oidc/callback?code=test-code&state=${encodeURIComponent(state)}`);
      expect(callback.status).toBe(302);
      expect(callback.headers.location).toBe('/');
      const me = await agent.get('/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.body.user.email).toBe('sso.operator@example.com');
      expect(me.body.user.role).toBe('viewer');
    } finally {
      await new Promise<void>((resolve) => mock.close(() => resolve()));
    }
  });
});
