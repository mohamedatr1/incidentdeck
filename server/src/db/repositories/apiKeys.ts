import type { Db } from '../index';

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  created_by: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  service_pattern: string | null;
  environment: string | null;
  rate_limit_per_minute: number | null;
}

export interface PublicApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  servicePattern: string | null;
  environment: string | null;
  rateLimitPerMinute: number | null;
}

export class ApiKeyRepository {
  constructor(private readonly db: Db) {}

  create(input: {
    id: string;
    name: string;
    keyHash: string;
    prefix: string;
    createdBy: string;
    now: string;
    servicePattern?: string | null;
    environment?: string | null;
    rateLimitPerMinute?: number | null;
  }): void {
    this.db
      .prepare(
        'INSERT INTO api_keys (id, name, key_hash, prefix, created_by, created_at, service_pattern, environment, rate_limit_per_minute) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.id,
        input.name,
        input.keyHash,
        input.prefix,
        input.createdBy,
        input.now,
        input.servicePattern ?? null,
        input.environment ?? null,
        input.rateLimitPerMinute ?? null,
      );
  }

  findByHash(keyHash: string): ApiKeyRow | undefined {
    return this.db
      .prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
      .get(keyHash) as ApiKeyRow | undefined;
  }

  list(): PublicApiKey[] {
    const rows = this.db
      .prepare('SELECT * FROM api_keys ORDER BY created_at DESC')
      .all() as ApiKeyRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
      servicePattern: row.service_pattern,
      environment: row.environment,
      rateLimitPerMinute: row.rate_limit_per_minute,
    }));
  }

  revoke(id: string, now: string): boolean {
    const result = this.db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, id);
    return result.changes > 0;
  }

  touch(id: string, now: string): void {
    this.db
      .prepare(
        "UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)",
      )
      .run(now, id, new Date(new Date(now).getTime() - 60_000).toISOString());
  }
}
