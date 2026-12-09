import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseEncryptionKey } from './services/cryptoKey';

const booleanString = z
  .union([z.boolean(), z.string()])
  .transform((value) => (typeof value === 'boolean' ? value : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_PATH: z.string().min(1).default('./data/incidentdeck.db'),
  DATABASE_ENCRYPTION_KEY: z.string().max(1024).optional(),
  TENANTS: z.string().max(8192).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: booleanString.optional(),
  RULE_EVAL_INTERVAL_MS: z.coerce.number().int().min(1000).max(300_000).default(5000),
  INGEST_RATE_LIMIT: z.coerce.number().int().min(1).max(100_000).default(600),
  LOGIN_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  COOKIE_SECURE: booleanString.optional(),
  TRUST_PROXY: booleanString.default(false),
  JSON_LIMIT_KB: z.coerce.number().int().min(8).max(1024).default(64),
  SERVE_STATIC: booleanString.optional(),
  WEB_DIST_PATH: z.string().min(1).default('./web/dist'),
  AUTO_MIGRATE: booleanString.default(true),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  NOTIFICATION_WEBHOOK_SECRET: z.string().max(512).optional(),
  MFA_ENCRYPTION_KEY: z.string().max(512).optional(),
  METADATA_ENCRYPTION_KEY: z.string().max(512).optional(),
  RULE_LINK_LIMIT: z.coerce.number().int().min(1).max(10_000).default(100),
  OIDC_ISSUER_URL: z.string().max(1024).optional(),
  OIDC_CLIENT_ID: z.string().max(256).optional(),
  OIDC_CLIENT_SECRET: z.string().max(512).optional(),
  OIDC_REDIRECT_URI: z.string().max(1024).optional(),
  OIDC_DEFAULT_ROLE: z.enum(['viewer', 'responder']).default('viewer'),
  PAGERDUTY_ROUTING_KEY: z.string().max(512).optional(),
  TLS_CERT_PATH: z.string().max(1024).optional(),
  TLS_KEY_PATH: z.string().max(1024).optional(),
});

export interface TenantConfig {
  host: string;
  databasePath: string;
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  host: string;
  port: number;
  databasePath: string;
  databaseEncryptionKey: string | null;
  tenants: TenantConfig[];
  logLevel: string;
  logPretty: boolean;
  ruleEvaluationIntervalMs: number;
  ingestRateLimit: number;
  loginRateLimit: number;
  sessionTtlMs: number;
  cookieSecure: boolean;
  trustProxy: boolean;
  jsonLimitBytes: number;
  serveStatic: boolean;
  webDistPath: string;
  autoMigrate: boolean;
  shutdownTimeoutMs: number;
  webhookSecret: string | null;
  pagerDutyRoutingKey: string | null;
  mfaEncryptionKey: Buffer | null;
  metadataEncryptionKey: Buffer | null;
  ruleLinkLimit: number;
  oidc: {
    issuerUrl: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string | null;
    defaultRole: 'viewer' | 'responder';
  } | null;
  tlsCertPath: string | null;
  tlsKeyPath: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const value = parsed.data;
  const isProduction = value.NODE_ENV === 'production';
  const config: AppConfig = {
    env: value.NODE_ENV,
    host: value.HOST,
    port: value.PORT,
    databasePath: value.DATABASE_PATH,
    databaseEncryptionKey: value.DATABASE_ENCRYPTION_KEY ?? null,
    tenants: [],
    logLevel: value.LOG_LEVEL,
    logPretty: value.LOG_PRETTY ?? !isProduction,
    ruleEvaluationIntervalMs: value.RULE_EVAL_INTERVAL_MS,
    ingestRateLimit: value.INGEST_RATE_LIMIT,
    loginRateLimit: value.LOGIN_RATE_LIMIT,
    sessionTtlMs: value.SESSION_TTL_HOURS * 60 * 60 * 1000,
    cookieSecure: value.COOKIE_SECURE ?? isProduction,
    trustProxy: value.TRUST_PROXY,
    jsonLimitBytes: value.JSON_LIMIT_KB * 1024,
    serveStatic: value.SERVE_STATIC ?? isProduction,
    webDistPath: path.resolve(value.WEB_DIST_PATH),
    autoMigrate: value.AUTO_MIGRATE,
    shutdownTimeoutMs: value.SHUTDOWN_TIMEOUT_MS,
    webhookSecret: value.NOTIFICATION_WEBHOOK_SECRET ?? null,
    pagerDutyRoutingKey: value.PAGERDUTY_ROUTING_KEY ?? null,
    mfaEncryptionKey: null,
    metadataEncryptionKey: null,
    ruleLinkLimit: value.RULE_LINK_LIMIT,
    oidc: null,
    tlsCertPath: value.TLS_CERT_PATH ? path.resolve(value.TLS_CERT_PATH) : null,
    tlsKeyPath: value.TLS_KEY_PATH ? path.resolve(value.TLS_KEY_PATH) : null,
  };
  try {
    config.mfaEncryptionKey = parseEncryptionKey(value.MFA_ENCRYPTION_KEY);
    config.metadataEncryptionKey = parseEncryptionKey(value.METADATA_ENCRYPTION_KEY);
  } catch (error) {
    throw new Error(`Invalid configuration: encryption key ${(error as Error).message}`);
  }
  const oidcParts = [value.OIDC_ISSUER_URL, value.OIDC_CLIENT_ID, value.OIDC_CLIENT_SECRET].filter(Boolean);
  if (oidcParts.length > 0 && oidcParts.length < 3) {
    throw new Error('Invalid configuration: OIDC_ISSUER_URL, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET must be set together');
  }
  if (value.OIDC_ISSUER_URL && value.OIDC_CLIENT_ID && value.OIDC_CLIENT_SECRET) {
    config.oidc = {
      issuerUrl: value.OIDC_ISSUER_URL.replace(/\/$/, ''),
      clientId: value.OIDC_CLIENT_ID,
      clientSecret: value.OIDC_CLIENT_SECRET,
      redirectUri: value.OIDC_REDIRECT_URI ?? null,
      defaultRole: value.OIDC_DEFAULT_ROLE,
    };
  }
  if ((config.tlsCertPath === null) !== (config.tlsKeyPath === null)) {
    throw new Error('Invalid configuration: TLS_CERT_PATH and TLS_KEY_PATH must be set together');
  }
  if (config.tlsCertPath && !fs.existsSync(config.tlsCertPath)) {
    throw new Error(`Invalid configuration: TLS_CERT_PATH does not exist: ${config.tlsCertPath}`);
  }
  if (config.tlsKeyPath && !fs.existsSync(config.tlsKeyPath)) {
    throw new Error(`Invalid configuration: TLS_KEY_PATH does not exist: ${config.tlsKeyPath}`);
  }

