import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { loadConfig } from '../server/src/config';
import { applyEncryptionKey, type Db } from '../server/src/db/index';

/**
 * Converts a database between plain SQLite and SQLCipher-encrypted form
 * by copying schema + rows through a connection keyed for the target
 * format (the FTS index is rebuilt from the events content table).
 *
 *   npm run rekey-db -- --to=encrypted <plain.db> <encrypted.db>
 *   npm run rekey-db -- --to=plain <encrypted.db> <plain.db>
 *   npm run rekey-db -- --to=rotated <encrypted-old.db> <encrypted-new.db>
 *
 * Requires DATABASE_ENCRYPTION_KEY (source key); --to=rotated additionally
 * requires NEW_DATABASE_ENCRYPTION_KEY. Stop the server first.
 */
function isShadowOrInternal(name: string): boolean {
  return name.startsWith('sqlite_') || (name.startsWith('events_fts_') && name !== 'events_fts');
}

function copyDatabase(source: Db, dest: Db): void {
  const objects = source
    .prepare(
      `SELECT name, type, sql FROM sqlite_master
       WHERE sql IS NOT NULL ORDER BY rowid ASC`,
    )
    .all() as Array<{ name: string; type: string; sql: string }>;
  const statements = objects
    .filter((object) => !isShadowOrInternal(object.name))
    .map((object) => object.sql);
  for (const statement of statements) dest.exec(statement);

  const tables = source
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY rowid ASC`,
    )
    .all() as Array<{ name: string }>;

  dest.exec('BEGIN');
  try {
    for (const { name } of tables) {
      if (isShadowOrInternal(name)) continue;
      const columns = dest.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>;
      const columnNames = columns.map((column) => column.name);
      const rows = source.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>;
      if (rows.length === 0) continue;
      const placeholders = columnNames.map(() => '?').join(', ');
      const insert = dest.prepare(
        `INSERT INTO "${name}" (${columnNames.map((column) => `"${column}"`).join(', ')}) VALUES (${placeholders})`,
      );
      const insertAll = dest.transaction((batch: Array<Record<string, unknown>>) => {
        for (const row of batch) insert.run(columnNames.map((column) => row[column] ?? null));
      });
      for (let offset = 0; offset < rows.length; offset += 500) {
        insertAll(rows.slice(offset, offset + 500));
      }
    }
    dest.exec('COMMIT');
  } catch (error) {
    try {
      dest.exec('ROLLBACK');
    } catch {
      // preserve original
    }
    throw error;
  }

  // Rebuild the external-content FTS index from the copied events rows.
  try {
    dest.exec(`INSERT INTO events_fts(events_fts) VALUES('rebuild')`);
  } catch {
    // FTS table absent in very old databases; nothing to rebuild.
  }
}

async function main(): Promise<void> {
  const mode = process.argv.find((arg) => arg.startsWith('--to='))?.split('=')[1];
  const [sourceArg, destArg] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  if ((mode !== 'encrypted' && mode !== 'plain' && mode !== 'rotated') || !sourceArg || !destArg) {
    console.error('Usage: npm run rekey-db -- --to=<encrypted|plain|rotated> <source.db> <dest.db>');
    process.exit(1);
  }
  const config = loadConfig();
  const key = config.databaseEncryptionKey;
  if (!key) throw new Error('DATABASE_ENCRYPTION_KEY is required');
  const destKey = mode === 'rotated' ? process.env.NEW_DATABASE_ENCRYPTION_KEY ?? null : key;
  if (mode === 'rotated' && !destKey) {
    throw new Error('--to=rotated requires NEW_DATABASE_ENCRYPTION_KEY');
  }
  const sourcePath = path.resolve(sourceArg);
  const destPath = path.resolve(destArg);
  if (!fs.existsSync(sourcePath)) throw new Error(`Source database does not exist: ${sourcePath}`);
  if (sourcePath === destPath) throw new Error('Source and destination must differ');
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) fs.rmSync(destPath);

  const src = new Database(sourcePath, { readonly: true });
  if (mode === 'plain' || mode === 'rotated') applyEncryptionKey(src, key);
  const dst = new Database(destPath);
  if (mode === 'encrypted' || mode === 'rotated') applyEncryptionKey(dst, destKey);
  try {
    copyDatabase(src, dst);
  } finally {
    src.close();
    dst.close();
  }

  const check = new Database(destPath, { readonly: true });
  if (mode === 'encrypted' || mode === 'rotated') applyEncryptionKey(check, destKey);
  try {
    const integrity = check.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Converted database failed integrity check: ${String(integrity)}`);
    const users = check.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    const events = check.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number };
    console.log(
      `Converted ${sourcePath} -> ${destPath} (${mode}); integrity ok, ${users.count} user(s), ${events.count} event(s)`,
    );
  } finally {
    check.close();
  }
}

main().catch((error) => {
  console.error('Rekey failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
