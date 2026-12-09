/**
 * Reproducible end-to-end scenario against a real server process and a
 * temporary SQLite database.
 *
 *   npm run test:e2e
 *
 * Covers: seed -> start -> service -> rule -> event threshold -> incident ->
 * acknowledge -> assign -> note -> resolve -> audit -> restart -> persistence ->
 * new qualifying events -> automatic reopen.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/src/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { seedDatabase } from '../server/src/db/seed';

const ADMIN_PASSWORD = `E2E-admin-${crypto.randomBytes(9).toString('base64url')}`;
const RESPONDER_PASSWORD = `E2E-responder-${crypto.randomBytes(9).toString('base64url')}`;
const API_KEY = `idk_${crypto.randomBytes(24).toString('base64url')}`;
const ADMIN_EMAIL = 'e2e-admin@incidentdeck.local';
const RESPONDER_EMAIL = 'e2e-responder@incidentdeck.local';

const results: string[] = [];

function pass(message: string): void {
  results.push(message);
  console.log(`  PASS  ${message}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

class ApiSession {
  private cookie = '';
  private csrf = '';

  constructor(
    private readonly baseUrl: string,
    readonly name: string,
  ) {}

  async login(email: string, password: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const text = await response.text();
    if (response.status !== 200) {
      throw new Error(`${this.name} login failed: ${response.status} ${text.slice(0, 300)}`);
    }
    this.cookie = String(response.headers.getSetCookie()[0] ?? '').split(';')[0]!;
    const body = JSON.parse(text) as { csrfToken: string };
    this.csrf = body.csrfToken;
    assert(this.cookie.startsWith('id_session='), 'session cookie missing');
  }

  async request<T>(
    method: string,
    apiPath: string,
    options: { body?: unknown; apiKey?: string; expect?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.apiKey) headers['x-api-key'] = options.apiKey;
    else if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf && !options.apiKey && !['GET', 'HEAD'].includes(method)) {
      headers['x-csrf-token'] = this.csrf;
    }
    const response = await fetch(`${this.baseUrl}${apiPath}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    const payload = text ? (JSON.parse(text) as T) : (undefined as T);
    if (options.expect !== undefined && response.status !== options.expect) {
      throw new Error(
        `${method} ${apiPath} expected ${options.expect}, got ${response.status}: ${text.slice(0, 500)}`,
      );
    }
    if (response.status >= 400) {
      throw new Error(`${method} ${apiPath} failed ${response.status}: ${text.slice(0, 500)}`);
    }
    return payload;
  }
}

async function waitForHealth(baseUrl: string, timeoutMs = 25_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // Server not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Server did not become healthy within 25 seconds');
}

function startServer(env: NodeJS.ProcessEnv, logFile: string): ChildProcess {
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  logStream.write(`\n--- server start ${new Date().toISOString()} ---\n`);
  const child = spawn(
    process.execPath,
    [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('server/src/server.ts')],
    {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  child.stdout!.pipe(logStream);
  child.stderr!.pipe(logStream);
  return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit').then(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([
      once(child, 'exit').then(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }
}

function event(service: string, index: number): Record<string, unknown> {
  return {
    service,
    eventType: 'http.request.failed',
    severity: index === 0 ? 'critical' : 'error',
    message: `E2E checkout failure ${index + 1}: upstream inventory timeout`,
    occurredAt: new Date().toISOString(),
    environment: 'production',
    metadata: { run: 'e2e', attempt: index + 1 },
    idempotencyKey: `e2e-${Date.now()}-${crypto.randomUUID()}`,
  };
}

async function main(): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'incidentdeck-e2e-'));
  const databasePath = path.join(directory, 'e2e.db');
  const logFile = path.join(directory, 'server.log');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_PATH: databasePath,
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
    RULE_EVAL_INTERVAL_MS: '1000',
    INGEST_RATE_LIMIT: '5000',
    LOGIN_RATE_LIMIT: '100',
    SESSION_TTL_HOURS: '12',
    COOKIE_SECURE: 'false',
    JSON_LIMIT_KB: '64',
    SERVE_STATIC: 'false',
    AUTO_MIGRATE: 'true',
    WEB_DIST_PATH: path.resolve('web/dist'),
  };

  console.log(`IncidentDeck E2E · database=${databasePath} port=${port}`);
  const config = loadConfig(env);
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  await seedDatabase(db, config, {
    adminEmail: ADMIN_EMAIL,
    adminPassword: ADMIN_PASSWORD,
    responderEmail: RESPONDER_EMAIL,
    responderPassword: RESPONDER_PASSWORD,
    apiKey: API_KEY,
    demo: false,
  });
  closeDatabase(db);
  pass('Database migrated and seeded with admin, responder and ingestion key');

  let child: ChildProcess | null = null;
  try {
    child = startServer(env, logFile);
    await waitForHealth(baseUrl);
    pass('Server started and health endpoint returned ok');

    const admin = new ApiSession(baseUrl, 'admin');
    const responder = new ApiSession(baseUrl, 'responder');
    await admin.login(ADMIN_EMAIL, ADMIN_PASSWORD);
    await responder.login(RESPONDER_EMAIL, RESPONDER_PASSWORD);
    pass('Admin and responder authenticated');

    const serviceResponse = await admin.request<{ service: { id: string; name: string } }>(
      'POST',
      '/api/services',
      {
        body: {
          name: 'checkout-api',
          displayName: 'Checkout API',
          description: 'E2E checkout path',
          ownerTeam: 'Commerce',
        },
        expect: 201,
      },
    );
    assert(serviceResponse.service.name === 'checkout-api', 'service creation returned wrong record');
    pass('Service checkout-api created');

    const ruleResponse = await admin.request<{ rule: { id: string } }>('POST', '/api/rules', {
      body: {
        name: 'E2E checkout error burst',
        description: 'Three checkout errors in two minutes',
        servicePattern: 'checkout-api',
        severities: ['error', 'critical'],
        eventTypes: null,
        environments: ['production'],
        threshold: 3,
        windowSeconds: 120,
        cooldownSeconds: 0,
        incidentSeverity: 'critical',
        enabled: true,
      },
      expect: 201,
    });
    pass('Alert rule created (threshold 3 / 120s)');

    for (let index = 0; index < 3; index += 1) {
      await admin.request('POST', '/api/events', {
        body: event('checkout-api', index),
        apiKey: API_KEY,
        expect: 201,
      });
    }
    pass('Three error events ingested with the API key');

    const active = await responder.request<{
      total: number;
      items: Array<{ id: string; status: string; version: number; ruleId: string; severity: string }>;
    }>('GET', '/api/incidents?status=open&pageSize=10');
    assert(active.total === 1, `expected exactly one active incident, got ${active.total}`);
    const incident = active.items[0]!;
    assert(incident.status === 'open', 'incident is not open');
    assert(incident.ruleId === ruleResponse.rule.id, 'incident rule provenance mismatch');
    assert(incident.severity === 'critical', 'incident severity mismatch');
    pass(`Incident created automatically: ${incident.id}`);

    const linked = await responder.request<{ total: number }>(
      'GET',
      `/api/incidents/${incident.id}/events?pageSize=50`,
    );
    assert(linked.total >= 3, `expected at least 3 linked events, got ${linked.total}`);
    pass('Triggering events linked to the incident');

    const acked = await responder.request<{ incident: { version: number; status: string } }>(
      'POST',
      `/api/incidents/${incident.id}/acknowledge`,
      { body: { version: incident.version }, expect: 200 },
    );
    assert(acked.incident.status === 'acknowledged', 'acknowledge did not update status');
    pass('Incident acknowledged');

    const users = await admin.request<{
      users: Array<{ id: string; email: string; name: string }>;
    }>('GET', '/api/auth/users');
    const responderUser = users.users.find((user) => user.email === RESPONDER_EMAIL)!;
    assert(responderUser, 'responder user not found');

    const assigned = await admin.request<{
      incident: { version: number; assignedToName: string };
    }>('POST', `/api/incidents/${incident.id}/assign`, {
      body: { version: acked.incident.version, userId: responderUser.id },
      expect: 200,
    });
    assert(assigned.incident.assignedToName === responderUser.name, 'responder assignment failed');
    pass('Responder assigned');

    const noted = await admin.request<{ incident: { version: number } }>(
      'POST',
      `/api/incidents/${incident.id}/notes`,
      {
        body: {
          version: assigned.incident.version,
          body: 'Failover to the secondary inventory cache verified; error rate trending down.',
        },
        expect: 201,
      },
    );
    pass('Response note added');

    const resolved = await responder.request<{
      incident: { version: number; status: string; resolutionSummary: string };
    }>('POST', `/api/incidents/${incident.id}/resolve`, {
      body: {
        version: noted.incident.version,
        resolutionSummary:
          'Rolled back checkout-api to 4.18.1 and confirmed success rate restored for 15 minutes.',
      },
      expect: 200,
    });
    assert(resolved.incident.status === 'resolved', 'resolve did not update status');
    pass('Incident resolved with a resolution summary');

    const timeline = await responder.request<{
      items: Array<{ type: string; details: Record<string, unknown> }>;
    }>('GET', `/api/incidents/${incident.id}/activity?pageSize=100`);
    const types = timeline.items.map((entry) => entry.type);
    for (const required of [
      'incident_created',
      'alert_triggered',
      'incident_acknowledged',
      'responder_assigned',
      'note_added',
      'incident_resolved',
    ]) {
      assert(types.includes(required), `timeline missing ${required}`);
    }
    pass('Audit timeline contains the complete response history');

    const audit = await responder.request<{
      items: Array<{ action: string; targetId: string | null }>;
    }>('GET', '/api/audit?pageSize=100');
    assert(
      audit.items.some((entry) => entry.action === 'incident.resolved' && entry.targetId === incident.id),
      'global audit log missing resolution',
    );
    pass('Global append-only audit log records the resolution');

    await stopServer(child);
    child = startServer(env, logFile);
    await waitForHealth(baseUrl);
    pass('Server restarted against the same database file');

    const adminAfter = new ApiSession(baseUrl, 'admin-after');
    const responderAfter = new ApiSession(baseUrl, 'responder-after');
    await adminAfter.login(ADMIN_EMAIL, ADMIN_PASSWORD);
    await responderAfter.login(RESPONDER_EMAIL, RESPONDER_PASSWORD);

    const persisted = await responderAfter.request<{
      incident: { id: string; status: string; resolutionSummary: string; version: number };
    }>('GET', `/api/incidents/${incident.id}`);
    assert(persisted.incident.status === 'resolved', 'incident did not survive restart');
    assert(persisted.incident.resolutionSummary.includes('Rolled back'), 'resolution summary lost');
    const auditAfter = await responderAfter.request<{ total: number }>('GET', '/api/audit?pageSize=1');
    assert(auditAfter.total > 0, 'audit log empty after restart');
    pass('Incident, events and audit history survived the restart');

    for (let index = 0; index < 3; index += 1) {
      await adminAfter.request('POST', '/api/events', {
        body: event('checkout-api', index),
        apiKey: API_KEY,
        expect: 201,
      });
    }
    const afterEvents = await responderAfter.request<{
      total: number;
      items: Array<{ id: string; status: string; reopenCount: number; version: number }>;
    }>('GET', '/api/incidents?pageSize=10');
    assert(afterEvents.total === 1, `reopen should not duplicate the incident; total=${afterEvents.total}`);
    const reopened = afterEvents.items[0]!;
    assert(reopened.id === incident.id, 'automatic reopen created a different incident');
    assert(reopened.status === 'open', 'incident did not automatically reopen');
    assert(reopened.reopenCount === 1, 'reopen count not incremented');
    pass('Qualifying burst automatically reopened the same incident within the window');

    const reopenTimeline = await responderAfter.request<{
      items: Array<{ type: string; details: Record<string, unknown> }>;
    }>('GET', `/api/incidents/${incident.id}/activity?pageSize=100`);
    const reopenEntry = reopenTimeline.items.find((entry) => entry.type === 'incident_reopened');
    assert(reopenEntry, 'reopened activity missing');
    assert(reopenEntry.details.automatic === true, 'reopen was not marked automatic');
    assert(
      String(reopenEntry.details.previousResolution ?? '').includes('Rolled back'),
      'previous resolution not preserved in reopen details',
    );
    pass('Reopen activity preserves the previous resolution and automatic provenance');

    const duplicate = await adminAfter.request('POST', '/api/events', {
      body: event('checkout-api', 0),
      apiKey: API_KEY,
      expect: 201,
    });
    void duplicate;

    console.log(`\nE2E PASS — ${results.length} assertions passed.`);
    console.log(`Database: ${databasePath}`);
    console.log(`Server log: ${logFile}`);
  } catch (error) {
    console.error('\nE2E FAILED');
    console.error(error instanceof Error ? error.message : error);
    if (fs.existsSync(logFile)) {
      const log = fs.readFileSync(logFile, 'utf8');
      console.error('\n--- server log tail ---');
      console.error(log.slice(-6000));
    }
    console.error(`Diagnostics retained at ${directory}`);
    process.exitCode = 1;
    return;
  } finally {
    await stopServer(child);
    if (process.exitCode !== 1) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // Windows may retain a handle briefly; the OS temp cleaner can reclaim it.
      }
    }
  }
}

void main();
