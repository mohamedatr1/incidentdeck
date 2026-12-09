/**
 * Browser end-to-end scenario against the production build.
 *
 *   npm run build
 *   npm run test:ui
 *   npm run test:ui -- --screenshots          (writes docs/screenshots/)
 *   npm run test:ui -- --visual               (compare against committed baselines)
 *   npm run test:ui -- --visual --update-visual  (regenerate baselines)
 *   UI_E2E_BROWSER=/path/to/chromium npm run test:ui
 *
 * Starts the compiled static build on a temporary database (demo seed),
 * then drives a real Chromium-family browser (system Edge/Chrome when
 * present, otherwise Playwright's bundled Chromium) through sign-in,
 * the incident lifecycle in the UI, every section, keyboard search,
 * sign-out, and a mobile-viewport pass. Fails on any console/page error.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { loadConfig } from '../server/src/config';
import { closeDatabase, openDatabase } from '../server/src/db';
import { seedDatabase } from '../server/src/db/seed';
import { generateTotp } from '../server/src/services/totp';

const ADMIN_EMAIL = 'ui-admin@incidentdeck.local';
const ADMIN_PASSWORD = `UI-admin-${crypto.randomBytes(9).toString('base64url')}`;
const RESPONDER_EMAIL = 'ui-responder@incidentdeck.local';
const RESPONDER_PASSWORD = `UI-responder-${crypto.randomBytes(9).toString('base64url')}`;
const API_KEY = `idk_${crypto.randomBytes(24).toString('base64url')}`;

const updateVisual = process.argv.includes('--update-visual');
const visual = updateVisual || process.argv.includes('--visual') || process.env.UI_E2E_VISUAL === '1';
const visualBaselinesDir = path.resolve('docs', 'screenshots', 'baselines');
const screenshotArg = process.argv.find((arg) => arg.startsWith('--screenshots'));
const screenshotsDir = screenshotArg
  ? path.resolve(
      process.env.UI_E2E_SCREENSHOTS ??
        (screenshotArg.includes('=') ? screenshotArg.split('=')[1]! : path.join('docs', 'screenshots')),
    )
  : null;

let currentAdminPassword = ADMIN_PASSWORD;

const results: string[] = [];
const consoleErrors: string[] = [];

function pass(message: string): void {
  results.push(message);
  console.log(`  PASS  ${message}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForHealth(baseUrl: string, timeoutMs = 25_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Server did not become healthy within 25 seconds');
}

function startServer(env: NodeJS.ProcessEnv, logFile: string): ChildProcess {
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  const child = spawn(process.execPath, [path.resolve('node_modules/tsx/dist/cli.mjs'), path.resolve('server/src/server.ts')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout!.pipe(logStream);
  child.stderr!.pipe(logStream);
  return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit').then(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([once(child, 'exit').then(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  }
}

function browserCandidates(): string[] {
  const fromEnv = process.env.UI_E2E_BROWSER ?? process.env.CHROMIUM_PATH;
  const candidates: string[] = fromEnv ? [fromEnv] : [];
  if (process.platform === 'win32') {
    const roots = [
      process.env['ProgramFiles(x86)'],
      process.env.ProgramFiles,
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft') : undefined,
    ].filter(Boolean) as string[];
    for (const root of roots) {
      candidates.push(
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      );
      const edgeCore = path.join(root, 'Microsoft', 'EdgeCore');
      if (fs.existsSync(edgeCore)) {
        for (const version of fs.readdirSync(edgeCore).sort().reverse()) {
          candidates.push(path.join(edgeCore, version, 'msedge.exe'));
        }
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  }
  return candidates;
}

async function launchBrowser(): Promise<Browser> {
  const executablePath = browserCandidates().find((candidate) => fs.existsSync(candidate));
  const options = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  if (executablePath) {
    pass(`Browser: ${path.basename(executablePath)} (${executablePath.length > 60 ? '…' : ''}${path.basename(path.dirname(executablePath))})`);
    return chromium.launch({ ...options, executablePath });
  }
  pass('Browser: Playwright bundled Chromium');
  return chromium.launch(options);
}

function watch(page: Page, label: string): void {
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // The session probe GET /api/auth/me legitimately answers 401 while signed out.
    const url = message.location().url ?? '';
    if (url.includes('/api/auth/me') || message.text().includes('401')) return;
    consoleErrors.push(`${label}: ${message.text()}`);
  });
  page.on('pageerror', (error) => consoleErrors.push(`${label}: ${error.message}`));
}

async function shot(page: Page, name: string): Promise<void> {
  if (!screenshotsDir) return;
  fs.mkdirSync(screenshotsDir, { recursive: true });
  await page.screenshot({ path: path.join(screenshotsDir, name), fullPage: false });
  console.log(`  SHOT  ${name}`);
}

/**
 * Smoke-level visual regression: compares the current viewport against a
 * committed baseline (docs/screenshots/baselines). Dynamic timestamps are
 * tolerated via the pixel threshold + a 2% differing-pixel budget — this
 * catches theme/layout breakage, not single-glyph clock changes.
 * Regenerate with: npm run test:ui -- --visual --update-visual
 */
