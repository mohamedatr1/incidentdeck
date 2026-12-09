import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

export type Db = InstanceType<typeof Database>;

/**
 * Applies the SQLCipher key to an open connection. A 64-char hex value is
 * used as a raw key (`x'...'`); anything else is a passphrase. Must run
 * before any read/write on an encrypted database. No-op without a key,
 * in which case the file is a plain SQLite database.
 */
export function applyEncryptionKey(db: Db, key: string | null | undefined): void {
  if (!key) return;
  if (/^[0-9a-fA-F]{64}$/.test(key)) {
    db.pragma(`key = "x'${key}'"`);
  } else {
    db.pragma(`key = '${key.replace(/'/g, "''")}'`);
  }
}

/**
 * Opens a SQLite database with the durability and safety pragmas used by the
 * application. WAL mode allows concurrent readers while the background rule
 * evaluator writes. When an encryption key is configured the file is a
 * SQLCipher database; without one it is plain SQLite at rest.
 */
export function openDatabase(databasePath: string, encryptionKey?: string | null): Db {
  if (databasePath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }
  const key = encryptionKey !== undefined ? encryptionKey : process.env.DATABASE_ENCRYPTION_KEY || null;
  const db = new Database(databasePath);
  try {
    applyEncryptionKey(db, key);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    db.pragma('temp_store = MEMORY');
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
  return db;
}

export function closeDatabase(db: Db): void {
  if (db.open) db.close();
}
