import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { closeDatabase, openDatabase } from '../src/db';
import { migrate } from '../src/db/migrate';
import { tenantDispatcher } from '../src/tenantDispatcher';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'incidentdeck-tenancy-'));
  dirs.push(dir);
  return dir;
}

function getWithHost(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/', headers: { host } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += String(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('encryption at rest and tenancy', () => {
  it('encrypts the database file with SQLCipher when a key is configured', () => {
    const dir = tempDir();
    const file = path.join(dir, 'enc.db');
    const db = openDatabase(file, 'correct horse battery staple');
    migrate(db);
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k', 'v', '2026-06-01T00:00:00.000Z')").run();
    closeDatabase(db);

    expect(fs.readFileSync(file).subarray(0, 15).toString('utf8')).not.toBe('SQLite format 3');

    const reopened = openDatabase(file, 'correct horse battery staple');
    const row = reopened.prepare("SELECT value FROM settings WHERE key = 'k'").get() as { value: string };
    expect(row.value).toBe('v');
    closeDatabase(reopened);

    expect(() => {
      const bad = openDatabase(file, 'wrong passphrase');
      try {
        bad.prepare("SELECT value FROM settings WHERE key = 'k'").all();
      } finally {
        bad.close();
      }
    }).toThrow();
  });

  it('keeps plain databases plain without a key', () => {
    const dir = tempDir();
    const file = path.join(dir, 'plain.db');
    const db = openDatabase(file, null);
    migrate(db);
    closeDatabase(db);
    expect(fs.readFileSync(file).subarray(0, 15).toString('utf8')).toBe('SQLite format 3');
  });

  it('routes by Host header to per-tenant apps with a fallback', async () => {
    const acme = express();
    acme.get('/', (_req, res) => res.send('acme-tenant'));
    const fallback = express();
    fallback.get('/', (_req, res) => res.send('default-tenant'));
    const server = http.createServer(
      tenantDispatcher([
        { host: 'acme.local', app: acme },
        { host: '*', app: fallback },
      ]),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      expect((await getWithHost(port, 'acme.local:4000')).body).toBe('acme-tenant');
      expect((await getWithHost(port, 'unknown.local')).body).toBe('default-tenant');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const strict = http.createServer(tenantDispatcher([{ host: 'acme.local', app: acme }]));
    await new Promise<void>((resolve) => strict.listen(0, '127.0.0.1', resolve));
    try {
      const port = (strict.address() as AddressInfo).port;
      const missing = await getWithHost(port, 'other.local');
      expect(missing.status).toBe(404);
      expect(missing.body).toContain('tenant_not_found');
    } finally {
      await new Promise<void>((resolve) => strict.close(() => resolve()));
    }
  });

  it('parses and validates TENANTS configuration', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_PATH: ':memory:',
      TENANTS: 'Acme.Local=./data/acme.db, globex.local=./data/globex.db',
    });
    expect(config.tenants.map((tenant) => tenant.host)).toEqual(['acme.local', 'globex.local']);
    expect(config.tenants[0]!.databasePath.endsWith('acme.db')).toBe(true);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', DATABASE_PATH: ':memory:', TENANTS: 'a.local=./x.db,a.local=./y.db' }),
    ).toThrow(/duplicate/i);
    expect(() =>
      loadConfig({ NODE_ENV: 'test', DATABASE_PATH: ':memory:', TENANTS: 'no-equals-sign' }),
    ).toThrow(/host=database-path/);
  });
});
