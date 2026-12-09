import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app';
import { loadConfig } from './config';
import { closeDatabase, openDatabase } from './db';
import { appliedMigrations, migrate } from './db/migrate';
import { createLogger } from './logger';
import { WorkerLock } from './services/workerLock';
import { startRuleWorker } from './worker';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const db = openDatabase(config.databasePath);

  if (config.autoMigrate) {
    const applied = migrate(db);
    if (applied.length > 0) {
      logger.info({ migrations: applied.map((item) => item.name) }, 'Applied database migrations');
    }
  } else {
    const applied = appliedMigrations(db);
    if (applied.length === 0) {
      throw new Error('Database is not migrated and AUTO_MIGRATE is false. Run npm run migrate.');
    }
  }

  const { app, services } = createApp({ db, config, logger });
  const useTls = Boolean(config.tlsCertPath && config.tlsKeyPath);
  const server = useTls
    ? https.createServer(
        {
          cert: fs.readFileSync(config.tlsCertPath!),
          key: fs.readFileSync(config.tlsKeyPath!),
        },
        app,
      )
    : http.createServer(app);
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5000;

  const worker = startRuleWorker(
    services.ruleEngine,
    config.ruleEvaluationIntervalMs,
    logger,
    new WorkerLock(db),
  );
  const sessionCleanup = setInterval(() => {
    try {
      const removed = services.auth.cleanupExpiredSessions();
      if (removed > 0) logger.info({ removed }, 'Expired sessions removed');
    } catch (error) {
      logger.error({ err: error }, 'Session cleanup failed');
    }
  }, 10 * 60_000);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  logger.info(
    {
      url: `${useTls ? 'https' : 'http'}://${config.host}:${config.port}`,
      env: config.env,
      database: config.databasePath,
      migrations: appliedMigrations(db).length,
      ruleIntervalMs: config.ruleEvaluationIntervalMs,
    },
    'IncidentDeck is listening',
  );

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown started');
    worker.stop();
    clearInterval(sessionCleanup);

    const forceTimer = setTimeout(() => {
      logger.error('Shutdown timed out; forcing exit');
      closeDatabase(db);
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
        closeDatabase(db);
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
