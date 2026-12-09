import { Router } from 'express';
import { routeParam } from '../params';
import type { AppConfig } from '../../config';
import type { ServiceContainer } from '../../services';
import type { RateLimiters } from '../middleware/rateLimit';
import {
  clearSessionCookie,
  getSessionToken,
  requireAuth,
  requireCsrfIfSession,
  requireRole,
  setSessionCookie,
} from '../middleware/auth';
import { unauthorized } from '../../errors';
import {
  adminPasswordResetSchema,
  apiKeyCreateSchema,
  changePasswordSchema,
  createUserSchema,
  loginSchema,
  mfaConfirmSchema,
  mfaDisableSchema,
  mfaLoginSchema,
  parseInput,
  userStatusSchema,
} from '../../validation/schemas';

export function authRoutes(
  services: ServiceContainer,
  config: AppConfig,
  limiters: RateLimiters,
): Router {
  const router = Router();

  router.post('/login', limiters.login, async (req, res) => {
    const input = parseInput(loginSchema, req.body);
    const result = await services.auth.login(input.email, input.password, {
      ip: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });
    if (result.mfaRequired) {
      res.json({ mfaRequired: true, challengeToken: result.challengeToken });
      return;
    }
    setSessionCookie(res, result.token, config);
    res.json({
      user: result.user,
      csrfToken: result.csrfToken,
      expiresAt: result.expiresAt,
    });
  });

  router.post('/login/mfa', limiters.login, (req, res) => {
    const input = parseInput(mfaLoginSchema, req.body);
    const result = services.auth.completeMfaLogin(input.challengeToken, input.code, {
      ip: req.ip ?? null,
      userAgent: req.get('user-agent') ?? null,
    });
    setSessionCookie(res, result.token, config);
    res.json({ user: result.user, csrfToken: result.csrfToken, expiresAt: result.expiresAt });
  });

  router.post('/mfa/setup', (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    res.json(services.auth.beginMfaSetup(session.user));
  });

  router.post('/mfa/confirm', (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    const input = parseInput(mfaConfirmSchema, req.body);
    res.json({ backupCodes: services.auth.confirmMfa(session.user, input.code) });
  });

  router.post('/mfa/backup-codes', (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    res.json({ backupCodes: services.auth.regenerateBackupCodes(session.user) });
  });

  router.get('/config', (_req, res) => {
    res.json({ ssoEnabled: services.auth.ssoEnabled });
  });

  const redirectUriFor = (req: import('express').Request): string =>
    config.oidc?.redirectUri ??
    `${req.protocol}://${req.get('host')}/api/auth/oidc/callback`;

  router.get('/oidc/login', async (req, res) => {
    res.redirect(await services.auth.buildSsoLoginUrl(redirectUriFor(req)));
  });

  router.get('/oidc/callback', async (req, res) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      const result = await services.auth.handleSsoCallback(code, state, {
        ip: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
      setSessionCookie(res, result.token, config);
      res.redirect('/');
    } catch {
      res.redirect('/login?error=sso');
    }
  });

  router.post('/mfa/disable', async (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    const input = parseInput(mfaDisableSchema, req.body);
    await services.auth.disableMfa(session.user, session.sessionId, input.password);
    res.status(204).end();
  });

  router.get('/me', (req, res) => {
    const session = requireAuth(req);
    res.json({ user: session.user, csrfToken: session.csrfToken });
  });

  router.post('/logout', (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    const token = getSessionToken(req);
    if (token) services.auth.logout(token);
    clearSessionCookie(res, config);
    res.status(204).end();
  });

  router.post('/change-password', async (req, res) => {
    const session = requireAuth(req);
    requireCsrfIfSession(req);
    const input = parseInput(changePasswordSchema, req.body);
    await services.auth.changePassword(
      session.user,
      session.sessionId,
      input.currentPassword,
      input.newPassword,
    );
    res.status(204).end();
  });

  router.get('/users', (req, res) => {
    requireAuth(req);
    res.json({
      users: services.auth.listUsers(),
      assignableUsers: services.auth.getAssignableUsers(),
    });
  });

  router.post('/users', requireRole('admin'), async (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(createUserSchema, req.body);
    const user = await services.auth.createUser(actor, input);
    res.status(201).json({ user });
  });

  router.patch('/users/:id', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(userStatusSchema, req.body);
    res.json({ user: services.auth.setDisabled(actor, routeParam(req, 'id'), input.disabled) });
  });

  router.post('/users/:id/reset-password', requireRole('admin'), async (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(adminPasswordResetSchema, req.body);
    const user = await services.auth.resetPassword(actor, routeParam(req, 'id'), input.newPassword);
    res.json({ user });
  });

  router.get('/api-keys', requireRole('admin'), (req, res) => {
    requireAuth(req);
    res.json({ apiKeys: services.auth.listApiKeys() });
  });

  router.post('/api-keys', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    const input = parseInput(apiKeyCreateSchema, req.body);
    const created = services.auth.createApiKey(actor, input.name, {
      servicePattern: input.servicePattern ?? null,
      environment: input.environment ?? null,
      rateLimitPerMinute: input.rateLimitPerMinute ?? null,
    });
    res.status(201).json({
      apiKey: {
        id: created.id,
        name: input.name,
        prefix: created.prefix,
        servicePattern: input.servicePattern ?? null,
        environment: input.environment ?? null,
        key: created.key,
      },
      warning: 'This key is shown once. Store it in your deployment secret manager.',
    });
  });

  router.delete('/api-keys/:id', requireRole('admin'), (req, res) => {
    requireCsrfIfSession(req);
    const actor = requireAuth(req).user;
    services.auth.revokeApiKey(actor, routeParam(req, 'id'));
    res.status(204).end();
  });

  return router;
}
