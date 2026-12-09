import 'dotenv/config';
import crypto from 'node:crypto';

interface SimulatorOptions {
  apiUrl: string;
  apiKey: string;
  count: number;
  intervalMs: number;
  scenario: 'mixed' | 'incident';
}

interface EventPayload {
  service: string;
  eventType: string;
  severity: 'info' | 'warning' | 'error' | 'critical';
  message: string;
  occurredAt: string;
  environment: string;
  metadata: Record<string, unknown>;
  idempotencyKey: string;
}

function parseArgs(): SimulatorOptions {
  const args = new Map<string, string>();
  for (const arg of process.argv.slice(2)) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (match?.[1]) args.set(match[1], match[2] ?? 'true');
  }
  const scenario = args.get('scenario') === 'incident' ? 'incident' : 'mixed';
  return {
    apiUrl: (args.get('api-url') ?? process.env.API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, ''),
    apiKey: args.get('api-key') ?? process.env.SEED_API_KEY ?? '',
    count: Number(args.get('count') ?? (scenario === 'incident' ? 20 : 24)),
    intervalMs: Number(args.get('interval') ?? 500),
    scenario,
  };
}

const random = (max: number) => Math.floor(Math.random() * max);
const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;

function makeEvent(index: number): EventPayload {
  const now = new Date().toISOString();
  const base = {
    occurredAt: now,
    environment: 'production',
    idempotencyKey: `sim.${Date.now()}.${index}.${crypto.randomUUID().slice(0, 8)}`,
  };
  const roll = Math.random();
  if (roll < 0.24) {
    return {
      ...base,
      service: 'checkout-api',
      eventType: 'http.request.failed',
      severity: Math.random() < 0.25 ? 'critical' : 'error',
      message: pick([
        'POST /v2/checkout returned 503: inventory service timeout',
        'POST /v2/checkout returned 502: upstream connection reset',
        'Checkout saga compensation failed after 3 attempts',
        'Order creation latency exceeded 8s SLO',
      ]),
      metadata: { route: '/v2/checkout', status: pick([502, 503, 504]), traceId: crypto.randomUUID() },
    };
  }
  if (roll < 0.44) {
    return {
      ...base,
      service: 'payments-worker',
      eventType: 'payment.capture.retry',
      severity: Math.random() < 0.2 ? 'error' : 'warning',
      message: pick([
        'Payment capture retry scheduled after gateway timeout',
        'Provider reconciliation lag above 90 seconds',
        'Chargeback webhook signature verification delayed',
      ]),
      metadata: { provider: 'stripe', batch: 2000 + random(900) },
    };
  }
  if (roll < 0.55) {
    return {
      ...base,
      service: 'auth-gateway',
      eventType: pick(['auth.signing_key.error', 'token.refresh.spike', 'auth.login.failure_spike']),
      severity: Math.random() < 0.25 ? 'critical' : 'warning',
      message: pick([
        'Signing key cache contains no usable key after refresh',
        'Token refresh volume 2.1x above baseline',
        'Login failure rate 4.8% over five minutes',
      ]),
      metadata: { region: pick(['eu-west-1', 'us-east-1']), keyId: 'kid_prod_2026_11' },
    };
  }
  if (roll < 0.78) {
    return {
      ...base,
      service: 'search-indexer',
      eventType: 'indexer.batch.completed',
      severity: 'info',
      message: `Indexed ${400 + random(800)} catalog documents in ${2 + random(8)}s`,
      metadata: { durationMs: 2000 + random(8000), shard: random(12) },
    };
  }
  if (roll < 0.9) {
    return {
      ...base,
      service: 'checkout-api',
      eventType: 'http.request.ok',
      severity: 'info',
      message: `GET /v2/catalog returned 200 in ${15 + random(120)}ms`,
      metadata: { route: '/v2/catalog', status: 200 },
    };
  }
  return {
    ...base,
    service: 'payments-worker',
    eventType: 'deploy.completed',
    severity: 'info',
    message: `Deployed payments-worker 2.${10 + random(8)}.${random(9)} to production`,
    metadata: { commit: crypto.randomUUID().slice(0, 8), deployer: 'ci-bot' },
  };
}

function incidentBurst(index: number): EventPayload {
  const base = {
    occurredAt: new Date().toISOString(),
    environment: 'production',
    idempotencyKey: `sim.incident.${Date.now()}.${index}.${crypto.randomUUID().slice(0, 6)}`,
  };
  if (index < 6) {
    return {
      ...base,
      service: 'checkout-api',
      eventType: 'http.request.failed',
      severity: index < 2 ? 'critical' : 'error',
      message: `Simulated checkout outage: POST /v2/checkout returned 503 (attempt ${index + 1})`,
      metadata: { route: '/v2/checkout', status: 503, simulated: true },
    };
  }
  if (index < 8) {
    return {
      ...base,
      service: 'auth-gateway',
      eventType: 'auth.signing_key.error',
      severity: 'critical',
      message: 'Simulated critical auth failure: no usable signing key',
      metadata: { simulated: true },
    };
  }
  return {
    ...base,
    service: 'payments-worker',
    eventType: 'payment.capture.retry',
    severity: 'warning',
    message: `Simulated payment retry pressure (${index + 1})`,
    metadata: { simulated: true },
  };
}

async function send(options: SimulatorOptions, event: EventPayload): Promise<boolean> {
  const response = await fetch(`${options.apiUrl}/api/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': options.apiKey,
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 201 || response.status === 200) {
    return true;
  }
  const text = await response.text();
  console.error(`  ${response.status} ${text.slice(0, 300)}`);
  if (response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return false;
}

async function main(): Promise<void> {
  const options = parseArgs();
  if (!options.apiKey) {
    console.error('No API key. Set SEED_API_KEY in .env, or pass --api-key=idk_...');
    process.exit(1);
  }
  if (!Number.isFinite(options.count) || options.count < 0) {
    console.error('--count must be a non-negative number (0 = run until interrupted)');
    process.exit(1);
  }
  console.log(
    `Simulating ${options.count === 0 ? 'continuous' : options.count} event(s) at ${options.apiUrl} (scenario: ${options.scenario})`,
  );
  let sent = 0;
  let failed = 0;
  let index = 0;
  for (;;) {
    if (options.count !== 0 && index >= options.count) break;
    const event =
      options.scenario === 'incident'
        ? incidentBurst(index % 20)
        : makeEvent(index);
    try {
      const ok = await send(options, event);
      if (ok) {
        sent += 1;
        process.stdout.write(`\r  sent ${sent} event(s), failed ${failed}`);
      } else {
        failed += 1;
      }
    } catch (error) {
      failed += 1;
      console.error(`\n  request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    index += 1;
    if (options.count === 0 || index < options.count) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, options.intervalMs)));
    }
  }
  console.log(`\nDone. sent=${sent} failed=${failed}`);
  if (sent === 0 && failed > 0) process.exit(1);
}

void main();
