/**
 * Local load smoke — not a benchmark suite.
 *
 *   npm run test:load
 *
 * Starts a real server on a temporary database, ingests 600 events through
 * the public API-key endpoint with 25-way concurrency, then times the main
 * authenticated reads (overview, incidents, events). Budgets are generous
 * on purpose: this proves the pipeline stays responsive under a burst on
 * ordinary hardware; it is not a capacity certification.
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

const ADMIN_EMAIL = 'load-admin@incidentdeck.local';
const ADMIN_PASSWORD = `Load-admin-${crypto.randomBytes(9).toString('base64url')}`;
const API_KEY = `idk_${crypto.randomBytes(24).toString('base64url')}`;
function numberArg(name: string): number | undefined {
  const found = process.argv.find((arg) => arg.startsWith(`${name}=`));
  if (!found) return undefined;
  const value = Number(found.split('=')[1]);
  return Number.isFinite(value) ? value : undefined;
}

const EVENT_COUNT = numberArg('--count') ?? 600;
const DURATION_MS = (numberArg('--duration') ?? 0) * 1000 || null;
const CONCURRENCY = numberArg('--concurrency') ?? 25;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function pass(message: string): void {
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

async function waitForHealth(baseUrl: string, timeoutMs = 25_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Server did not become healthy within 25 seconds');
}

function startServer(env: NodeJS.ProcessEnv, logFile: string): ChildProcess {
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  const child = spawn(
    process.execPath,
    [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('server/src/server.ts')],
    { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  child.stdout!.pipe(logStream);
  child.stderr!.pipe(logStream);
  return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit').then(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([once(child, 'exit').then(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  }
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await run();
  const ms = performance.now() - started;
  console.log(`  INFO  ${label}: ${ms.toFixed(0)} ms`);
  return { result, ms };
}

async function main(): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'incidentdeck-load-'));
  const databasePath = path.join(directory, 'load.db');
  const logFile = path.join(directory, 'server.log');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_PATH: databasePath,
    LOG_LEVEL: 'silent',
    LOG_PRETTY: 'false',
    RULE_EVAL_INTERVAL_MS: '60000',
    INGEST_RATE_LIMIT: '100000',
    LOGIN_RATE_LIMIT: '1000',
    SESSION_TTL_HOURS: '12',
    COOKIE_SECURE: 'false',
    JSON_LIMIT_KB: '64',
    SERVE_STATIC: 'false',
    AUTO_MIGRATE: 'true',
    WEB_DIST_PATH: path.resolve('web/dist'),
  };

  console.log(
    `IncidentDeck load smoke · ${DURATION_MS ? `sustained ${DURATION_MS / 1000}s` : `${EVENT_COUNT} events`}, concurrency ${CONCURRENCY}`,
  );
  const config = loadConfig(env);
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  await seedDatabase(db, config, {
    adminEmail: ADMIN_EMAIL,
    adminPassword: ADMIN_PASSWORD,
    responderEmail: 'load-responder@incidentdeck.local',
    responderPassword: `Load-responder-${crypto.randomBytes(9).toString('base64url')}`,
    apiKey: API_KEY,
    demo: false,
  });
  closeDatabase(db);

  let child: ChildProcess | null = null;
  try {
    child = startServer(env, logFile);
    await waitForHealth(baseUrl);
    pass('Server healthy on temporary database');

    const ingest = timed(
      DURATION_MS ? `sustained ingestion for ${DURATION_MS / 1000}s (concurrency ${CONCURRENCY})` : `ingest ${EVENT_COUNT} events (concurrency ${CONCURRENCY})`,
      async () => {
        let next = 0;
        let failures = 0;
        let completed = 0;
        const latencies: number[] = [];
        const deadline = DURATION_MS ? Date.now() + DURATION_MS : null;
        const worker = async () => {
          for (;;) {
            if (deadline) {
              if (Date.now() >= deadline) return;
            } else if (next >= EVENT_COUNT) {
              return;
            }
            const index = next;
            next += 1;
            const started = performance.now();
            const response = await fetch(`${baseUrl}/api/events`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
              body: JSON.stringify({
                service: 'load-smoke',
                eventType: 'load.probe',
                severity: index % 17 === 0 ? 'error' : 'info',
                message: `load smoke event ${index}`,
                idempotencyKey: `load-smoke-${index}-${crypto.randomUUID()}`,
                metadata: { index },
              }),
            });
            latencies.push(performance.now() - started);
            completed += 1;
            if (response.status !== 201 && response.status !== 200) failures += 1;
            await response.body?.cancel().catch(() => undefined);
          }
        };
        await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
        return { failures, completed, latencies };
      },
    );
    const { result: ingestStats, ms: ingestMs } = await ingest;
    const sortedLatencies = [...ingestStats.latencies].sort((a, b) => a - b);
    assert(ingestStats.failures === 0, `${ingestStats.failures} of ${ingestStats.completed} ingestions failed`);
    assert(ingestStats.completed > 0, 'no events were ingested');
    if (DURATION_MS) {
      assert(ingestMs < DURATION_MS + 30_000, `sustained run overran: ${ingestMs.toFixed(0)} ms`);
    } else {
      assert(ingestMs < 60_000, `ingestion burst took ${ingestMs.toFixed(0)} ms (budget 60 s)`);
    }
    pass(
      `${ingestStats.completed} events ingested, 0 failures, ${(ingestStats.completed / (ingestMs / 1000)).toFixed(0)} events/s, ` +
        `p50 ${percentile(sortedLatencies, 50).toFixed(0)} ms, p95 ${percentile(sortedLatencies, 95).toFixed(0)} ms, max ${percentile(sortedLatencies, 100).toFixed(0)} ms`,
    );

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    assert(login.status === 200, `login failed (${login.status})`);
    const cookie = String(login.headers.getSetCookie()[0] ?? '').split(';')[0]!;
    await login.body?.cancel().catch(() => undefined);
    pass('Admin session established for read timings');

    for (const [pathName, budget] of [
      ['/api/overview', 2_000],
      ['/api/incidents?pageSize=50', 2_000],
      ['/api/events?pageSize=50', 2_000],
      ['/api/audit?pageSize=50', 2_000],
    ] as const) {
      const { result: status, ms } = await timed(`GET ${pathName}`, async () => {
        const response = await fetch(`${baseUrl}${pathName}`, { headers: { cookie } });
        await response.body?.cancel().catch(() => undefined);
        return response.status;
      });
      assert(status === 200, `GET ${pathName} returned ${status}`);
      assert(ms < budget, `GET ${pathName} took ${ms.toFixed(0)} ms (budget ${budget} ms)`);
      pass(`GET ${pathName} within budget`);
    }

    console.log('\nLOAD SMOKE PASS');
  } catch (error) {
    console.error('\nLOAD SMOKE FAILED');
    console.error(error instanceof Error ? error.message : error);
    console.error(`Diagnostics retained at ${directory}`);
    process.exitCode = 1;
  } finally {
    await stopServer(child);
    if (process.exitCode !== 1) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // OS temp cleaner reclaims it.
      }
    }
  }
}

void main();
