import { AuditRepository } from '../db/repositories/audit';
import type { Db } from '../db';
import type { Actor } from '../types';
import { newId } from '../types';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class AuditService {
  private readonly repository: AuditRepository;

  constructor(
    db: Db,
    private readonly clock: Clock = systemClock,
  ) {
    this.repository = new AuditRepository(db);
  }

  append(
    actor: Actor,
    action: string,
    targetType: string,
    targetId: string | null,
    details: Record<string, unknown> = {},
  ): void {
    this.repository.append({
      id: newId('aud'),
      actorLabel: actor.label,
      action,
      targetType,
      targetId,
      details,
      now: this.clock.now().toISOString(),
    });
  }

  list(filters: {
    action?: string;
    actor?: string;
    q?: string;
    from?: string;
    to?: string;
    page: number;
    pageSize: number;
  }) {
    return this.repository.list(filters);
  }

  recent(limit = 8) {
    return this.repository.recent(limit);
  }

  countSince(since: string): number {
    return this.repository.countSince(since);
  }
}
