import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { loadConfig } from '../server/src/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { seedDatabase } from '../server/src/db/seed';

function generateSecret(bytes = 18): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function serializeEnv(values: Record<string, string>): string {
  return `${Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n`;
}

function ensureEnvFile(): Record<string, string> {
  const envPath = path.resolve('.env');
  const example = dotenv.parse(fs.readFileSync(path.resolve('.env.example')));
  const existing = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath)) : {};
  const values: Record<string, string> = { ...example, ...existing };
  const generated: string[] = [];

  if (!values.SEED_ADMIN_PASSWORD) {
    values.SEED_ADMIN_PASSWORD = generateSecret();
    generated.push('SEED_ADMIN_PASSWORD');
  }
  if (!values.SEED_RESPONDER_PASSWORD) {
    values.SEED_RESPONDER_PASSWORD = generateSecret();
    generated.push('SEED_RESPONDER_PASSWORD');
  }
  if (!values.SEED_API_KEY) {
    values.SEED_API_KEY = `idk_${crypto.randomBytes(24).toString('base64url')}`;
    generated.push('SEED_API_KEY');
  }

  fs.writeFileSync(envPath, serializeEnv(values), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // Windows may not honor POSIX modes; .env is git-ignored regardless.
  }
  console.log(
    existing && Object.keys(existing).length
      ? `Updated ${envPath}${generated.length ? ` (generated ${generated.join(', ')})` : ''}`
      : `Created ${envPath}`,
  );
  for (const [key, value] of Object.entries(values)) {
    if (!(key in process.env)) process.env[key] = value;
  }
  return values;
}

async function main(): Promise<void> {
  const env = ensureEnvFile();
  const config = loadConfig();
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  try {
    const result = await seedDatabase(db, config, {
      adminEmail: env.SEED_ADMIN_EMAIL || 'admin@incidentdeck.local',
      adminPassword: env.SEED_ADMIN_PASSWORD,
      responderEmail: env.SEED_RESPONDER_EMAIL || 'responder@incidentdeck.local',
      responderPassword: env.SEED_RESPONDER_PASSWORD,
      apiKey: env.SEED_API_KEY,
      demo: env.SEED_DEMO_DATA !== 'false',
    });

    const admin = result.users.find((user) => user.role === 'admin');
    const responder = result.users.find((user) => user.role === 'responder');
    console.log('\nIncidentDeck local setup complete.');
    console.log(`  database : ${config.databasePath}`);
    console.log(`  admin    : ${admin?.email ?? env.SEED_ADMIN_EMAIL}`);
    console.log(`  password : ${env.SEED_ADMIN_PASSWORD}`);
    if (responder) {
      console.log(`  responder: ${responder.email}`);
      console.log(`  password : ${env.SEED_RESPONDER_PASSWORD}`);
    }
    console.log(`  API key  : ${env.SEED_API_KEY}`);
    console.log('\nNext:');
    console.log('  1. npm run dev');
    console.log('  2. Open http://localhost:5173');
    console.log('\nCredentials are stored in .env (git-ignored). Rotate the API key from Settings.');
  } finally {
    closeDatabase(db);
  }
}

main().catch((error) => {
  console.error('Setup failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
