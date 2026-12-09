import crypto from 'node:crypto';
import argon2 from 'argon2';
import type { Db } from '../db';
import type { AppConfig } from '../config';
import { ApiKeyRepository } from '../db/repositories/apiKeys';
import { SessionRepository } from '../db/repositories/sessions';
import {
  UserRepository,
  toPublicUser,
  type PublicUser,
  type UserRow,
} from '../db/repositories/users';
import { decryptText, encryptText } from './cryptoKey';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp';
import { AppError, conflict, forbidden, notFound, unauthorized } from '../errors';
import { newId, type Actor, type Role, type UserIdentity } from '../types';
import { AuditService, type Clock } from './audit';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export interface SessionAuth {
  sessionId: string;
  csrfToken: string;
  user: UserIdentity;
}

export interface LoginResult extends SessionAuth {
  token: string;
  expiresAt: string;
  mfaRequired?: false;
}

export interface MfaChallengeResult {
  mfaRequired: true;
  challengeToken: string;
  user: UserIdentity;
}

export type LoginOutcome = LoginResult | MfaChallengeResult;

export interface ApiKeyAuth {
  id: string;
  name: string;
  label: string;
  servicePattern: string | null;
  environment: string | null;
  rateLimitPerMinute: number | null;
}

export class AuthService {
  private readonly users: UserRepository;
  private readonly sessions: SessionRepository;
  private readonly apiKeys: ApiKeyRepository;
  private readonly audit: AuditService;
  private dummyHashPromise: Promise<string> | null = null;
  private readonly keyQuotaWindows = new Map<string, { windowStart: number; count: number }>();

