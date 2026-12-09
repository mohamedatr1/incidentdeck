import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { loadConfig } from '../server/src/config';
import { applyEncryptionKey } from '../server/src/db/index';
import { decryptBuffer, encryptBuffer, parseEncryptionKey } from '../server/src/services/cryptoKey';

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function main(): Promise<void> {
  const config = loadConfig();
  const encrypt = process.argv.includes('--encrypt');
  const encryptionKey = encrypt ? parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY) : null;
  if (encrypt && !encryptionKey) {
    throw new Error('--encrypt requires BACKUP_ENCRYPTION_KEY (32-byte hex or base64)');
  }
  const source = path.resolve(config.databasePath);
  if (!fs.existsSync(source)) {
    throw new Error(`Database does not exist: ${source}`);
  }
  const destination = path.resolve(
    process.argv[2] && !process.argv[2].startsWith('--')
      ? process.argv[2]
      : path.join('backups', `incidentdeck-${timestamp()}.db`),
  );
  fs.mkdirSync(path.dirname(destination), { recursive: true });

  const db = new Database(source, { readonly: true });
  applyEncryptionKey(db, config.databaseEncryptionKey);
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }

  const check = new Database(destination, { readonly: true });
  try {
    const integrity = check.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Backup integrity check failed: ${String(integrity)}`);
  } finally {
    check.close();
  }
  if (encrypt && encryptionKey) {
    const encrypted = encryptBuffer(encryptionKey, fs.readFileSync(destination));
    const encryptedPath = `${destination}.enc`;
    fs.writeFileSync(encryptedPath, encrypted);
    fs.rmSync(destination);
    console.log(`Encrypted backup written to ${encryptedPath}`);
    console.log('Restore with `npm run restore -- <file.enc> --yes` (BACKUP_ENCRYPTION_KEY must match).');
    return;
  }
  console.log(`Backup written to ${destination}`);
  console.log('Stop the server and use `npm run restore -- <backup> --yes` to restore.');
}

main().catch((error) => {
  console.error('Backup failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
