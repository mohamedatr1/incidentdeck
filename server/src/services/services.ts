import type { Db } from '../db';
import { ServiceRepository, type ServiceRow, type ServiceSummary } from '../db/repositories/services';
import { UserRepository } from '../db/repositories/users';
import { AppError, conflict, notFound } from '../errors';
import { newId, type UserIdentity } from '../types';
import { AuditService, type Clock } from './audit';

export class ServiceDirectoryService {
  private readonly repository: ServiceRepository;
  private readonly users: UserRepository;

  constructor(
    db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditService,
  ) {
    this.repository = new ServiceRepository(db);
    this.users = new UserRepository(db);
  }

  private assertRotation(rotation: { userIds: string[] } | null | undefined): void {
    if (!rotation) return;
    for (const userId of rotation.userIds) this.assertOnCall(userId);
  }

  private assertOnCall(onCallUserId: string | null | undefined): void {
    if (onCallUserId === undefined || onCallUserId === null || onCallUserId === '') return;
    const user = this.users.findById(onCallUserId);
    if (!user || user.disabled === 1 || (user.role !== 'admin' && user.role !== 'responder')) {
      throw new AppError(400, 'invalid_on_call', 'On-call user must be an active admin or responder');
    }
  }

  list(): ServiceSummary[] {
    const since = new Date(this.clock.now().getTime() - 24 * 60 * 60 * 1000).toISOString();
    return this.repository.listWithStats(since);
  }

  toView(row: ServiceRow) {
    return this.repository.toSummary(row);
  }

  getById(id: string): ServiceSummary | undefined {
    return this.list().find((service) => service.id === id);
  }

  getByName(name: string): ServiceSummary | undefined {
    const row = this.repository.findByName(name);
    if (!row) return undefined;
    return this.list().find((service) => service.name === row.name);
  }

  create(
    actor: UserIdentity,
    input: {
      name: string;
      displayName?: string;
      description?: string | null;
      ownerTeam?: string | null;
      onCallUserId?: string | null;
      onCallRotation?: { userIds: string[]; periodMinutes: number } | null;
    },
  ): ServiceRow {
    this.assertOnCall(input.onCallUserId);
    this.assertRotation(input.onCallRotation);
    if (this.repository.findByName(input.name)) {
      throw conflict('A service with that name already exists', 'service_exists');
    }
    const now = this.clock.now().toISOString();
    let row: ServiceRow;
    try {
      row = this.repository.create({
        id: newId('svc'),
        name: input.name,
        displayName: input.displayName ?? input.name,
        description: input.description ?? null,
        ownerTeam: input.ownerTeam ?? null,
        onCallUserId: input.onCallUserId ?? null,
        now,
      });
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
        throw conflict('A service with that name already exists', 'service_exists');
      }
      throw error;
    }
    if (input.onCallRotation) {
      this.repository.upsertRotation(row.id, input.onCallRotation, now);
    }
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'service.created',
      'service',
      row.id,
      { name: row.name },
    );
    return row;
  }

  update(
    actor: UserIdentity,
    id: string,
    patch: {
      displayName?: string;
      description?: string | null;
      ownerTeam?: string | null;
      onCallUserId?: string | null;
      onCallRotation?: { userIds: string[]; periodMinutes: number } | null;
    },
  ): ServiceRow {
    this.assertOnCall(patch.onCallUserId);
    this.assertRotation(patch.onCallRotation);
    const current = this.repository.findById(id);
    if (!current) throw notFound('Service not found');
    const now = this.clock.now().toISOString();
    this.repository.update(id, patch, now);
    if (patch.onCallRotation === null) {
      this.repository.deleteRotation(id);
    } else if (patch.onCallRotation !== undefined) {
      this.repository.upsertRotation(id, patch.onCallRotation, now);
    }
    this.audit.append(
      { kind: 'user', id: actor.id, label: actor.name },
      'service.updated',
      'service',
      id,
      { fields: Object.keys(patch) },
    );
    return this.repository.findById(id)!;
  }
}
