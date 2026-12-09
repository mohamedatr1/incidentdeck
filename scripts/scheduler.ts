import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { loadConfig } from '../server/src/config';
import { applyEncryptionKey, closeDatabase, openDatabase } from '../server/src/db';
import { pruneUnlinkedEvents } from '../server/src/services/retention';

/**
 * Long-running scheduler: periodic integrity-checked backups plus
 * retention pruning of unlinked events.
 *
 *   npm run scheduler                      (interval from BACKUP_INTERVAL_HOURS, default 24)
 *   npx tsx scripts/scheduler.ts --once    (single cycle, then exit)
 *
 * Environment: BACKUP_INTERVAL_HOURS (default 24), RETENTION_DAYS (default 90).
 * For systemd, run this under a service with Restart=on-failure, or use a
 * timer unit that invokes `--once` on a schedule. Backups land in ./backups;
 * rotation/retention of backup files themselves remains operator-owned.
 */
function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function runCycle(): Promise<void> {
  const config = loadConfig();
  const source = path.resolve(config.databasePath);
  if (!fs.existsSync(source)) throw new Error(`Database does not exist: ${source}`);

  const retentionDays = Number(process.env.RETENTION_DAYS ?? 90);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error('RETENTION_DAYS must be an integer between 1 and 3650');
  }

  const destination = path.resolve('backups', `incidentdeck-${timestamp()}.db`);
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
  console.log(`[scheduler] backup written to ${destination}`);

  const retentionCount = Number(process.env.BACKUP_RETENTION_COUNT ?? 30);
  if (Number.isInteger(retentionCount) && retentionCount > 0) {
    const backupsDir = path.dirname(destination);
    const files = fs
      .readdirSync(backupsDir)
      .filter((name) => /^incidentdeck-.*\.db$/.test(name))
      .map((name) => ({ name, path: path.join(backupsDir, name), mtime: fs.statSync(path.join(backupsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const excess = files.slice(retentionCount);
    for (const file of excess) fs.rmSync(file.path, { force: true });
    if (excess.length > 0) {
      console.log(`[scheduler] rotated out ${excess.length} old backup(s), keeping ${retentionCount}`);
    }
  }

  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const live = openDatabase(config.databasePath, config.databaseEncryptionKey);
  try {
    const result = pruneUnlinkedEvents(live, cutoff, true);
    console.log(`[scheduler] pruned ${result.deleted} unlinked event(s) older than ${retentionDays} day(s)`);
  } finally {
    closeDatabase(live);
  }
}

async function main(): Promise<void> {
  const once = process.argv.includes('--once');
  await runCycle();
  if (once) return;

  const intervalHours = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24);
  if (!Number.isFinite(intervalHours) || intervalHours <= 0 || intervalHours > 8760) {
    throw new Error('BACKUP_INTERVAL_HOURS must be a number in (0, 8760]');
  }
  const intervalMs = Math.round(intervalHours * 3_600_000);
  console.log(`[scheduler] next cycle in ${intervalHours}h (Ctrl+C to stop)`);
  const timer = setInterval(() => {
    runCycle().catch((error) => {
      console.error('[scheduler] cycle failed:', error instanceof Error ? error.message : error);
    });
  }, intervalMs);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(() => undefined); // park; timers/signals drive the lifecycle
}

main().catch((error) => {
  console.error('Scheduler failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
