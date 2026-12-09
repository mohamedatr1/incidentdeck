import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Defence-in-depth for browser-originated writes. Requests with no Origin
 * header (server-to-server integrations, API keys, curl) are allowed; when a
 * browser supplies an Origin it must match the Host serving the application.
 * This blocks login CSRF and cross-site form posts in addition to the CSRF
 * token checks on authenticated mutations.
 */
export function originGuard(req: Request, _res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }
  const origin = req.get('origin');
  if (!origin) {
    next();
    return;
  }
  const host = req.get('host');
  try {
    const parsed = new URL(origin);
    if (
      host &&
      parsed.host.toLowerCase() === host.toLowerCase() &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ) {
      next();
      return;
    }
  } catch {
    // Malformed Origin headers are rejected below.
  }
  next(new AppError(403, 'origin_rejected', 'Cross-origin request rejected'));
}
