import { Router } from 'express';
import type { Request, Response } from 'express';
import type { Db } from '../../db';

export function healthRoutes(db: Db): Router {
  const router = Router();
  router.get('/', (_req: Request, res: Response) => {
    try {
      db.prepare('SELECT 1 AS ok').get();
      res.json({
        status: 'ok',
        version: '1.0.0',
        uptimeSeconds: Math.round(process.uptime()),
        database: 'ok',
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: 'degraded',
        version: '1.0.0',
        uptimeSeconds: Math.round(process.uptime()),
        database: 'unavailable',
        timestamp: new Date().toISOString(),
      });
    }
  });
  return router;
}
