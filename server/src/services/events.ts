import type { Db } from '../db';
import { immediateTransaction } from '../db/transaction';
import { EventRepository } from '../db/repositories/events';
import { ServiceRepository } from '../db/repositories/services';
import { AppError, conflict } from '../errors';
import type { Actor, EventRecord, Severity } from '../types';
import { newId } from '../types';
import { eventIngestSchema, parseInput, type Page } from '../validation/schemas';
import { AuditService, type Clock } from './audit';

export interface IngestResult {
  event: EventRecord;
  replayed: boolean;
  created: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function payloadMatches(
  existing: EventRecord,
  input: {
    service: string;
    eventType: string;
    severity: Severity;
    message: string;
    occurredAt: string;
    environment: string;
    metadata?: Record<string, unknown>;
  },
): boolean {
  return (
    existing.service === input.service &&
    existing.eventType === input.eventType &&
    existing.severity === input.severity &&
    existing.message === input.message &&
    existing.occurredAt === input.occurredAt &&
    existing.environment === input.environment &&
    canonicalJson(existing.metadata ?? {}) === canonicalJson(input.metadata ?? {})
  );
}

export class EventService {
  private readonly events: EventRepository;
  private readonly services: ServiceRepository;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly onEventCreated?: (event: EventRecord) => void,
    metadataKey: Buffer | null = null,
  ) {
    this.events = new EventRepository(db, metadataKey);
    this.services = new ServiceRepository(db);
  }

  ingest(actor: Actor, rawInput: unknown): IngestResult {
    const input = parseInput(eventIngestSchema, rawInput);
    const now = this.clock.now();
    const occurredAtDate = input.occurredAt ? new Date(input.occurredAt) : now;
    if (!Number.isFinite(occurredAtDate.getTime())) {
      throw new AppError(400, 'validation_error', 'Invalid occurredAt timestamp');
    }
    if (occurredAtDate.getTime() > now.getTime() + 5 * 60_000) {
      throw new AppError(422, 'timestamp_in_future', 'Event timestamp may not be more than 5 minutes in the future');
    }
    const occurredAt = occurredAtDate.toISOString();
    const normalized = {
      service: input.service,
      eventType: input.eventType,
      severity: input.severity,
      message: input.message,
      occurredAt,
      environment: input.environment,
      metadata: input.metadata,
    };
    const receivedAt = now.toISOString();

    const apiKeyId = actor.kind === 'apiKey' ? (actor.keyId ?? null) : null;
    const ingestResult = immediateTransaction(this.db, () => {
      const existing = this.events.findByIdempotencyKey(input.idempotencyKey, apiKeyId);
      if (existing) {
        if (!payloadMatches(existing, normalized)) {
          throw conflict(
            'This idempotency key was already used with a different payload',
            'idempotency_conflict',
          );
        }
        return { event: existing, replayed: true, created: false };
      }

      const service = this.services.findByName(input.service);
      if (!service) {
        this.services.ensure(input.service, receivedAt);
        this.audit.append(
          { kind: 'system', label: 'event-ingestion' },
          'service.auto_registered',
          'service',
          null,
          { name: input.service, actor: actor.label },
        );
      }

      const eventId = newId('evt');
      try {
        this.events.insert({
          id: eventId,
          service: normalized.service,
          eventType: normalized.eventType,
          severity: normalized.severity,
          message: normalized.message,
          occurredAt,
          environment: normalized.environment,
          metadata: normalized.metadata ?? null,
          idempotencyKey: input.idempotencyKey,
          receivedAt,
          ingestedBy: actor.label,
          apiKeyId,
        });
      } catch (error) {
        if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
          const raced = this.events.findByIdempotencyKey(input.idempotencyKey, apiKeyId);
          if (raced && payloadMatches(raced, normalized)) {
            return { event: raced, replayed: true, created: false };
          }
          throw conflict(
            'This idempotency key was already used with a different payload',
            'idempotency_conflict',
          );
        }
        throw error;
      }
      return { event: this.events.findById(eventId)!, replayed: false, created: true };
    });
    if (ingestResult.created) this.onEventCreated?.(ingestResult.event);
    return ingestResult;
  }

  list(filters: {
    service?: string;
    severity?: Severity;
    eventType?: string;
    environment?: string;
    q?: string;
    from?: string;
    to?: string;
    page: number;
    pageSize: number;
  }): Page<EventRecord> {
    return this.events.list(filters);
  }

  get(id: string): EventRecord | undefined {
    return this.events.findById(id);
  }

  countForIncident(incidentId: string): number {
    return this.events.countForIncident(incidentId);
  }

  listForIncident(incidentId: string, page: number, pageSize: number): Page<EventRecord> {
    return this.events.listForIncident(incidentId, page, pageSize);
  }

  serviceOptions(): Array<{ service: string; eventCount: number }> {
    return this.events.serviceOptions();
  }
}
