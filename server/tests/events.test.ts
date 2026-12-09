import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/errors';
import type { Actor } from '../src/types';
import { createTestContext, eventPayload, type TestContext } from './helpers';

const system: Actor = { kind: 'system', label: 'test-harness' };

describe('EventService', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('persists a valid event and auto-registers its service', () => {
    const result = ctx.services.events.ingest(system, eventPayload());
    expect(result.created).toBe(true);
    expect(result.replayed).toBe(false);
    expect(result.event.service).toBe('checkout-api');
    expect(result.event.occurredAt).toMatch(/Z$/);
    const service = ctx.db
      .prepare('SELECT name, display_name FROM services WHERE name = ?')
      .get('checkout-api') as { name: string; display_name: string };
    expect(service).toEqual({ name: 'checkout-api', display_name: 'checkout-api' });
  });

  it('rejects missing, malformed, unknown and out-of-range fields', () => {
    const cases: Array<Record<string, unknown>> = [
      eventPayload({ message: '' }),
      eventPayload({ severity: 'fatal' }),
      eventPayload({ service: 'Checkout-API' }),
      eventPayload({ service: 'checkout api' }),
      eventPayload({ idempotencyKey: 'short' }),
      eventPayload({ unexpected: true }),
      eventPayload({ environment: 'prod space' }),
      eventPayload({ metadata: { blob: 'x'.repeat(9000) } }),
      { service: 'checkout-api' },
    ];
    for (const payload of cases) {
      let error: unknown;
      try {
        ctx.services.events.ingest(system, payload);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(400);
      expect((error as AppError).code).toBe('validation_error');
    }
  });

  it('normalizes offset timestamps to UTC', () => {
    const result = ctx.services.events.ingest(
      system,
      eventPayload({ occurredAt: '2026-06-01T12:59:00+02:00' }),
    );
    expect(result.event.occurredAt).toBe('2026-06-01T10:59:00.000Z');
  });

  it('rejects timestamps more than five minutes in the future', () => {
    try {
      ctx.services.events.ingest(
        system,
        eventPayload({ occurredAt: '2026-06-01T12:05:01.000Z' }),
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).code).toBe('timestamp_in_future');
    }
  });

  it('accepts an event exactly at the future tolerance boundary', () => {
    const result = ctx.services.events.ingest(
      system,
      eventPayload({ occurredAt: '2026-06-01T12:05:00.000Z' }),
    );
    expect(result.created).toBe(true);
  });

  it('replays an identical idempotent request without duplicating data', () => {
    const payload = eventPayload({ idempotencyKey: 'stable-key-0001' });
    const first = ctx.services.events.ingest(system, payload);
    const second = ctx.services.events.ingest(system, payload);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    const count = ctx.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number };
    expect(count.count).toBe(1);
  });

  it('treats metadata key order as equivalent for idempotency', () => {
    const first = ctx.services.events.ingest(
      system,
      eventPayload({ idempotencyKey: 'stable-key-0002', metadata: { a: 1, b: { c: 2, d: 3 } } }),
    );
    const second = ctx.services.events.ingest(
      system,
      eventPayload({ idempotencyKey: 'stable-key-0002', metadata: { b: { d: 3, c: 2 }, a: 1 } }),
    );
    expect(second.event.id).toBe(first.event.id);
    expect(second.replayed).toBe(true);
  });

  it('rejects reuse of an idempotency key with a different payload', () => {
    ctx.services.events.ingest(system, eventPayload({ idempotencyKey: 'stable-key-0003' }));
    try {
      ctx.services.events.ingest(
        system,
        eventPayload({ idempotencyKey: 'stable-key-0003', message: 'A different message' }),
      );
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(409);
      expect((error as AppError).code).toBe('idempotency_conflict');
    }
  });

  it('paginates and filters events without returning the whole history', () => {
    for (let index = 0; index < 7; index += 1) {
      ctx.services.events.ingest(
        system,
        eventPayload({
          idempotencyKey: `pagination-${index}`,
          severity: index % 2 === 0 ? 'error' : 'warning',
          occurredAt: new Date(Date.parse('2026-06-01T11:00:00.000Z') + index * 60_000).toISOString(),
        }),
      );
    }
    const first = ctx.services.events.list({ page: 1, pageSize: 3 });
    expect(first.total).toBe(7);
    expect(first.items).toHaveLength(3);
    expect(first.items[0]!.occurredAt).toBe('2026-06-01T11:06:00.000Z');
    expect(first.totalPages).toBe(3);
    const errors = ctx.services.events.list({ severity: 'error', page: 1, pageSize: 10 });
    expect(errors.total).toBe(4);
    const search = ctx.services.events.list({ q: '503', page: 1, pageSize: 10 });
    expect(search.total).toBe(7);
    const noMatch = ctx.services.events.list({ q: 'not-present', page: 1, pageSize: 10 });
    expect(noMatch.total).toBe(0);
  });

  it('escapes LIKE wildcards in search filters', () => {
    ctx.services.events.ingest(system, eventPayload({ message: '100% failure', idempotencyKey: 'like-key-0001' }));
    ctx.services.events.ingest(system, eventPayload({ message: '1000 failures', idempotencyKey: 'like-key-0002' }));
    const result = ctx.services.events.list({ q: '100%', page: 1, pageSize: 10 });
    expect(result.total).toBe(1);
    expect(result.items[0]!.message).toBe('100% failure');
  });

  it('enforces the configured JSON body limit at the HTTP boundary', async () => {
    const response = await import('supertest').then(({ default: request }) =>
      request(ctx.app)
        .post('/api/events')
        .set('x-api-key', ctx.apiKey)
        .set('content-type', 'application/json')
        .send(JSON.stringify(eventPayload({ message: 'x'.repeat(80_000) }))),
    );
    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('payload_too_large');
  });

  it('never returns internal stack traces for malformed JSON', async () => {
    const { default: request } = await import('supertest');
    const response = await request(ctx.app)
      .post('/api/events')
      .set('x-api-key', ctx.apiKey)
      .set('content-type', 'application/json')
      .send('{"service":');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('invalid_json');
    expect(JSON.stringify(response.body)).not.toMatch(/at .*\.ts|stack/i);
  });
});
