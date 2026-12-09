import { Router } from 'express';
import { routeParam } from '../params';
import type { ServiceContainer } from '../../services';
import type { Logger } from '../../logger';
import type { Actor } from '../../types';
import { forbidden, notFound, unauthorized } from '../../errors';
import { serviceMatchesPattern } from '../../domain/rules';
import { requireAuth, requireCsrfIfSession } from '../middleware/auth';
import {
  eventIngestSchema,
  eventListQuerySchema,
  pageQuerySchema,
  parseInput,
} from '../../validation/schemas';

export function eventRoutes(services: ServiceContainer, logger: Logger): Router {
  const router = Router();

  router.post('/', (req, res) => {
    if (!req.apiKeyAuth && !req.sessionAuth) throw unauthorized();
    if (!req.apiKeyAuth && req.sessionAuth!.user.role === 'viewer') {
      throw forbidden('Viewer role cannot ingest events');
    }
    if (!req.apiKeyAuth) requireCsrfIfSession(req);
    const actor: Actor = req.apiKeyAuth
      ? { kind: 'apiKey', label: req.apiKeyAuth.label, keyId: req.apiKeyAuth.id }
      : { kind: 'user', id: req.sessionAuth!.user.id, label: req.sessionAuth!.user.name };
    const input = parseInput(eventIngestSchema, req.body);
    if (req.apiKeyAuth) {
      if (
        req.apiKeyAuth.servicePattern &&
        !serviceMatchesPattern(req.apiKeyAuth.servicePattern, input.service)
      ) {
        throw forbidden('This API key is not scoped for the requested service');
      }
      if (req.apiKeyAuth.environment && req.apiKeyAuth.environment !== input.environment) {
        throw forbidden('This API key is not scoped for the requested environment');
      }
    }
    if (req.apiKeyAuth) services.auth.assertApiKeyQuota(req.apiKeyAuth);
    const result = services.events.ingest(actor, input);
    if (result.created) {
      try {
        services.ruleEngine.evaluateService(result.event.service);
      } catch (error) {
        logger.error(
          { err: error, eventId: result.event.id, event: 'post_ingest_evaluation_failed' },
          'Post-ingestion rule evaluation failed; background worker will retry',
        );
      }
    }
    res.status(result.created ? 201 : 200).json({
      event: result.event,
      replayed: result.replayed,
    });
  });

  router.get('/', (req, res) => {
    requireAuth(req);
    const query = parseInput(eventListQuerySchema, req.query);
    const page = services.events.list(query);
    res.json(page);
  });

  router.get('/options', (req, res) => {
    requireAuth(req);
    res.json({ services: services.events.serviceOptions() });
  });

  router.get('/:id', (req, res) => {
    requireAuth(req);
    const event = services.events.get(routeParam(req, 'id'));
    if (!event) throw notFound('Event not found');
    res.json({ event });
  });

  return router;
}