  /** Fixed-window per-key ingestion quota (per minute, epoch-aligned). */
  assertApiKeyQuota(auth: ApiKeyAuth): void {
    if (!auth.rateLimitPerMinute) return;
    const now = this.clock.now().getTime();
    const windowStart = Math.floor(now / 60_000) * 60_000;
    const entry = this.keyQuotaWindows.get(auth.id);
    const count = entry && entry.windowStart === windowStart ? entry.count + 1 : 1;
    this.keyQuotaWindows.set(auth.id, { windowStart, count });
    if (count > auth.rateLimitPerMinute) {
      throw new AppError(429, 'rate_limited', 'API key ingestion quota exceeded for this minute');
    }
  }

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    private readonly clock: Clock,
    audit?: AuditService,
  ) {
    this.users = new UserRepository(db);
    this.sessions = new SessionRepository(db);
    this.apiKeys = new ApiKeyRepository(db);
    this.audit = audit ?? new AuditService(db, clock);
  }

  private async dummyHash(): Promise<string> {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = hashPassword('timing-equalisation-placeholder');
    }
    return this.dummyHashPromise;
  }

  private readonly mfaChallenges = new Map<
    string,
    { userId: string; expiresAt: number; attempts: number }
  >();

  private requireMfaKey(): Buffer {
    if (!this.config.mfaEncryptionKey) {
      throw new AppError(
        503,
        'mfa_not_configured',
        'MFA is not configured. Set MFA_ENCRYPTION_KEY (32-byte hex or base64) on the server.',
      );
    }
    return this.config.mfaEncryptionKey;
  }

  async login(
    email: string,
    password: string,
    context: { ip: string | null; userAgent: string | null },
  ): Promise<LoginOutcome> {
    const now = this.clock.now();
    const normalizedEmail = email.toLowerCase();
    const user = this.users.findByEmail(normalizedEmail);
    const passwordHash = user?.password_hash ?? (await this.dummyHash());
    const valid = await verifyPassword(passwordHash, password);
    if (!user || user.disabled === 1 || !valid) {
      this.audit.append(
        { kind: 'system', label: `anonymous:${normalizedEmail}` },
        'auth.login_failed',
        'user',
        user?.id ?? null,
        { ip: context.ip },
      );
      throw unauthorized('Invalid email or password');
    }

    const identity: UserIdentity = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    if (user.totp_enabled === 1) {
      this.requireMfaKey();
      const challengeToken = randomToken(32);
      this.mfaChallenges.set(sha256(challengeToken), {
        userId: user.id,
        expiresAt: now.getTime() + 5 * 60_000,
        attempts: 0,
      });
      return { mfaRequired: true, challengeToken, user: identity };
    }
    return this.createSession(user, context);
  }

  completeMfaLogin(
    challengeToken: string,
    code: string,
    context: { ip: string | null; userAgent: string | null },
  ): LoginResult {
    const key = sha256(challengeToken);
    const challenge = this.mfaChallenges.get(key);
    const nowMs = this.clock.now().getTime();
    if (!challenge || challenge.expiresAt <= nowMs) {
      this.mfaChallenges.delete(key);
      throw unauthorized('MFA challenge expired. Sign in again.');
    }
    const user = this.users.findById(challenge.userId);
    if (!user || user.disabled === 1 || user.totp_enabled !== 1 || !user.totp_secret) {
      this.mfaChallenges.delete(key);
      throw unauthorized('Invalid email or password');
    }
    let valid = false;
    try {
      valid = verifyTotp(decryptText(this.requireMfaKey(), user.totp_secret), code, nowMs);
    } catch {
      valid = false;
    }
    if (!valid && user.mfa_backup_codes) {
      try {
        const hashes = JSON.parse(user.mfa_backup_codes) as string[];
        const hash = this.backupCodeHash(code);
        if (hashes.includes(hash)) {
          const remaining = hashes.filter((candidate) => candidate !== hash);
          this.users.updateBackupCodes(user.id, JSON.stringify(remaining), this.clock.now().toISOString());
          valid = true;
        }
      } catch {
        valid = false;
      }
    }
    challenge.attempts += 1;
    if (!valid) {
      if (challenge.attempts >= 5) this.mfaChallenges.delete(key);
      throw unauthorized('Invalid MFA code');
    }
    this.mfaChallenges.delete(key);
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'auth.mfa_verified',
      'session',
      null,
      {},
    );
    return this.createSession(user, context);
  }

  private createSession(
    user: UserRow,
    context: { ip: string | null; userAgent: string | null },
  ): LoginResult {
    const now = this.clock.now();
    const nowIso = now.toISOString();
    this.sessions.deleteExpired(nowIso);
    const token = randomToken(32);
    const csrfToken = randomToken(24);
    const expiresAt = new Date(now.getTime() + this.config.sessionTtlMs).toISOString();
    this.sessions.create({
      id: sha256(token),
      userId: user.id,
      csrfToken,
      createdAt: nowIso,
      expiresAt,
      userAgent: context.userAgent,
      ip: context.ip,
    });
    const identity: UserIdentity = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    };
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'auth.login',
      'session',
      null,
      { ip: context.ip, userAgent: context.userAgent },
    );
    return { token, csrfToken, expiresAt, sessionId: sha256(token), user: identity };
  }

  private backupCodeHash(code: string): string {
    return sha256(code.replace(/-/g, '').toUpperCase());
  }

  private generateBackupCodes(): string[] {
    return Array.from({ length: 8 }, () => {
      const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
      return `${raw.slice(0, 5)}-${raw.slice(5)}`;
    });
  }

  private storeBackupCodes(userId: string, codes: string[]): void {
    const hashes = codes.map((code) => this.backupCodeHash(code));
    this.users.updateBackupCodes(userId, JSON.stringify(hashes), this.clock.now().toISOString());
  }

  beginMfaSetup(actor: UserIdentity): { secret: string; otpauthUri: string } {
    const key = this.requireMfaKey();
    const user = this.users.findById(actor.id);
    if (!user) throw notFound('User not found');
    if (user.totp_enabled === 1) throw conflict('MFA is already enabled', 'mfa_enabled');
    const secret = generateTotpSecret();
    this.users.updateTotp(user.id, encryptText(key, secret), false, this.clock.now().toISOString());
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'user.mfa_setup_started',
      'user',
      user.id,
      {},
    );
    return { secret, otpauthUri: otpauthUri(secret, user.email) };
  }

  confirmMfa(actor: UserIdentity, code: string): string[] {
    const key = this.requireMfaKey();
    const user = this.users.findById(actor.id);
    if (!user) throw notFound('User not found');
    if (user.totp_enabled === 1) throw conflict('MFA is already enabled', 'mfa_enabled');
    if (!user.totp_secret) {
      throw new AppError(400, 'mfa_not_setup', 'Start MFA setup before confirming a code');
    }
    let valid = false;
    try {
      valid = verifyTotp(decryptText(key, user.totp_secret), code, this.clock.now().getTime());
    } catch {
      valid = false;
    }
    if (!valid) throw new AppError(400, 'invalid_mfa_code', 'That code is not valid. Try the current code from your authenticator.');
    this.users.updateTotp(user.id, user.totp_secret, true, this.clock.now().toISOString());
    const backupCodes = this.generateBackupCodes();
    this.storeBackupCodes(user.id, backupCodes);
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'user.mfa_enabled',
      'user',
      user.id,
      {},
    );
    return backupCodes;
  }

  regenerateBackupCodes(actor: UserIdentity): string[] {
    const user = this.users.findById(actor.id);
    if (!user) throw notFound('User not found');
    if (user.totp_enabled !== 1) {
      throw new AppError(400, 'mfa_not_enabled', 'Enable MFA before generating backup codes');
    }
    const codes = this.generateBackupCodes();
    this.storeBackupCodes(user.id, codes);
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'user.mfa_backup_codes_regenerated',
      'user',
      user.id,
      {},
    );
    return codes;
  }

  async disableMfa(actor: UserIdentity, currentSessionId: string, password: string): Promise<void> {
    const user = this.users.findById(actor.id);
    if (!user) throw notFound('User not found');
    const valid = await verifyPassword(user.password_hash, password);
    if (!valid) throw new AppError(400, 'invalid_password', 'Password is incorrect');
    this.users.updateTotp(user.id, null, false, this.clock.now().toISOString());
    this.users.updateBackupCodes(user.id, null, this.clock.now().toISOString());
    this.sessions.deleteAllForUser(user.id, currentSessionId);
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'user.mfa_disabled',
      'user',
      user.id,
      {},
    );
  }

  authenticateSession(token: string): SessionAuth | null {
    const session = this.sessions.findWithUser(sha256(token));
    if (!session) return null;
    const now = this.clock.now();
    if (new Date(session.expiresAt).getTime() <= now.getTime() || session.userDisabled === 1) {
      this.sessions.delete(session.id);
      return null;
    }
    const lastSeen = new Date(session.lastSeenAt).getTime();
    if (now.getTime() - lastSeen > 5 * 60_000) {
      this.sessions.touch(session.id, now.toISOString());
    }
    return {
      sessionId: session.id,
      csrfToken: session.csrfToken,
      user: {
        id: session.userId,
        email: session.userEmail,
        name: session.userName,
        role: session.userRole,
      },
    };
  }

  logout(token: string): void {
    const session = this.authenticateSession(token);
    this.sessions.delete(sha256(token));
    if (session) {
      this.audit.append(
        { kind: 'user', id: session.user.id, label: session.user.name },
        'auth.logout',
        'session',
        null,
        {},
      );
    }
  }

  authenticateApiKey(rawKey: string): ApiKeyAuth | null {
    if (!rawKey || rawKey.length > 200) return null;
    const row = this.apiKeys.findByHash(sha256(rawKey));
    if (!row) return null;
    this.apiKeys.touch(row.id, this.clock.now().toISOString());
    return {
      id: row.id,
      name: row.name,
      label: `api-key:${row.name}`,
      servicePattern: row.service_pattern,
      environment: row.environment,
      rateLimitPerMinute: row.rate_limit_per_minute,
    };
  }

  async createUser(
    actor: UserIdentity,
    input: { email: string; name: string; role: Role; password: string },
  ): Promise<PublicUser> {
    if (input.password.length < 12 || input.password.length > 200) {
      throw new AppError(400, 'validation_error', 'Password must be between 12 and 200 characters');
    }
    const existing = this.users.findByEmail(input.email);
    if (existing) throw conflict('A user with that email already exists', 'email_exists');
    const passwordHash = await hashPassword(input.password);
    let user;
    try {
      user = this.users.create({
        id: newId('usr'),
        email: input.email,
        name: input.name,
        passwordHash,
        role: input.role,
        now: this.clock.now().toISOString(),
      });
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
        throw conflict('A user with that email already exists', 'email_exists');
      }
      throw error;
    }
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'user.created',
      'user',
      user.id,
      { email: user.email, role: user.role },
    );
    return toPublicUser(user);
  }

  listUsers(): PublicUser[] {
    return this.users.list();
  }

  getAssignableUsers(): PublicUser[] {
    return this.users
      .list()
      .filter((user) => !user.disabled && (user.role === 'responder' || user.role === 'admin'));
  }

  async changePassword(
    actor: UserIdentity,
    currentSessionId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    if (newPassword.length < 12 || newPassword.length > 200) {
      throw new AppError(400, 'validation_error', 'Password must be between 12 and 200 characters');
    }
    const user = this.users.findById(actor.id);
    if (!user) throw notFound('User not found');
    const valid = await verifyPassword(user.password_hash, currentPassword);
    if (!valid) throw new AppError(400, 'invalid_password', 'Current password is incorrect');
    if (currentPassword === newPassword) {
      throw new AppError(400, 'password_unchanged', 'New password must differ from the current password');
    }
    const passwordHash = await hashPassword(newPassword);
    this.users.updatePassword(user.id, passwordHash, this.clock.now().toISOString());
    this.sessions.deleteAllForUser(user.id, currentSessionId);
    this.audit.append(
      { kind: 'user', id: user.id, label: user.name },
      'auth.password_changed',
      'user',
      user.id,
      {},
    );
  }

  listApiKeys() {
    return this.apiKeys.list();
  }

  setDisabled(actor: UserIdentity, targetId: string, disabled: boolean): PublicUser {
    const target = this.users.findById(targetId);
    if (!target) throw notFound('User not found');
    if (disabled && target.id === actor.id) {
      throw new AppError(400, 'cannot_disable_self', 'You cannot disable your own account');
    }
    if (disabled && target.role === 'admin' && this.users.countAdmins() <= 1) {
      throw conflict('The last active administrator cannot be disabled', 'last_admin');
    }
    const now = this.clock.now().toISOString();
    this.users.setDisabled(targetId, disabled, now);
    if (disabled) this.sessions.deleteAllForUser(targetId);
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      disabled ? 'user.disabled' : 'user.enabled',
      'user',
      targetId,
      { email: target.email },
    );
    return toPublicUser(this.users.findById(targetId)!);
  }

  async resetPassword(actor: UserIdentity, targetId: string, newPassword: string): Promise<PublicUser> {
    if (newPassword.length < 12 || newPassword.length > 200) {
      throw new AppError(400, 'validation_error', 'Password must be between 12 and 200 characters');
    }
    const target = this.users.findById(targetId);
    if (!target) throw notFound('User not found');
    const passwordHash = await hashPassword(newPassword);
    this.users.updatePassword(targetId, passwordHash, this.clock.now().toISOString());
    this.sessions.deleteAllForUser(targetId);
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'user.password_reset',
      'user',
      targetId,
      { email: target.email },
    );
    return toPublicUser(this.users.findById(targetId)!);
  }

  createApiKey(
    actor: UserIdentity,
    name: string,
    scope?: { servicePattern?: string | null; environment?: string | null; rateLimitPerMinute?: number | null },
  ): { key: string; id: string; prefix: string } {
    const key = `idk_${crypto.randomBytes(24).toString('base64url')}`;
    const prefix = key.slice(0, 12);
    const id = newId('key');
    this.apiKeys.create({
      id,
      name,
      keyHash: sha256(key),
      prefix,
      createdBy: actor.id,
      now: this.clock.now().toISOString(),
      servicePattern: scope?.servicePattern ?? null,
      environment: scope?.environment ?? null,
      rateLimitPerMinute: scope?.rateLimitPerMinute ?? null,
    });
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'api_key.created',
      'api_key',
      id,
      { name, prefix, servicePattern: scope?.servicePattern ?? null, environment: scope?.environment ?? null },
    );
    return { key, id, prefix };
  }

  revokeApiKey(actor: UserIdentity, id: string): void {
    const revoked = this.apiKeys.revoke(id, this.clock.now().toISOString());
    if (!revoked) throw notFound('API key not found or already revoked');
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'api_key.revoked',
      'api_key',
      id,
      {},
    );
  }

  private readonly oidcStates = new Map<string, { expiresAt: number; nonce: string; redirectUri: string }>();
  private oidcDiscovery: { doc: Record<string, string>; expiresAt: number } | null = null;

  get ssoEnabled(): boolean {
    return this.config.oidc !== null;
  }

  private async oidcDiscoveryDocument(): Promise<Record<string, string>> {
    if (!this.config.oidc) {
      throw new AppError(503, 'sso_not_configured', 'SSO is not configured on this server');
    }
    if (this.oidcDiscovery && this.oidcDiscovery.expiresAt > Date.now()) return this.oidcDiscovery.doc;
    const response = await fetch(`${this.config.oidc.issuerUrl}/.well-known/openid-configuration`);
    if (!response.ok) throw new AppError(502, 'sso_unavailable', 'Identity provider discovery failed');
    const doc = (await response.json()) as Record<string, string>;
    this.oidcDiscovery = { doc, expiresAt: Date.now() + 5 * 60_000 };
    return doc;
  }

  async buildSsoLoginUrl(redirectUri: string): Promise<string> {
    if (!this.config.oidc) {
      throw new AppError(503, 'sso_not_configured', 'SSO is not configured on this server');
    }
    const doc = await this.oidcDiscoveryDocument();
    const state = randomToken(32);
    const nonce = randomToken(24);
    this.oidcStates.set(sha256(state), { expiresAt: Date.now() + 10 * 60_000, nonce, redirectUri });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.oidc.clientId,
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
    });
    return `${doc.authorization_endpoint}?${params.toString()}`;
  }

  private async verifyIdToken(
    token: string,
    jwksUri: string,
    expectedNonce: string,
  ): Promise<Record<string, unknown>> {
    const parts = token.split('.');
    if (parts.length !== 3) throw unauthorized('Invalid SSO token');
    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { kid?: string };
    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    const jwksResponse = await fetch(jwksUri);
    if (!jwksResponse.ok) throw new AppError(502, 'sso_unavailable', 'Identity provider JWKS unavailable');
    const jwks = (await jwksResponse.json()) as { keys: Array<Record<string, unknown>> };
    const jwk = header.kid ? jwks.keys.find((key) => key.kid === header.kid) : jwks.keys[0];
    if (!jwk) throw unauthorized('SSO signing key not found');
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`),
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(signatureB64, 'base64url'),
    );
    if (!valid) throw unauthorized('Invalid SSO token signature');
    const oidc = this.config.oidc!;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== oidc.issuerUrl) throw unauthorized('Invalid SSO token issuer');
    if (!audience.includes(oidc.clientId)) throw unauthorized('Invalid SSO token audience');
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) {
      throw unauthorized('SSO token expired');
    }
    if (claims.nonce !== expectedNonce) throw unauthorized('Invalid SSO token nonce');
    return claims;
  }

  async handleSsoCallback(
    code: string,
    state: string,
    context: { ip: string | null; userAgent: string | null },
  ): Promise<LoginResult> {
    if (!this.config.oidc) {
      throw new AppError(503, 'sso_not_configured', 'SSO is not configured on this server');
    }
    const stateKey = sha256(state);
    const entry = this.oidcStates.get(stateKey);
    this.oidcStates.delete(stateKey);
    if (!entry || entry.expiresAt <= Date.now()) {
      throw unauthorized('SSO sign-in expired. Try again.');
    }
    const doc = await this.oidcDiscoveryDocument();
    const tokenResponse = await fetch(doc.token_endpoint!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: entry.redirectUri,
        client_id: this.config.oidc.clientId,
        client_secret: this.config.oidc.clientSecret,
      }).toString(),
    });
    if (!tokenResponse.ok) throw new AppError(502, 'sso_token_failed', 'Identity provider token exchange failed');
    const tokens = (await tokenResponse.json()) as { id_token?: string };
    if (!tokens.id_token) throw new AppError(502, 'sso_token_failed', 'Identity provider returned no ID token');
    const claims = await this.verifyIdToken(tokens.id_token, doc.jwks_uri!, entry.nonce);
    if (claims.email_verified === false) throw unauthorized('SSO email is not verified');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!email) throw unauthorized('SSO identity has no email claim');
    let user = this.users.findByEmail(email);
    if (!user) {
      const name =
        typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 100) : email;
      const created = this.users.create({
        id: newId('usr'),
        email,
        name,
        passwordHash: await hashPassword(randomToken(32)),
        role: this.config.oidc.defaultRole,
        now: this.clock.now().toISOString(),
      });
      this.audit.append(
        { kind: 'system', label: 'sso' },
        'user.created',
        'user',
        created.id,
        { email, via: 'oidc' },
      );
      user = created;
    }
    if (user.disabled === 1) throw unauthorized('Invalid email or password');
    return this.createSession(user, context);
  }

  cleanupExpiredSessions(): number {
    return this.sessions.deleteExpired(this.clock.now().toISOString());
  }

  requireAdmin(user: UserIdentity): void {
    if (user.role !== 'admin') throw forbidden('Administrator role required');
  }
}