async function visualCheck(page: Page, name: string): Promise<void> {
  if (!visual) return;
  const baselinePath = path.join(visualBaselinesDir, name);
  const actual = await page.screenshot({ fullPage: false });
  if (updateVisual) {
    fs.mkdirSync(visualBaselinesDir, { recursive: true });
    fs.writeFileSync(baselinePath, actual);
    pass(`Visual baseline written: ${name}`);
    return;
  }
  assert(fs.existsSync(baselinePath), `visual baseline missing for ${name} — run with --update-visual`);
  const expected = PNG.sync.read(fs.readFileSync(baselinePath));
  const actualPng = PNG.sync.read(actual);
  assert(
    expected.width === actualPng.width && expected.height === actualPng.height,
    `visual size mismatch for ${name}: ${actualPng.width}x${actualPng.height} vs baseline ${expected.width}x${expected.height}`,
  );
  const diff = new PNG({ width: expected.width, height: expected.height });
  const differing = pixelmatch(expected.data, actualPng.data, diff.data, expected.width, expected.height, {
    threshold: 0.12,
    includeAA: false,
  });
  const ratio = differing / (expected.width * expected.height);
  assert(ratio <= 0.02, `visual regression in ${name}: ${(ratio * 100).toFixed(2)}% of pixels differ (budget 2%)`);
  pass(`Visual baseline matches: ${name} (${(ratio * 100).toFixed(2)}% pixels differ)`);
}

async function capture(page: Page, name: string): Promise<void> {
  await shot(page, name);
  await visualCheck(page, name);
}

async function signIn(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Work email').fill(ADMIN_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(currentAdminPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'System overview' }).waitFor({ timeout: 15_000 });
}

