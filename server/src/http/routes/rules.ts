import { Router } from 'express';
import { routeParam } from '../params';
import type { ServiceContainer } from '../../services';
import { requireAuth, requireCsrfIfSession, requireRole } from '../middleware/auth';
import {
  parseInput,
  ruleCreateSchema,
  ruleListQuerySchema,
  ruleUpdateSchema,
} from '../../validation/schemas';

export function ruleRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (req, res) => {
    requireAuth(req);
    const query = parseInput(ruleListQuerySchema, req.query);
    res.json(
      services.rules.list({
        enabled: query.enabled === undefined ? undefined : query.enabled === 'true',
        includeDeleted: query.includeDeleted === 'true',
        deletedOnly: query.deletedOnly === 'true',
        q: query.q,
        page: query.page,
        pageSize: query.pageSize,
      }),
    );
  });

  router.get('/:id', (req, res) => {
    requireAuth(req);
    res.json({ rule: services.rules.get(routeParam(req, 'id')) });
  });

  router.post('/', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(ruleCreateSchema, req.body);
    res.status(201).json({ rule: services.rules.create(actor, input) });
  });

  router.patch('/:id', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(ruleUpdateSchema, req.body);
    res.json({ rule: services.rules.update(actor, routeParam(req, 'id'), input) });
  });

  router.delete('/:id', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    services.rules.delete(actor, routeParam(req, 'id'));
    res.status(204).end();
  });

  router.post('/:id/restore', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    res.json({ rule: services.rules.restore(actor, routeParam(req, 'id')) });
  });

  router.post('/:id/test', requireRole('admin', 'responder'), (req, res) => {
    requireCsrfIfSession(req);
    requireAuth(req);
    res.json({ result: services.rules.test(routeParam(req, 'id')) });
  });

  return router;
}
