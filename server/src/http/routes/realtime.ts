import { Router } from 'express';
import type { ServiceContainer } from '../../services';
import { requireAuth } from '../middleware/auth';

/**
 * Server-Sent Events stream for operators. Session-authenticated only;
 * clients fall back to polling if the stream drops.
 */
export function realtimeRoutes(services: ServiceContainer): Router {
  const router = Router();

  router.get('/', (req, res) => {
    requireAuth(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.socket?.setNoDelay(true);
    res.write('event: ready\ndata: {"ok":true}\n\n');

    const unsubscribe = services.realtime.subscribe((event) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}
