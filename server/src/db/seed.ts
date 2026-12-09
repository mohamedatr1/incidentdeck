import crypto from 'node:crypto';
import type { Db } from './index';
import type { AppConfig } from '../config';
import { appliedMigrations, migrate } from './migrate';
import { ApiKeyRepository } from './repositories/apiKeys';
import { RuleRepository } from './repositories/rules';
import { ServiceRepository } from './repositories/services';
import { SettingsRepository } from './repositories/settings';
import { UserRepository } from './repositories/users';
import { createLogger } from '../logger';
import { createServices } from '../services';
import { hashPassword } from '../services/auth';
import { newId, type Severity, type UserIdentity } from '../types';

const DEMO_MARKER = 'seed.demo.version';
const DEMO_VERSION = '1';

export interface SeedOptions {
  adminEmail: string;
  adminPassword?: string;
  responderEmail: string;
  responderPassword?: string;
  apiKey?: string;
  demo: boolean;
}

export interface SeedResult {
  migrated: string[];
  users: Array<{ email: string; password: string; role: string; created: boolean }>;
  apiKey: string | null;
  demoSeeded: boolean;
  demoIncidents: number;
}

export async function seedDatabase(
  db: Db,
  config: AppConfig,
  options: SeedOptions,
): Promise<SeedResult> {
  const logger = createLogger({ ...config, logLevel: 'silent' });
  const migrated = migrate(db).map((item) => item.name);
  const usersRepo = new UserRepository(db);
  const now = new Date().toISOString();
  const users: SeedResult['users'] = [];

  const userSpecs: Array<{ email: string; name: string; role: 'admin' | 'responder'; password?: string }> = [
    { email: options.adminEmail, name: 'Ada Okafor', role: 'admin', password: options.adminPassword },
    {
      email: options.responderEmail,
      name: 'Ravi Menon',
      role: 'responder',
      password: options.responderPassword,
    },
  ];

  for (const spec of userSpecs) {
    const existing = usersRepo.findByEmail(spec.email);
    if (existing) {
      users.push({ email: spec.email, password: '(unchanged)', role: existing.role, created: false });
      continue;
    }
    if (!spec.password) {
      throw new Error(`SEED password is required to create ${spec.email}`);
    }
    const passwordHash = await hashPassword(spec.password);
    usersRepo.create({
      id: newId('usr'),
      email: spec.email,
      name: spec.name,
      passwordHash,
      role: spec.role,
      now,
    });
    users.push({ email: spec.email, password: spec.password, role: spec.role, created: true });
  }

  const admin = usersRepo.findByEmail(options.adminEmail);
  if (!admin) throw new Error('Seed admin user missing');
  const adminActor: UserIdentity = {
    id: admin.id,
    email: admin.email,
    name: admin.name,
    role: admin.role,
  };

  let apiKey: string | null = null;
  if (options.apiKey) {
    const hash = crypto.createHash('sha256').update(options.apiKey).digest('hex');
    const existingKey = db
      .prepare('SELECT id FROM api_keys WHERE key_hash = ?')
      .get(hash) as { id: string } | undefined;
    if (!existingKey) {
      const keyRepo = new ApiKeyRepository(db);
      keyRepo.create({
        id: newId('key'),
        name: 'Local simulator',
        keyHash: hash,
        prefix: options.apiKey.slice(0, 12),
        createdBy: admin.id,
        now,
      });
      apiKey = options.apiKey;
    }
  }

  const settings = new SettingsRepository(db);
  const demoSeededAlready = settings.get(DEMO_MARKER) === DEMO_VERSION;
  let demoIncidents = 0;
  let demoSeeded = false;

  if (options.demo && !demoSeededAlready) {
    const ruleRepo = new RuleRepository(db);
    if (ruleRepo.list({ page: 1, pageSize: 1 }).total > 0) {
      settings.set(DEMO_MARKER, DEMO_VERSION, now, admin.id);
    } else {
      // Demo data (services, rules, events, incidents) is seeded atomically:
      // nested service transactions join this one via savepoints, so a crash
      // or error mid-seed rolls the whole demo back instead of leaving a
      // partial dataset behind.
      db.exec('BEGIN IMMEDIATE');
      try {
      const services = createServices(db, config, logger);
      const serviceRepo = new ServiceRepository(db);
      for (const service of [
        {
          name: 'checkout-api',
          displayName: 'Checkout API',
          description: 'Customer checkout and order creation path.',
          ownerTeam: 'Commerce',
        },
        {
          name: 'payments-worker',
          displayName: 'Payments Worker',
          description: 'Asynchronous payment capture and reconciliation.',
          ownerTeam: 'Payments',
        },
        {
          name: 'auth-gateway',
          displayName: 'Auth Gateway',
          description: 'Session issuance and token validation.',
          ownerTeam: 'Platform',
        },
        {
          name: 'search-indexer',
          displayName: 'Search Indexer',
          description: 'Product catalog indexing pipeline.',
          ownerTeam: 'Discovery',
        },
      ]) {
        if (!serviceRepo.findByName(service.name)) {
          serviceRepo.create({
            id: newId('svc'),
            name: service.name,
            displayName: service.displayName,
            description: service.description,
            ownerTeam: service.ownerTeam,
            now,
          });
        }
      }

      const ruleSpecs: Array<{
        name: string;
        description: string;
        servicePattern: string;
        severities: Severity[];
        eventTypes: string[] | null;
        environments: string[] | null;
        threshold: number;
        windowSeconds: number;
        cooldownSeconds: number;
        incidentSeverity: Severity;
        enabled: boolean;
        priority: number;
      }> = [
        {
          name: 'Checkout error burst',
          description: 'Five or more errors from checkout within two minutes indicates a customer-impacting failure.',
          servicePattern: 'checkout-api',
          severities: ['error', 'critical'],
          eventTypes: null,
          environments: null,
          threshold: 5,
          windowSeconds: 120,
          cooldownSeconds: 300,
          incidentSeverity: 'critical',
          enabled: true,
          priority: 0,
        },
        {
          name: 'Auth gateway critical event',
          description: 'Any critical authentication event is incident-worthy.',
          servicePattern: 'auth-gateway',
          severities: ['critical'],
          eventTypes: null,
          environments: null,
          threshold: 1,
          windowSeconds: 60,
          cooldownSeconds: 600,
          incidentSeverity: 'critical' as const,
          enabled: true,
          priority: 0,
        },
        {
          name: 'Payments warning pressure',
          description: 'Sustained warning/error traffic from the payments worker.',
          servicePattern: 'payments-worker',
          severities: ['warning', 'error'],
          eventTypes: null,
          environments: ['production'],
          threshold: 8,
          windowSeconds: 300,
          cooldownSeconds: 300,
          incidentSeverity: 'error',
          enabled: true,
          priority: 0,
        },
      ];
      for (const spec of ruleSpecs) {
        services.rules.create(adminActor, spec);
      }

      const systemActor = { kind: 'system' as const, label: 'seed' };
      const seedEvent = (index: number, input: Parameters<typeof services.events.ingest>[1]) => {
        const event = input as {
          idempotencyKey: string;
          service: string;
          eventType: string;
          severity: 'info' | 'warning' | 'error' | 'critical';
          message: string;
          occurredAt: string;
          environment: string;
          metadata?: Record<string, unknown>;
        };
        services.events.ingest(systemActor, event);
        return index;
      };

      const nowMs = Date.now();
      let eventIndex = 0;
      const push = (input: {
        service: string;
        eventType: string;
        severity: 'info' | 'warning' | 'error' | 'critical';
        message: string;
        metadata?: Record<string, unknown>;
      }) => {
        eventIndex += 1;
        seedEvent(eventIndex, {
          ...input,
          occurredAt: new Date(nowMs - eventIndex * 500).toISOString(),
          environment: 'production',
          idempotencyKey: `seed.v1.trigger.${eventIndex}`,
        });
      };

      for (let i = 0; i < 6; i += 1) {
        push({
          service: 'checkout-api',
          eventType: 'http.request.failed',
          severity: i < 2 ? 'critical' : 'error',
          message: `POST /v2/checkout returned 503 (upstream inventory timeout), attempt ${i + 1}`,
          metadata: { route: '/v2/checkout', status: 503, attempt: i + 1 },
        });
      }
      for (let i = 0; i < 2; i += 1) {
        push({
          service: 'auth-gateway',
          eventType: 'auth.signing_key.error',
          severity: 'critical',
          message: 'Signing key cache contains no usable key after refresh',
          metadata: { keyId: 'kid_prod_2026_11', region: 'eu-west-1' },
        });
      }
      for (let i = 0; i < 9; i += 1) {
        push({
          service: 'payments-worker',
          eventType: 'payment.capture.retry',
          severity: i % 3 === 0 ? 'error' : 'warning',
          message: `Payment capture retry scheduled after gateway timeout (batch ${1000 + i})`,
          metadata: { provider: 'stripe', batch: 1000 + i },
        });
      }
      for (let i = 0; i < 12; i += 1) {
        push({
          service: i % 2 === 0 ? 'search-indexer' : 'checkout-api',
          eventType: i % 2 === 0 ? 'indexer.batch.completed' : 'http.request.ok',
          severity: 'info',
          message:
            i % 2 === 0
              ? `Indexed ${480 + i * 17} catalog documents in ${2 + (i % 4)}s`
              : `GET /v2/catalog returned 200 in ${18 + i}ms`,
          metadata: { durationMs: 18 + i },
        });
      }

      const older = [
        {
          service: 'checkout-api',
          eventType: 'deploy.completed',
          severity: 'info' as const,
          message: 'Deployed checkout-api 4.18.2 to production',
          hoursAgo: 18,
        },
        {
          service: 'payments-worker',
          eventType: 'queue.backlog',
          severity: 'warning' as const,
          message: 'Payment queue backlog crossed 500 messages',
          hoursAgo: 9,
        },
        {
          service: 'search-indexer',
          eventType: 'indexer.rebuild.started',
          severity: 'info' as const,
          message: 'Scheduled full catalog rebuild started',
          hoursAgo: 5,
        },
        {
          service: 'auth-gateway',
          eventType: 'token.refresh.spike',
          severity: 'warning' as const,
          message: 'Token refresh volume 2.4x above baseline',
          hoursAgo: 2,
        },
      ];
      for (const [index, item] of older.entries()) {
        services.events.ingest(systemActor, {
          service: item.service,
          eventType: item.eventType,
          severity: item.severity,
          message: item.message,
          occurredAt: new Date(nowMs - item.hoursAgo * 3_600_000).toISOString(),
          environment: 'production',
          idempotencyKey: `seed.v1.history.${index}`,
          metadata: { seeded: true },
        });
      }

      services.ruleEngine.runOnce();

      const responder = usersRepo.findByEmail(options.responderEmail);
      const responderIdentity: UserIdentity | null = responder
        ? {
            id: responder.id,
            email: responder.email,
            name: responder.name,
            role: responder.role,
          }
        : null;
      const incidents = services.incidents.list({ page: 1, pageSize: 20 }).items;
      demoIncidents = incidents.length;

      const checkout = incidents.find((incident) => incident.service === 'checkout-api');
      if (checkout) {
        let current = services.incidents.acknowledge(checkout.id, adminActor, checkout.version);
        if (responderIdentity) {
          current = services.incidents.assign(
            checkout.id,
            adminActor,
            current.version,
            responderIdentity.id,
          );
        }
        services.incidents.addNote(
          checkout.id,
          adminActor,
          'Inventory dependency is shedding load. Failover to the secondary cache is in progress; next update in 10 minutes.',
          current.version,
        );
      }

      const authIncident = incidents.find((incident) => incident.service === 'auth-gateway');
      if (authIncident) {
        const acked = services.incidents.acknowledge(authIncident.id, adminActor, authIncident.version);
        services.incidents.resolve(
          authIncident.id,
          adminActor,
          acked.version,
          'Signing key cache refreshed from the replicated secret store and token issuance recovered. Added a key-refresh alert.',
        );
      }

      const paymentsIncident = incidents.find((incident) => incident.service === 'payments-worker');
      if (paymentsIncident) {
        services.incidents.addNote(
          paymentsIncident.id,
          adminActor,
          'Watching capture retry volume before escalating to the payment provider.',
        );
      }

      settings.set(DEMO_MARKER, DEMO_VERSION, now, admin.id);
      db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve the original failure.
        }
        throw error;
      }
      demoSeeded = true;
    }
  }

  return {
    migrated,
    users,
    apiKey,
    demoSeeded,
    demoIncidents,
  };
}

export function ensureSchema(db: Db): void {
  if (appliedMigrations(db).length === 0) migrate(db);
}