  if (config.env === 'production' && !config.cookieSecure) {
    throw new Error('Invalid configuration: COOKIE_SECURE must be true in production');
  }
  if (config.env === 'production' && !fs.existsSync(config.webDistPath) && config.serveStatic) {
    throw new Error(`Invalid configuration: WEB_DIST_PATH does not exist: ${config.webDistPath}`);
  }
  // Host-based multi-tenancy: TENANTS=host1=path1,host2=path2 (database per tenant).
  if (value.TENANTS && value.TENANTS.trim()) {
    const seen = new Set<string>();
    for (const entry of value.TENANTS.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const separator = trimmed.lastIndexOf('=');
      if (separator <= 0 || separator === trimmed.length - 1) {
        throw new Error(`Invalid configuration: TENANTS entry "${trimmed}" must be host=database-path`);
      }
      const host = trimmed.slice(0, separator).trim().toLowerCase();
      const tenantPath = trimmed.slice(separator + 1).trim();
      if (seen.has(host)) {
        throw new Error(`Invalid configuration: duplicate TENANTS host "${host}"`);
      }
      seen.add(host);
      config.tenants.push({ host, databasePath: path.resolve(tenantPath) });
    }
    if (config.tenants.length === 0) {
      throw new Error('Invalid configuration: TENANTS produced no tenant routes');
    }
  } else {
    config.tenants = [{ host: '*', databasePath: path.resolve(config.databasePath) }];
  }

  const directories = new Set(
    [config.databasePath, ...config.tenants.map((tenant) => tenant.databasePath)]
      .filter((candidate) => candidate !== ':memory:')
      .map((candidate) => path.dirname(path.resolve(candidate))),
  );
  for (const directory of directories) {
    try {
      fs.mkdirSync(directory, { recursive: true });
    } catch {
      throw new Error(`Invalid configuration: cannot create database directory: ${directory}`);
    }
    try {
      fs.accessSync(directory, fs.constants.W_OK);
    } catch {
      throw new Error(`Invalid configuration: database directory is not writable: ${directory}`);
    }
  }
  return config;
}
