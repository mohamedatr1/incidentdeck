import { Router } from 'express';
import { routeParam } from '../params';
import type { ServiceContainer } from '../../services';
import { notFound } from '../../errors';
import { requireAuth, requireCsrfIfSession, requireRole } from '../middleware/auth';
import {
  createServiceSchema,
  parseInput,
  updateServiceSchema,
} from '../../validation/schemas';

export function serviceRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (req, res) => {
    requireAuth(req);
    res.json({ services: services.directory.list() });
  });

  router.get('/:id', (req, res) => {
    requireAuth(req);
    const service = services.directory.getById(routeParam(req, 'id'));
    if (!service) throw notFound('Service not found');
    const incidents = services.incidents.list({
      service: service.name,
      page: 1,
      pageSize: 5,
    });
    const events = services.events.list({ service: service.name, page: 1, pageSize: 10 });
    res.json({ service, recentIncidents: incidents.items, recentEvents: events.items });
  });

  router.post('/', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(createServiceSchema, req.body);
    const row = services.directory.create(actor, input);
    res.status(201).json({ service: services.directory.toView(row) });
  });

  router.patch('/:id', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(updateServiceSchema, req.body);
    const row = services.directory.update(actor, routeParam(req, 'id'), input);
    res.json({ service: services.directory.toView(row) });
  });

  return router;
}
