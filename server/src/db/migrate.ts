import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './index';

interface MigrationFile {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  appliedAt: string;
}

function candidateDirectories(): string[] {
  const values = [
    process.env.MIGRATIONS_DIR,
    path.join(process.cwd(), 'server', 'src', 'db', 'migrations'),
    path.join(process.cwd(), 'dist', 'server', 'db', 'migrations'),
    path.join(__dirname, 'migrations'),
    path.join(__dirname, '..', '..', 'server', 'src', 'db', 'migrations'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return [...new Set(values.map((candidate) => path.resolve(candidate)))];
}

export function findMigrationsDirectory(): string {
  for (const candidate of candidateDirectories()) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  }
  throw new Error('Migrations directory not found. Set MIGRATIONS_DIR or run from the project root.');
}

function readMigrations(): MigrationFile[] {
  const directory = findMigrationsDirectory();
  return fs
    .readdirSync(directory)
    .filter((file) => /^\d+_[a-z0-9_]+\.sql$/i.test(file))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => {
      const match = /^(\d+)_/.exec(file);
      if (!match) throw new Error(`Invalid migration filename: ${file}`);
      const sql = fs.readFileSync(path.join(directory, file), 'utf8');
      return {
        version: Number(match[1]),
        name: file,
        sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex'),
      };
    });
}

export function migrate(db: Db): AppliedMigration[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const migrations = readMigrations();
  const applied = db
    .prepare('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; checksum: string; applied_at: string }>;
  const appliedByVersion = new Map(applied.map((row) => [row.version, row]));
  const newlyApplied: AppliedMigration[] = [];

  for (const migration of migrations) {
    const existing = appliedByVersion.get(migration.version);
    if (existing) {
      if (existing.checksum !== migration.checksum) {
        throw new Error(
          `Migration checksum mismatch for ${migration.name}. Applied migrations are immutable; create a new migration instead.`,
        );
      }
      continue;
    }
    const appliedAt = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
      ).run(migration.version, migration.name, migration.checksum, appliedAt);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`);
    }
    newlyApplied.push({ version: migration.version, name: migration.name, appliedAt });
  }

  const latest = migrations.at(-1);
  if (latest) db.pragma(`user_version = ${latest.version}`);
  return newlyApplied;
}

export function appliedMigrations(db: Db): AppliedMigration[] {
  const rows = db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; applied_at: string }>;
  return rows.map((row) => ({ version: row.version, name: row.name, appliedAt: row.applied_at }));
}
