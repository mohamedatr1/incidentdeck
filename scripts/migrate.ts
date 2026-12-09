import 'dotenv/config';
import { loadConfig } from '../server/src/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { appliedMigrations, migrate } from '../server/src/db/migrate';

const config = loadConfig();
const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
try {
  const applied = migrate(db);
  if (applied.length === 0) {
    console.log(`Database is up to date (${appliedMigrations(db).length} migrations, ${config.databasePath})`);
  } else {
    for (const migration of applied) {
      console.log(`Applied ${migration.name}`);
    }
    console.log(`Applied ${applied.length} migration(s) to ${config.databasePath}`);
  }
} finally {
  closeDatabase(db);
}
