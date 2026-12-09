import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../src/db';
import { appliedMigrations, migrate } from '../src/db/migrate';
import { createTestContext, createRuleInput, eventPayload, TEST_PASSWORD, type TestContext } from './helpers';
import { createLogger } from '../src/logger';
import { createApp } from '../src/app';

describe('database migrations and persistence', () => {
  let ctx: TestContext | null = null;

  afterEach(() => {
    if (ctx) {
      ctx.cleanup();
      ctx = null;
    }
  });

  it('is idempotent and records applied migrations', async () => {
    ctx = await createTestContext();
    expect(appliedMigrations(ctx.db).length).toBeGreaterThanOrEqual(1);
    expect(migrate(ctx.db)).toEqual([]);
    const tables = ctx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'users',
        'sessions',
        'api_keys',
        'services',
        'events',
        'alert_rules',
        'alert_firings',
        'incidents',
        'incident_events',
        'incident_activity',
        'audit_log',
        'settings',
        'schema_migrations',
      ]),
    );
    const indexes = ctx.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    expect(indexes.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        'idx_events_service_occurred',
        'idx_events_severity_occurred',
        'ux_events_idem_global',
        'ux_events_idem_per_key',
        'ux_incidents_active_fingerprint',
        'idx_activity_incident_time',
      ]),
    );
  });

  it('detects a tampered migration checksum instead of silently accepting drift', async () => {
    ctx = await createTestContext();
    ctx.db.prepare('UPDATE schema_migrations SET checksum = ?').run('tampered');
    expect(() => migrate(ctx.db)).toThrow(/checksum mismatch/i);
  });

  it('survives closing and reopening the database file with events, incidents and audit intact', async () => {
    ctx = await createTestContext();
    ctx.services.rules.create(
      ctx.users.admin,
      createRuleInput({ threshold: 1, cooldownSeconds: 0 }) as never,
    );
    ctx.services.events.ingest(
      { kind: 'system', label: 'persistence-test' },
      eventPayload({ occurredAt: '2026-06-01T11:59:30.000Z', idempotencyKey: 'persist-key-1' }),
    );
    ctx.services.ruleEngine.evaluateService('checkout-api');
    const incident = ctx.services.incidents.list({ page: 1, pageSize: 5 }).items[0]!;
    ctx.services.incidents.acknowledge(incident.id, ctx.users.admin, incident.version);
    const databasePath = ctx.config.databasePath;
    const directory = ctx.directory;
    const incidentId = incident.id;

    closeDatabase(ctx.db);
    ctx = null;

    const reopened = openDatabase(databasePath);
    try {
      expect(migrate(reopened)).toEqual([]);
      const events = reopened.prepare('SELECT COUNT(*) AS count FROM events').get() as {
        count: number;
      };
      const incidents = reopened.prepare('SELECT COUNT(*) AS count FROM incidents').get() as {
        count: number;
      };
      const activity = reopened
        .prepare('SELECT COUNT(*) AS count FROM incident_activity WHERE incident_id = ?')
        .get(incidentId) as { count: number };
      const audit = reopened.prepare("SELECT COUNT(*) AS count FROM audit_log").get() as {
        count: number;
      };
      expect(events.count).toBe(1);
      expect(incidents.count).toBe(1);
      expect(activity.count).toBeGreaterThanOrEqual(3);
      expect(audit.count).toBeGreaterThanOrEqual(2);
      const status = reopened
        .prepare('SELECT status, version FROM incidents WHERE id = ?')
        .get(incidentId) as { status: string; version: number };
      expect(status.status).toBe('acknowledged');
    } finally {
      closeDatabase(reopened);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('opens a fresh app against an existing database without losing audit history', async () => {
    ctx = await createTestContext();
    ctx.services.events.ingest(
      { kind: 'system', label: 'persistence-test' },
      eventPayload({ idempotencyKey: 'persist-key-2' }),
    );
    const databasePath = ctx.config.databasePath;
    const directory = ctx.directory;
    const config = ctx.config;
    closeDatabase(ctx.db);
    ctx = null;

    const reopened = openDatabase(databasePath);
    const logger = createLogger({ ...config, logLevel: 'silent', logPretty: false });
    const app = createApp({ db: reopened, config, logger });
    const { default: request } = await import('supertest');
    const login = await request(app.app)
      .post('/api/auth/login')
      .send({ email: 'admin@test.local', password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    const response = await request(app.app)
      .get('/api/events')
      .set('cookie', login.headers['set-cookie']![0]!.split(';')[0]!);
    expect(response.status).toBe(200);
    expect(response.body.total).toBe(1);

    closeDatabase(reopened);
    fs.rmSync(directory, { recursive: true, force: true });
  });
});
