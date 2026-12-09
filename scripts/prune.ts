import 'dotenv/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { loadConfig } from '../server/src/config';
import { pruneUnlinkedEvents } from '../server/src/services/retention';

/**
 * Retention prune for unlinked events.
 *
 *   npm run prune -- --days=90            (dry run: report only)
 *   npm run prune -- --days=90 --apply    (delete)
 *
 * Only events that are not linked to any incident are eligible; incident
 * evidence, activity and audit history are always retained. Stop the
 * server first, or accept brief write-lock contention from the separate
 * connection.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const daysArg = args.find((arg) => arg.startsWith('--days='));
  const apply = args.includes('--apply');
  const days = daysArg ? Number(daysArg.split('=')[1]) : Number.NaN;
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new Error('Usage: npm run prune -- --days=<1..3650> [--apply]');
  }
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const config = loadConfig();
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  try {
    const result = pruneUnlinkedEvents(db, cutoff.toISOString(), apply);
    console.log(
      `${apply ? 'Deleted' : 'Would delete'} ${result.deleted || result.matched} unlinked event(s) ` +
        `older than ${days} day(s) (before ${cutoff.toISOString()})` +
        (apply ? `. matched=${result.matched} deleted=${result.deleted}` : ' (dry run — pass --apply to delete)'),
    );
  } finally {
    closeDatabase(db);
  }
}

main().catch((error) => {
  console.error('Prune failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
