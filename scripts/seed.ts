import 'dotenv/config';
import crypto from 'node:crypto';
import { loadConfig } from '../server/src/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { seedDatabase } from '../server/src/db/seed';

async function main(): Promise<void> {
  const config = loadConfig();
  const adminPassword =
    process.env.SEED_ADMIN_PASSWORD || crypto.randomBytes(18).toString('base64url');
  const responderPassword =
    process.env.SEED_RESPONDER_PASSWORD || crypto.randomBytes(18).toString('base64url');
  const apiKey = process.env.SEED_API_KEY || `idk_${crypto.randomBytes(24).toString('base64url')}`;
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  try {
    const result = await seedDatabase(db, config, {
      adminEmail: process.env.SEED_ADMIN_EMAIL || 'admin@incidentdeck.local',
      adminPassword,
      responderEmail: process.env.SEED_RESPONDER_EMAIL || 'responder@incidentdeck.local',
      responderPassword,
      apiKey,
      demo: process.env.SEED_DEMO_DATA !== 'false',
    });

    console.log('IncidentDeck seed complete');
    console.log(`  database: ${config.databasePath}`);
    if (result.migrated.length) console.log(`  migrations applied: ${result.migrated.join(', ')}`);
    for (const user of result.users) {
      console.log(`  user: ${user.email} (${user.role}, ${user.created ? 'created' : 'existing'})`);
      if (user.created) console.log(`    password: ${user.password}`);
    }
    if (result.apiKey) {
      console.log(`  ingestion API key created: ${result.apiKey}`);
    } else if (apiKey) {
      console.log('  ingestion API key already present (value unchanged)');
    }
    if (result.demoSeeded) {
      console.log(`  demo data: ${result.demoIncidents} incidents seeded`);
    }
    console.log('\nStore the API key in .env or your secret manager. It is hashed in the database.');
  } finally {
    closeDatabase(db);
  }
}

main().catch((error) => {
  console.error('Seed failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
