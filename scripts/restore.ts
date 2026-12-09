import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { loadConfig } from '../server/src/config';
import { applyEncryptionKey } from '../server/src/db/index';
import { decryptBuffer, parseEncryptionKey } from '../server/src/services/cryptoKey';

let decryptedTemp: string | null = null;

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function main(): Promise<void> {
  const sourceArg = process.argv[2];
  const confirmed = process.argv.includes('--yes');
  if (!sourceArg) {
    console.error('Usage: npm run restore -- <backup-file> --yes');
    process.exit(1);
  }
  const config = loadConfig();
  const target = path.resolve(config.databasePath);
  let source = path.resolve(sourceArg);
  if (!fs.existsSync(source)) throw new Error(`Backup not found: ${source}`);
  if (source.endsWith('.enc') || process.argv.includes('--decrypt')) {
    const key = parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
    if (!key) throw new Error('Encrypted backup requires BACKUP_ENCRYPTION_KEY (32-byte hex or base64)');
    decryptedTemp = `${source}.decrypted-${process.pid}.db`;
    fs.writeFileSync(decryptedTemp, decryptBuffer(key, fs.readFileSync(source)));
    source = decryptedTemp;
  }
  if (source === target) throw new Error('Source and target database are the same file');
  if (!confirmed) {
    console.error('Restore is destructive. Stop the server, then re-run with --yes.');
    console.error(`  source: ${source}`);
    console.error(`  target: ${target}`);
    process.exit(1);
  }
  console.error('WARNING: restoring replaces the current IncidentDeck database.');
  console.error('Ensure the IncidentDeck server is stopped before continuing.');

  const verifyIntegrity = (file: string, key: string | null): string => {
    const conn = new Database(file, { readonly: true });
    try {
      applyEncryptionKey(conn, key);
      return String(conn.pragma('integrity_check', { simple: true }));
    } finally {
      conn.close();
    }
  };
  let sourceIntegrity = '';
  try {
    sourceIntegrity = verifyIntegrity(source, null);
  } catch {
    if (!config.databaseEncryptionKey) throw new Error('Backup failed integrity check: file is not a readable database');
    sourceIntegrity = verifyIntegrity(source, config.databaseEncryptionKey);
  }
  if (sourceIntegrity !== 'ok') throw new Error(`Backup failed integrity check: ${sourceIntegrity}`);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) {
    const safety = path.resolve('backups', `pre-restore-${timestamp()}.db`);
    fs.mkdirSync(path.dirname(safety), { recursive: true });
    // Use SQLite's backup API rather than a plain file copy so committed frames
    // still present in the WAL are included in the safety snapshot.
    const safeDb = new Database(target);
    applyEncryptionKey(safeDb, config.databaseEncryptionKey);
    try {
      await safeDb.backup(safety);
    } finally {
      safeDb.close();
    }
    console.log(`Current database backed up to ${safety}`);
  }

  const temp = `${target}.restore-${process.pid}`;
  fs.copyFileSync(source, temp);
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${target}${suffix}`;
    if (fs.existsSync(file)) fs.rmSync(file);
  }
  fs.renameSync(temp, target);

  const check = new Database(target, { readonly: true });
  applyEncryptionKey(check, config.databaseEncryptionKey);
  try {
    const integrity = check.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Restored database failed integrity check: ${String(integrity)}`);
    const count = check
      .prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'")
      .get() as { count: number };
    console.log(`Restore complete: ${target} (${count.count} tables)`);
    if (decryptedTemp) {
      fs.rmSync(decryptedTemp, { force: true });
      decryptedTemp = null;
    }
  } finally {
    check.close();
  }
}

main().catch((error) => {
  console.error('Restore failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
