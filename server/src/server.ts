import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app';
import { loadConfig, type AppConfig, type TenantConfig } from './config';
import { closeDatabase, openDatabase, type Db } from './db';
import { appliedMigrations, migrate } from './db/migrate';
import { createLogger } from './logger';
import { WorkerLock } from './services/workerLock';
import { tenantDispatcher } from './tenantDispatcher';
import { startRuleWorker, type RuleWorker } from './worker';

interface TenantRuntime {
  tenant: TenantConfig;
  db: Db;
  app: ReturnType<typeof createApp>['app'];
  worker: RuleWorker;
  sessionCleanup: NodeJS.Timeout;
}

function startTenant(tenant: TenantConfig, baseConfig: AppConfig): TenantRuntime {
  const config: AppConfig = { ...baseConfig, databasePath: tenant.databasePath, tenants: [tenant] };
  const logger = createLogger(config);
  const db = openDatabase(tenant.databasePath, config.databaseEncryptionKey);

  if (config.autoMigrate) {
    const applied = migrate(db);
    if (applied.length > 0) {
      logger.info(
        { tenant: tenant.host, migrations: applied.map((item) => item.name) },
        'Applied database migrations',
      );
    }
  } else if (appliedMigrations(db).length === 0) {
    throw new Error('Database is not migrated and AUTO_MIGRATE is false. Run npm run migrate.');
  }

  const { app, services } = createApp({ db, config, logger });
  const worker = startRuleWorker(
    services.ruleEngine,
    config.ruleEvaluationIntervalMs,
    logger,
    new WorkerLock(db),
  );
  const sessionCleanup = setInterval(() => {
    try {
      const removed = services.auth.cleanupExpiredSessions();
      if (removed > 0) logger.info({ tenant: tenant.host, removed }, 'Expired sessions removed');
    } catch (error) {
      logger.error({ tenant: tenant.host, err: error }, 'Session cleanup failed');
    }
  }, 10 * 60_000);

  logger.info(
    {
      tenant: tenant.host,
      database: tenant.databasePath,
      migrations: appliedMigrations(db).length,
      ruleIntervalMs: config.ruleEvaluationIntervalMs,
    },
    'Tenant initialized',
  );
  return { tenant, db, app, worker, sessionCleanup };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const runtimes = config.tenants.map((tenant) => startTenant(tenant, config));

  // Each tenant is served by its own app instance (own database); routing
  // is by Host header, with the '*' tenant as fallback.
  const tenantApps = runtimes.map((runtime) => ({ host: runtime.tenant.host, app: runtime.app }));

  const useTls = Boolean(config.tlsCertPath && config.tlsKeyPath);
  const handler = tenantDispatcher(tenantApps);
  const server = useTls
    ? https.createServer(
        {
          cert: fs.readFileSync(config.tlsCertPath!),
          key: fs.readFileSync(config.tlsKeyPath!),
        },
        handler,
      )
    : http.createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  logger.info(
    {
      url: `${useTls ? 'https' : 'http'}://${config.host}:${config.port}`,
      tenants: config.tenants.map((tenant) => tenant.host),
      ruleIntervalMs: config.ruleEvaluationIntervalMs,
    },
    'IncidentDeck is listening',
  );

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown started');
    for (const runtime of runtimes) {
      runtime.worker.stop();
      clearInterval(runtime.sessionCleanup);
    }

    const forceTimer = setTimeout(() => {
      logger.error('Shutdown timed out; forcing exit');
      for (const runtime of runtimes) closeDatabase(runtime.db);
      process.exit(1);
    }, config.shutdownTimeoutMs);
    forceTimer.unref();

    server.close((error) => {
      clearTimeout(forceTimer);
      if (error) {
        logger.error({ err: error }, 'HTTP server close failed');
        exitCode = 1;
      }
      try {
        for (const runtime of runtimes) closeDatabase(runtime.db);
      } catch (closeError) {
        logger.error({ err: closeError }, 'Database close failed');
        exitCode = 1;
      }
      logger.info('Shutdown complete');
      process.exit(exitCode);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled rejection');
    shutdown('unhandledRejection', 1);
  });
}

main().catch((error) => {
  // Configuration and startup failures are logged without stack traces to the client
  // because there is no client yet. Stacks are useful in local operator logs only.
  console.error('IncidentDeck failed to start:', error instanceof Error ? error.message : error);
  process.exit(1);
});
