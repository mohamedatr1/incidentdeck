import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../../config';
import type { AuthService } from '../../services/auth';
import type { UserIdentity } from '../../types';
import { AppError, forbidden, unauthorized } from '../../errors';

export const SESSION_COOKIE = 'id_session';

export function getSessionToken(req: Request): string | null {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE];
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}

export function setSessionCookie(res: Response, token: string, config: AppConfig): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge: config.sessionTtlMs,
  });
}

export function clearSessionCookie(res: Response, config: AppConfig): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
  });
}

export function createAuthMiddleware(auth: AuthService, config: AppConfig) {
  return function attachAuth(req: Request, res: Response, next: NextFunction): void {
    const sessionToken = getSessionToken(req);
    if (sessionToken) {
      const session = auth.authenticateSession(sessionToken);
      if (session) {
        req.sessionAuth = session;
      } else {
        clearSessionCookie(res, config);
      }
    }
    const header = req.get('x-api-key');
    if (header && header.length <= 200) {
      const apiKey = auth.authenticateApiKey(header);
      if (apiKey) req.apiKeyAuth = apiKey;
    }
    next();
  };
}

export function requireAuth(req: Request): NonNullable<Request['sessionAuth']> {
  if (!req.sessionAuth) throw unauthorized();
  return req.sessionAuth;
}

export function requireUser(req: Request): UserIdentity {
  return requireAuth(req).user;
}

export function requireRole(...roles: UserIdentity['role'][]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const session = requireAuth(req);
    if (!roles.includes(session.user.role)) {
      throw forbidden(`Requires one of these roles: ${roles.join(', ')}`);
    }
    next();
  };
}

export function safeTokenEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Double-submit CSRF protection for cookie-authenticated mutations. API-key
 * ingestion is exempt because browsers cannot attach a custom header
 * cross-origin without a successful CORS preflight, and this app sends no CORS
 * headers. Session-authenticated ingestion still requires the token.
 */
export function requireCsrfIfSession(req: Request): void {
  if (!req.sessionAuth) {
    if (req.apiKeyAuth) return;
    throw unauthorized();
  }
  const token = req.get('x-csrf-token');
  if (!token || !safeTokenEqual(token, req.sessionAuth.csrfToken)) {
    throw new AppError(403, 'csrf_failed', 'Missing or invalid CSRF token');
  }
}
