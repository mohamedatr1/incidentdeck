import { Router } from 'express';
import type { ServiceContainer } from '../../services';
import { requireAuth, requireCsrfIfSession, requireRole } from '../middleware/auth';
import {
  auditListQuerySchema,
  parseInput,
  settingsUpdateSchema,
} from '../../validation/schemas';

export function overviewRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (req, res) => {
    requireAuth(req);
    res.json(services.overview.get());
  });

  return router;
}

export function publicStatusRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json(services.overview.publicStatus());
  });

  return router;
}

export function auditRoutes(services: ServiceContainer): Router {
  const router = Router();
  router.get('/', (req, res) => {
    requireAuth(req);
    const query = parseInput(auditListQuerySchema, req.query);
    res.json(services.audit.list(query));
  });
  return router;
}

export function settingsRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (req, res) => {
    requireAuth(req);
    res.json({ settings: services.settings.get() });
  });

  router.patch('/', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(settingsUpdateSchema, req.body);
    res.json({ settings: services.settings.update(actor, input) });
  });

  return router;
}
