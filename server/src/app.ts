import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { AppConfig } from './config';
import type { Db } from './db';
import type { Logger } from './logger';
import { createServices, type ServiceContainer } from './services';
import { createAuthMiddleware } from './http/middleware/auth';
import { createRateLimiters } from './http/middleware/rateLimit';
import { requestContext } from './http/middleware/requestContext';
import { originGuard } from './http/middleware/origin';
import { errorHandler, notFoundHandler } from './http/middleware/errors';
import { authRoutes } from './http/routes/auth';
import { eventRoutes } from './http/routes/events';
import { incidentRoutes } from './http/routes/incidents';
import { ruleRoutes } from './http/routes/rules';
import { serviceRoutes } from './http/routes/services';
import { auditRoutes, overviewRoutes, publicStatusRoutes, settingsRoutes } from './http/routes/misc';
import { healthRoutes } from './http/routes/health';
import { realtimeRoutes } from './http/routes/realtime';
import type { Clock } from './services/audit';

export interface AppDependencies {
  db: Db;
  config: AppConfig;
  logger: Logger;
  clock?: Clock;
}

export interface IncidentDeckApp {
  app: Express;
  services: ServiceContainer;
}

export function createApp(deps: AppDependencies): IncidentDeckApp {
  const { db, config, logger } = deps;
  const services = createServices(db, config, logger, deps.clock);
  const rateLimiters = createRateLimiters(config, db);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestContext(logger));
  app.use(
    helmet({
      contentSecurityPolicy:
        config.serveStatic
          ? {
              directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
                imgSrc: ["'self'", 'data:'],
                fontSrc: ["'self'", 'data:'],
                connectSrc: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"],
                frameAncestors: ["'none'"],
              },
            }
          : false,
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(cookieParser());
  app.use(originGuard);
  app.use('/api/events', (req, res, next) => {
    if (req.method === 'POST') rateLimiters.ingest(req, res, next);
    else next();
  });
  app.use(
    express.json({
      limit: config.jsonLimitBytes,
      strict: true,
      type: 'application/json',
    }),
  );
  app.use(createAuthMiddleware(services.auth, config));

  app.use('/api/health', healthRoutes(db));
  app.use('/api/auth', authRoutes(services, config, rateLimiters));
  app.use('/api/events', eventRoutes(services, logger));
  app.use('/api/incidents', incidentRoutes(services));
  app.use('/api/rules', ruleRoutes(services));
  app.use('/api/services', serviceRoutes(services));
  app.use('/api/public/status', publicStatusRoutes(services));
  app.use('/api/overview', overviewRoutes(services));
  app.use('/api/audit', auditRoutes(services));
  app.use('/api/settings', settingsRoutes(services));
  app.use('/api/realtime', realtimeRoutes(services));

  app.use('/api', notFoundHandler);

  const indexPath = path.join(config.webDistPath, 'index.html');
  if (config.serveStatic && fs.existsSync(indexPath)) {
    app.use(
      express.static(config.webDistPath, {
        index: false,
        maxAge: '1y',
        immutable: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-store');
          }
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(indexPath);
    });
  } else {
    app.get('/', (_req, res) => {
      res.json({
        name: 'IncidentDeck',
        version: '1.0.0',
        message: 'API is running. Start the Vite dev server for the interface, or build the frontend.',
        health: '/api/health',
      });
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return { app, services };
}
