import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppConfig } from '../../config';
import type { Db } from '../../db';
import { RateLimitRepository } from '../../db/repositories/rateLimits';

export interface RateLimiters {
  login: RequestHandler;
  ingest: RequestHandler;
}

function limited(req: Request, res: Response): void {
  res.status(429).json({
    error: {
      code: 'rate_limited',
      message: 'Too many requests. Try again later.',
      requestId: req.requestId,
    },
  });
}

function fixedWindow(
  repository: RateLimitRepository,
  bucket: string,
  limit: number,
  windowMs: number,
  skipSuccessful: boolean,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const now = Date.now();
      const subject = req.ip ?? 'unknown';
      const hit = repository.hit(bucket, subject, windowMs, now);
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(limit - hit.count, 0)));
      res.setHeader('RateLimit-Reset', String(Math.max(Math.ceil((hit.windowStart + windowMs - now) / 1000), 0)));
      if (hit.count > limit) {
        limited(req, res);
        return;
      }
      if (skipSuccessful) {
        res.on('finish', () => {
          if (res.statusCode < 400) repository.decrement(bucket, subject, hit.windowStart);
        });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Fixed-window limits backed by SQLite counters, so ingestion and login
 * limits hold across multiple server processes sharing one database.
 */
export function createRateLimiters(config: AppConfig, db: Db): RateLimiters {
  const repository = new RateLimitRepository(db);
  return {
    login: fixedWindow(repository, 'login', config.loginRateLimit, 15 * 60_000, true),
    ingest: fixedWindow(repository, 'ingest', config.ingestRateLimit, 60_000, false),
  };
}
