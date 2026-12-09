import { Router } from 'express';
import { routeParam } from '../params';
import type { ServiceContainer } from '../../services';
import { requireAuth, requireCsrfIfSession, requireRole } from '../middleware/auth';
import {
  assignIncidentSchema,
  incidentListQuerySchema,
  incidentUpdateSchema,
  noteSchema,
  pageQuerySchema,
  parseInput,
  reopenIncidentSchema,
  resolveIncidentSchema,
  versionedActionSchema,
} from '../../validation/schemas';

export function incidentRoutes(services: ServiceContainer): Router {
  const router = Router();
  const mutating = requireRole('admin', 'responder');

  router.get('/', (req, res) => {
    const session = requireAuth(req);
    const query = parseInput(incidentListQuerySchema, req.query);
    res.json(
      services.incidents.list({
        ...query,
        currentUserId: session.user.id,
      }),
    );
  });

  router.get('/:id', (req, res) => {
    requireAuth(req);
    const incident = services.incidents.get(routeParam(req, 'id'));
    res.json({
      incident,
      counts: {
        activity: services.incidents.activity(routeParam(req, 'id'), 1, 1).total,
        events: services.incidents.linkedEvents(routeParam(req, 'id'), 1, 1).total,
      },
    });
  });

  router.get('/:id/activity', (req, res) => {
    requireAuth(req);
    const query = parseInput(pageQuerySchema, req.query);
    res.json(services.incidents.activity(routeParam(req, 'id'), query.page, query.pageSize));
  });

  router.get('/:id/events', (req, res) => {
    requireAuth(req);
    const query = parseInput(pageQuerySchema, req.query);
    res.json(services.incidents.linkedEvents(routeParam(req, 'id'), query.page, query.pageSize));
  });

  router.post('/:id/acknowledge', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(versionedActionSchema, req.body);
    res.json({ incident: services.incidents.acknowledge(routeParam(req, 'id'), user, input.version) });
  });

  router.post('/:id/assign', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(assignIncidentSchema, req.body);
    res.json({
      incident: services.incidents.assign(routeParam(req, 'id'), user, input.version, input.userId),
    });
  });

  router.post('/:id/notes', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(noteSchema, req.body);
    res.status(201).json(services.incidents.addNote(routeParam(req, 'id'), user, input.body, input.version));
  });

  router.post('/:id/resolve', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(resolveIncidentSchema, req.body);
    res.json({
      incident: services.incidents.resolve(
        routeParam(req, 'id'),
        user,
        input.version,
        input.resolutionSummary,
      ),
    });
  });

  router.post('/:id/reopen', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(reopenIncidentSchema, req.body);
    res.json({
      incident: services.incidents.reopen(routeParam(req, 'id'), user, input.version, input.reason),
    });
  });

  router.patch('/:id', mutating, (req, res) => {
    requireCsrfIfSession(req);
    const user = requireAuth(req).user;
    const input = parseInput(incidentUpdateSchema, req.body);
    const { version, ...patch } = input;
    res.json({ incident: services.incidents.update(routeParam(req, 'id'), user, version, patch) });
  });

  return router;
}