async function main(): Promise<void> {
  assert(fs.existsSync(path.resolve('web/dist/index.html')), 'web/dist missing — run `npm run build` before test:ui');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'incidentdeck-ui-e2e-'));
  const databasePath = path.join(directory, 'ui-e2e.db');
  const logFile = path.join(directory, 'server.log');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_PATH: databasePath,
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
    RULE_EVAL_INTERVAL_MS: '1000',
    INGEST_RATE_LIMIT: '5000',
    LOGIN_RATE_LIMIT: '100',
    SESSION_TTL_HOURS: '12',
    COOKIE_SECURE: 'false',
    JSON_LIMIT_KB: '64',
    SERVE_STATIC: 'true',
    AUTO_MIGRATE: 'true',
    MFA_ENCRYPTION_KEY: 'ab'.repeat(32),
    WEB_DIST_PATH: path.resolve('web/dist'),
  };

  console.log(`IncidentDeck UI E2E · port=${port}`);
  const config = loadConfig(env);
  const db = openDatabase(config.databasePath, config.databaseEncryptionKey);
  const seeded = await seedDatabase(db, config, {
    adminEmail: ADMIN_EMAIL,
    adminPassword: ADMIN_PASSWORD,
    responderEmail: RESPONDER_EMAIL,
    responderPassword: RESPONDER_PASSWORD,
    apiKey: API_KEY,
    demo: true,
  });
  closeDatabase(db);
  pass(`Seeded demo database (${seeded.demoIncidents} incidents)`);

  let child: ChildProcess | null = null;
  let browser: Browser | null = null;
  try {
    child = startServer(env, logFile);
    await waitForHealth(baseUrl);
    pass('Production build server healthy');

    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    watch(page, 'desktop');

    // --- login, including a rejected attempt ---
    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /Calm operations/ }).waitFor();
    await page.getByRole('heading', { name: 'Sign in to IncidentDeck' }).waitFor();
    pass('Login page renders pitch and form');
    await capture(page, 'login.png');

    await page.getByLabel('Work email').fill(ADMIN_EMAIL);
    await page.getByLabel('Password', { exact: true }).fill('definitely-wrong');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('alert').waitFor({ timeout: 10_000 });
    assert(page.url().includes('/login'), 'wrong credentials left the login page');
    pass('Wrong password rejected with an alert, stays on login');

    await page.getByLabel('Password', { exact: true }).fill(currentAdminPassword);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'System overview' }).waitFor({ timeout: 15_000 });
    await page.getByText('Active incidents').waitFor();
    pass('Sign-in reaches the overview with live metrics');
    await capture(page, 'overview.png');

    // --- global search (keyboard shortcut + submit) ---
    await page.keyboard.press('/');
    await page.getByPlaceholder('Search incidents').fill('payments');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/incidents\?q=payments/);
    await page.getByRole('heading', { name: 'Incident queue' }).waitFor();
    pass('Global search routes to filtered incident queue');

    // --- incident lifecycle entirely in the UI ---
    const paymentsLink = page.locator('a[href^="/incidents/"]').filter({ hasText: 'payments-worker' }).first();
    await paymentsLink.waitFor({ timeout: 15_000 });
    await paymentsLink.click();
    await page.getByRole('heading', { name: /Payments warning pressure|payment/i }).waitFor({ timeout: 15_000 }).catch(async () => {
      // Title wording is rule-derived; the facts panel is the stable landmark.
      await page.getByText('Detection provenance').waitFor();
    });
    pass('Open incident detail from the queue');
    await capture(page, 'incident-detail.png');

    await page.getByRole('button', { name: /^Acknowledge/ }).first().click();
    await page.getByText('Acknowledged', { exact: true }).first().waitFor({ timeout: 15_000 });
    pass('Acknowledged from the UI');

    const noteText = 'UI E2E: capture retries confirmed against provider dashboard.';
    await page.getByLabel('Response note').fill(noteText);
    await page.getByRole('button', { name: 'Add note' }).click();
    await page.getByText(noteText).waitFor({ timeout: 15_000 });
    pass('Response note posted to the timeline');

    await page.getByRole('button', { name: 'Resolve incident' }).first().click();
    await page.locator('.modal-panel').getByLabel('Resolution summary').fill('UI E2E resolution: retry storm cleared after queue drain; verified three clean capture batches.');
    await page.locator('.modal-panel').getByRole('button', { name: 'Resolve', exact: true }).click();
    await page.locator('.modal-panel').waitFor({ state: 'hidden', timeout: 15_000 });
    await page.getByText('retry storm cleared').first().waitFor({ timeout: 15_000 });
    pass('Resolved via modal; summary is on the record');

    // --- every section renders ---
    for (const [route, heading] of [
      ['/events', 'Event explorer'],
      ['/rules', 'Alert rules'],
      ['/services', 'Services'],
      ['/audit', 'Audit history'],
      ['/settings', 'Settings'],
    ] as const) {
      await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: heading }).waitFor({ timeout: 15_000 });
      pass(`Section renders: ${heading}`);

      if (route === '/events') {
        await page.locator('.clickable-row').first().click();
        const drawer = page.getByRole('dialog', { name: 'Event detail' });
        await drawer.waitFor({ timeout: 10_000 });
        assert((await drawer.getByText('Message').count()) > 0, 'event drawer missing message section');
        await page.waitForTimeout(400); // let the drawer slide-in settle
        await capture(page, 'event-drawer.png');
        await page.getByRole('button', { name: 'Close event detail' }).click();
        await drawer.waitFor({ state: 'hidden' });
        pass('Event drawer opens with the full record and closes');
      }

      if (route === '/rules') {
        await capture(page, 'rules.png');
        await page.getByRole('button', { name: 'Test rule' }).first().click();
        const modal = page.locator('.modal-panel');
        await modal.getByRole('heading', { name: 'Rule test' }).waitFor({ timeout: 15_000 });
        await modal.getByRole('button', { name: 'Close' }).first().click().catch(async () => {
          await page.keyboard.press('Escape');
        });
        await modal.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined);
        pass('Rule dry-run test modal opens');

        // Archive the first rule, then restore it from the Archived filter.
        const firstRow = page.locator('.rules-table tbody tr').first();
        const ruleName = ((await firstRow.locator('strong').first().innerText()) ?? '').trim();
        await page.getByRole('button', { name: 'Delete rule' }).first().click();
        await page.locator('.modal-panel').getByRole('button', { name: 'Archive rule' }).click();
        await page.waitForFunction(
          (name) => !document.querySelector('.rules-table')?.textContent?.includes(name),
          ruleName,
          { timeout: 15_000 },
        );
        await page.getByLabel('Filter by state').selectOption('archived');
        await page.getByRole('button', { name: 'Restore' }).waitFor({ timeout: 15_000 });
        await page.getByRole('button', { name: 'Restore' }).click();
        await page.waitForFunction(
          (name) => !document.querySelector('.rules-table')?.textContent?.includes(name),
          ruleName,
          { timeout: 15_000 },
        );
        pass('Rule archived via UI and restored from the Archived filter');
      }

      if (route === '/settings') {
        await capture(page, 'settings.png');

        // Create an ingestion key in the UI, prove it authenticates, revoke it.
        const keyName = 'UI E2E probe key';
        await page.getByRole('button', { name: 'Create key' }).first().click();
        const keyModal = page.locator('.modal-panel');
        await keyModal.getByLabel('Key name').fill(keyName);
        await keyModal.getByRole('button', { name: 'Create key' }).click();
        await page.getByRole('heading', { name: 'Ingestion key created' }).waitFor({ timeout: 15_000 });
        const createdKey = (await page.locator('.key-value').innerText()).trim();
        assert(createdKey.startsWith('idk_'), 'created key does not look like an ingestion key');
        await page.locator('.modal-panel').getByRole('button', { name: 'Done' }).click();
        pass('API key created via UI (shown once, starts with idk_)');

        const probeBody = (id: string) =>
          JSON.stringify({
            service: 'checkout-api',
            eventType: 'ui.e2e.probe',
            severity: 'info',
            message: 'UI E2E probe event sent with the UI-created key',
            idempotencyKey: id,
            metadata: { source: 'ui-e2e' },
          });
        const probe = await fetch(`${baseUrl}/api/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': createdKey },
          body: probeBody(`ui-e2e-probe-${crypto.randomUUID()}`),
        });
        assert(probe.status === 201, `created key failed to ingest (HTTP ${probe.status})`);
        pass('UI-created API key authenticates against the ingestion API');

        const keyRow = page.locator('tr').filter({ hasText: keyName });
        await keyRow.getByRole('button', { name: 'Revoke' }).waitFor({ timeout: 15_000 });
        await keyRow.getByRole('button', { name: 'Revoke' }).click();
        await page.locator('.modal-panel').getByRole('button', { name: 'Revoke key' }).click();
        await keyRow.getByText('Revoked').waitFor({ timeout: 15_000 });
        const revokedProbe = await fetch(`${baseUrl}/api/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': createdKey },
          body: probeBody(`ui-e2e-probe-revoked-${crypto.randomUUID()}`),
        });
        assert(revokedProbe.status === 401, `revoked key still authenticated (HTTP ${revokedProbe.status})`);
        pass('API key revoked via UI; key no longer authenticates');

        // Add a team member via UI.
        const memberEmail = `ui-member-${crypto.randomBytes(4).toString('hex')}@incidentdeck.local`;
        await page.getByRole('button', { name: 'Add member' }).click();
        const memberModal = page.locator('.modal-panel');
        await memberModal.getByLabel('Full name').fill('UI Test Member');
        await memberModal.getByLabel('Email').fill(memberEmail);
        await memberModal.getByLabel('Role').selectOption('viewer');
        const memberPassword = `UI-member-${crypto.randomBytes(9).toString('base64url')}`;
        await memberModal.getByLabel('Initial password').fill(memberPassword);
        await memberModal.getByRole('button', { name: 'Create member' }).click();
        await memberModal.waitFor({ state: 'hidden', timeout: 15_000 });
        await page.getByText(memberEmail).waitFor({ timeout: 15_000 });
        pass('Team member created via UI appears in the directory');

        const memberRow = page.locator('tr').filter({ hasText: memberEmail });
        await memberRow.getByRole('button', { name: 'Disable' }).click();
        await memberRow.getByText('Disabled').waitFor({ timeout: 15_000 });
        const blockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: memberEmail, password: memberPassword }),
        });
        assert(blockedLogin.status === 401, `disabled member could still log in (HTTP ${blockedLogin.status})`);
        await memberRow.getByRole('button', { name: 'Enable' }).click();
        await memberRow.getByRole('button', { name: 'Disable' }).waitFor({ timeout: 15_000 });
        pass('Team member disabled via UI (login blocked) and re-enabled');

        // Rotate the admin password via UI (later sign-ins use the new one).
        currentAdminPassword = `UI-admin-rotated-${crypto.randomBytes(9).toString('base64url')}`;
        await page.getByRole('button', { name: 'Change my password' }).click();
        const passwordModal = page.locator('.modal-panel');
        await passwordModal.getByLabel('Current password').fill(ADMIN_PASSWORD);
        await passwordModal.getByLabel('New password', { exact: true }).fill(currentAdminPassword);
        await passwordModal.getByLabel('Confirm new password').fill(currentAdminPassword);
        await passwordModal.getByRole('button', { name: 'Change password' }).click();
        await passwordModal.waitFor({ state: 'hidden', timeout: 15_000 });
        pass('Password changed via UI');
      }
      if (route === '/services') await capture(page, 'services.png');
    }

    await page.goto(`${baseUrl}/incidents`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Incident queue' }).waitFor();
    await capture(page, 'incidents.png');
    pass('Incident queue renders with seeded incidents');

    // --- sign out returns to login and guards the app ---
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/login/);
    await page.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login/);
    pass('Sign-out works; protected route redirects to login');

    // The rotated password from Settings must sign in. Login returns to the
    // originally requested route (/settings), so assert that heading.
    await page.getByLabel('Work email').fill(ADMIN_EMAIL);
    await page.getByLabel('Password', { exact: true }).fill(currentAdminPassword);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 15_000 });
    pass('Rotated password signs in after change');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/login/);

    await page.goto(`${baseUrl}/status`, { waitUntil: 'domcontentloaded' });
    await page.getByText('IncidentDeck status').waitFor({ timeout: 15_000 });
    await page.getByText(/operational|Active incidents in progress/).first().waitFor({ timeout: 15_000 });
    pass('Public status page renders without authentication');
    await context.close();

    // --- mobile viewport ---
    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobilePage = await mobile.newPage();
    watch(mobilePage, 'mobile');
    await signIn(mobilePage, baseUrl);
    const overflow = await mobilePage.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert(overflow <= 1, `mobile overview overflows horizontally by ${overflow}px`);
    pass('Mobile overview: signed in, no horizontal overflow');
    await shot(mobilePage, 'overview-mobile.png');
    await mobile.close();

    // --- MFA: enrol, sign in with a code, then disable ---
    const mfaContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const mfaPage = await mfaContext.newPage();
    watch(mfaPage, 'mfa');
    await signIn(mfaPage, baseUrl);
    await mfaPage.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await mfaPage.getByRole('button', { name: 'Start MFA setup' }).click();
    const mfaSecret = ((await mfaPage.locator('.mfa-secret').innerText()) ?? '').trim();
    assert(/^[A-Z2-7]+$/.test(mfaSecret), 'MFA secret was not displayed during setup');
    await mfaPage.getByLabel('Confirmation code').fill(generateTotp(mfaSecret, Date.now()));
    await mfaPage.getByRole('button', { name: 'Confirm setup' }).click();
    await mfaPage.getByText('MFA is enabled for your account').waitFor({ timeout: 15_000 });
    const backupCode = ((await mfaPage.locator('.backup-code').first().innerText()) ?? '').trim();
    assert(backupCode.includes('-'), 'backup codes were not displayed after MFA enrolment');
    pass('MFA enabled via Settings with authenticator confirmation');

    await mfaPage.getByRole('button', { name: 'Sign out' }).click();
    await mfaPage.waitForURL(/\/login/);
    await mfaPage.getByLabel('Work email').fill(ADMIN_EMAIL);
    await mfaPage.getByLabel('Password', { exact: true }).fill(currentAdminPassword);
    await mfaPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await mfaPage.getByLabel('Authenticator code').waitFor({ timeout: 15_000 });
    // Sign in with a one-time backup code instead of the authenticator code.
    await mfaPage.getByLabel('Authenticator code').fill(backupCode);
    await mfaPage.getByRole('button', { name: 'Verify code' }).click();
    // Login returns to the originally requested route (/settings).
    await mfaPage.getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 15_000 });
    pass('MFA sign-in: password then backup code reaches the app');

    await mfaPage.getByRole('button', { name: 'Regenerate backup codes' }).click();
    const rotatedCode = ((await mfaPage.locator('.backup-code').first().innerText()) ?? '').trim();
    assert(rotatedCode && rotatedCode !== backupCode, 'backup codes did not rotate on regenerate');
    pass('Backup codes regenerated via Settings');

    await mfaPage.goto(`${baseUrl}/settings`, { waitUntil: 'domcontentloaded' });
    await mfaPage.getByLabel('Password to disable MFA').fill(currentAdminPassword);
    await mfaPage.getByRole('button', { name: 'Disable MFA' }).click();
    await mfaPage.getByRole('button', { name: 'Start MFA setup' }).waitFor({ timeout: 15_000 });
    pass('MFA disabled via Settings with password confirmation');
    await mfaContext.close();

    assert(
      consoleErrors.length === 0,
      `browser console/page errors:\n${consoleErrors.slice(0, 10).join('\n')}`,
    );
    pass('No console or page errors in either viewport');

    console.log(`\nUI E2E PASS — ${results.length} assertions passed.`);
    if (screenshotsDir) console.log(`Screenshots: ${screenshotsDir}`);
  } catch (error) {
    console.error('\nUI E2E FAILED');
    console.error(error instanceof Error ? error.message : error);
    if (consoleErrors.length) console.error(`\nConsole errors:\n${consoleErrors.slice(0, 10).join('\n')}`);
    if (fs.existsSync(logFile)) console.error(`\n--- server log tail ---\n${fs.readFileSync(logFile, 'utf8').slice(-4000)}`);
    console.error(`Diagnostics retained at ${directory}`);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    await stopServer(child);
    if (process.exitCode !== 1) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // OS temp cleaner reclaims it.
      }
    }
  }
}

void main();
