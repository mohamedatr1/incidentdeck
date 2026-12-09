import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import argon2 from 'argon2';
import { createApp } from '../src/app';
import { loadConfig, type AppConfig } from '../src/config';
import { closeDatabase, openDatabase, type Db } from '../src/db';
import { migrate } from '../src/db/migrate';
import { ApiKeyRepository } from '../src/db/repositories/apiKeys';
import { UserRepository } from '../src/db/repositories/users';
import { createLogger } from '../src/logger';
import type { Clock } from '../src/services/audit';
import type { ServiceContainer } from '../src/services';
import { newId, type Role, type UserIdentity } from '../src/types';

export const TEST_PASSWORD = 'correct-horse-battery-staple';
export const TEST_API_KEY = 'idk_test_key_0123456789abcdef';
export const ADMIN_EMAIL = 'admin@test.local';
export const RESPONDER_EMAIL = 'responder@test.local';
export const VIEWER_EMAIL = 'viewer@test.local';

let passwordHashPromise: Promise<string> | null = null;

export function testPasswordHash(): Promise<string> {
  if (!passwordHashPromise) passwordHashPromise = argon2.hash(TEST_PASSWORD, { type: argon2.argon2id });
  return passwordHashPromise;
}

export class TestClock implements Clock {
  private current: Date;
  constructor(iso = '2026-06-01T12:00:00.000Z') {
    this.current = new Date(iso);
  }
  now(): Date {
    return new Date(this.current.getTime());
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
  advanceSeconds(seconds: number): void {
    this.advance(seconds * 1000);
  }
  set(iso: string): void {
    this.current = new Date(iso);
  }
}

export interface TestContext {
  db: Db;
  app: Express;
  config: AppConfig;
  services: ServiceContainer;
  clock: TestClock;
  directory: string;
  users: {
    admin: UserIdentity;
    responder: UserIdentity;
    viewer: UserIdentity;
  };
  apiKey: string;
  cleanup(): void;
}

export interface TestContextOptions {
  loginRateLimit?: number;
  ingestRateLimit?: number;
  clock?: TestClock;
  jsonLimitKb?: number;
  cookieSecure?: boolean;
  mfaEncryptionKey?: string;
  metadataEncryptionKey?: string;
  ruleLinkLimit?: number;
  oidc?: { issuerUrl: string; clientId: string; clientSecret: string; defaultRole?: 'viewer' | 'responder' };
  databaseEncryptionKey?: string;
  users?: Array<{ email: string; name: string; role: Role }>;
}

export async function createTestContext(options: TestContextOptions = {}): Promise<TestContext> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'incidentdeck-test-'));
  const databasePath = path.join(directory, 'test.db');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_PATH: databasePath,
    LOG_LEVEL: 'silent',
    LOG_PRETTY: 'false',
    RULE_EVAL_INTERVAL_MS: '1000',
    INGEST_RATE_LIMIT: String(options.ingestRateLimit ?? 10_000),
    LOGIN_RATE_LIMIT: String(options.loginRateLimit ?? 1000),
    SESSION_TTL_HOURS: '12',
    COOKIE_SECURE: String(options.cookieSecure ?? false),
    TRUST_PROXY: 'false',
    JSON_LIMIT_KB: String(options.jsonLimitKb ?? 64),
    SERVE_STATIC: 'false',
    WEB_DIST_PATH: './web/dist',
    AUTO_MIGRATE: 'true',
    MFA_ENCRYPTION_KEY: options.mfaEncryptionKey ?? '',
    METADATA_ENCRYPTION_KEY: options.metadataEncryptionKey ?? '',
    RULE_LINK_LIMIT: String(options.ruleLinkLimit ?? 100),
    OIDC_ISSUER_URL: options.oidc?.issuerUrl ?? '',
    OIDC_CLIENT_ID: options.oidc?.clientId ?? '',
    OIDC_CLIENT_SECRET: options.oidc?.clientSecret ?? '',
    OIDC_DEFAULT_ROLE: options.oidc?.defaultRole ?? 'viewer',
    DATABASE_ENCRYPTION_KEY: options.databaseEncryptionKey ?? '',
    SHUTDOWN_TIMEOUT_MS: '10000',
  });
  const db = openDatabase(databasePath, options.databaseEncryptionKey ?? null);
  migrate(db);
  const logger = createLogger({ ...config, logLevel: 'silent', logPretty: false });
  const clock = options.clock ?? new TestClock();
  const { app, services } = createApp({ db, config, logger, clock });

  const passwordHash = await testPasswordHash();
  const userRepo = new UserRepository(db);
  const specs = options.users ?? [
    { email: ADMIN_EMAIL, name: 'Admin Operator', role: 'admin' as const },
    { email: RESPONDER_EMAIL, name: 'Responder Ready', role: 'responder' as const },
    { email: VIEWER_EMAIL, name: 'Viewer Only', role: 'viewer' as const },
  ];
  const created: Record<string, UserIdentity> = {};
  for (const spec of specs) {
    const row = userRepo.create({
      id: newId('usr'),
      email: spec.email,
      name: spec.name,
      passwordHash,
      role: spec.role,
      now: clock.now().toISOString(),
    });
    created[spec.role] = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    };
  }

  const admin = created.admin ?? {
    id: 'usr_fixture_admin',
    email: ADMIN_EMAIL,
    name: 'Admin',
    role: 'admin' as const,
  };
  new ApiKeyRepository(db).create({
    id: newId('key'),
    name: 'Test ingestor',
    keyHash: crypto.createHash('sha256').update(TEST_API_KEY).digest('hex'),
    prefix: TEST_API_KEY.slice(0, 12),
    createdBy: admin.id,
    now: clock.now().toISOString(),
  });

  return {
    db,
    app,
    config,
    services,
    clock,
    directory,
    users: {
      admin,
      responder: created.responder ?? admin,
      viewer: created.viewer ?? admin,
    },
    apiKey: TEST_API_KEY,
    cleanup() {
      closeDatabase(db);
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // Windows can briefly retain WAL handles; temp cleanup is best-effort.
      }
    },
  };
}

export async function loginAgent(
  app: Express,
  email: string,
  password = TEST_PASSWORD,
): Promise<{ agent: ReturnType<typeof request.agent>; csrfToken: string; user: UserIdentity }> {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/login').send({ email, password });
  if (response.status !== 200) {
    throw new Error(`Login failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return {
    agent,
    csrfToken: response.body.csrfToken,
    user: response.body.user as UserIdentity,
  };
}

export function eventPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    service: 'checkout-api',
    eventType: 'http.request.failed',
    severity: 'error',
    message: 'Checkout returned 503',
    environment: 'production',
    idempotencyKey: `idem-${crypto.randomUUID()}`,
    metadata: { status: 503 },
    ...overrides,
  };
}

export function createRuleInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Checkout error burst',
    description: 'Five errors in two minutes',
    servicePattern: 'checkout-api',
    severities: ['error', 'critical'],
    eventTypes: null,
    environments: null,
    threshold: 3,
    windowSeconds: 120,
    cooldownSeconds: 300,
    incidentSeverity: 'error',
    enabled: true,
    ...overrides,
  };
}

export async function requestAsAdmin(
  ctx: TestContext,
  method: 'post' | 'patch' | 'delete',
  url: string,
  body?: unknown,
) {
  const { agent, csrfToken } = await loginAgent(ctx.app, ADMIN_EMAIL);
  return agent[method](url).set('x-csrf-token', csrfToken).send(body as never);
}
