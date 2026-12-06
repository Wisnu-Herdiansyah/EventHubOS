/**
 * Load test against a local copy of EventHub (ADR-0079): a disposable PostgreSQL database with
 * every migration, the real API and worker in production mode, then the target load for
 * LOAD_DURATION_SECONDS (default 60):
 *
 *   - public event page reads   50 per second (people opening a popular event's page)
 *   - sign-ups                  500 per minute (registration opening for that event)
 *   - organizer reads           20 per second (200 active admin users, one request each 10 s)
 *
 * Each simulated person has their own address, signed the way the web apps sign it (ADR-0058),
 * so the per-visitor rate limits apply as in production. Prints a table, writes JSON to
 * LOAD_REPORT when set, and exits 1 when a budget is missed. LOAD_SCALE multiplies every rate.
 *
 *   TEST_DATABASE_ADMIN_URL=postgres://... node tests/load/run-local.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ROLE_NAMES, bootstrapDatabase, loadMigrations, migrate } from '@eventhub/db';
import {
  addFixtureMembership,
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
} from '@eventhub/db/testing';
import { VISITOR_ADDRESS_HEADER, signVisitorAddress } from '@eventhub/kernel/visitor-address';
import { breaches, formatReport, runLoad, type Scenario } from './load.ts';

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (!adminUrl) {
  process.stderr.write('TEST_DATABASE_ADMIN_URL is required (disposable PostgreSQL 16).\n');
  process.exit(2);
}
const durationSeconds = Number(process.env.LOAD_DURATION_SECONDS ?? 60);
const scale = Number(process.env.LOAD_SCALE ?? 1);
const ADMIN_USERS = 20;

/** The target load and its budgets (ADR-0079). */
export const TARGET = {
  publicPage: { ratePerSecond: 50, budgetP95Ms: 300 },
  signUp: { ratePerSecond: 500 / 60, budgetP95Ms: 800 },
  organizerReads: { ratePerSecond: 20, budgetP95Ms: 300 },
};

function withCredentials(user: string, password: string, database: string): string {
  const u = new URL(adminUrl!);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      srv.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

const children: ChildProcess[] = [];
function start(name: string, script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], {
    cwd: repoRoot,
    // Only what each process needs: no inherited secrets beyond PATH/HOME.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      NODE_ENV: 'production',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (c: Buffer) => process.stderr.write(`[${name}] ${c.toString()}`));
  children.push(child);
}

async function waitFor(url: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const database = `eventhub_load_${randomBytes(6).toString('hex')}`;
const mailDir = await mkdtemp(join(tmpdir(), 'eventhub-load-mail-'));
const visitorKey = randomBytes(32).toString('hex');
const randomIp = () =>
  `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${(randomBytes(1)[0]! % 250) + 1}`;
const visitor = (ip: string) => ({ [VISITOR_ADDRESS_HEADER]: signVisitorAddress(visitorKey, ip)! });

let exitCode = 1;
let created = false;
try {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(database)}`);
  created = true;
  await admin.end();
  const passwords = {
    migrator: randomBytes(24).toString('hex'),
    app: randomBytes(24).toString('hex'),
    worker: randomBytes(24).toString('hex'),
  };
  const u = new URL(adminUrl);
  const dbAdmin = new pg.Client({
    connectionString: withCredentials(u.username, decodeURIComponent(u.password), database),
  });
  await dbAdmin.connect();
  await bootstrapDatabase(dbAdmin, database, passwords);
  await dbAdmin.end();
  const migratorUrl = withCredentials(ROLE_NAMES.migrator, passwords.migrator, database);
  const migrator = new pg.Client({ connectionString: migratorUrl });
  await migrator.connect();
  await migrate(migrator, await loadMigrations());
  await migrator.end();

  const apiPort = await freePort();
  const api = `http://127.0.0.1:${apiPort}`;
  start('api', 'apps/api/src/main.ts', {
    EVENTHUB_ENV: 'ci',
    LOG_LEVEL: 'warn',
    HTTP_HOST: '127.0.0.1',
    HTTP_PORT: String(apiPort),
    DATABASE_APP_URL: withCredentials(ROLE_NAMES.app, passwords.app, database),
    TRUST_PROXY: 'false',
    VISITOR_ADDRESS_KEY: visitorKey,
    MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    PASSKEY_ORIGIN: 'http://localhost:3001',
    OBJECT_STORE: 'local_directory',
    OBJECT_STORE_DIR: mailDir,
    BREACHED_PASSWORD_CHECK: 'in_memory', // pragma: allowlist secret (a setting name)
  });
  // The worker sends each sign-up's confirmation email (to files), as in production.
  start('worker', 'apps/worker/src/main.ts', {
    EVENTHUB_ENV: 'ci',
    LOG_LEVEL: 'warn',
    DATABASE_WORKER_URL: withCredentials(ROLE_NAMES.worker, passwords.worker, database),
    EVENT_PUBLISHER: 'postgres_outbox',
    EMAIL_SENDER: 'local_file',
    EMAIL_LOCAL_DIR: mailDir,
    APP_BASE_URL: 'http://localhost:3001',
    EMAIL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    PUBLIC_SITE_URL: 'http://{handle}.localhost:3000',
    OBJECT_STORE: 'local_directory',
    OBJECT_STORE_DIR: mailDir,
  });
  await waitFor(`${api}/health/live`);

  // An organization with an owner, 20 admins, and one published event with a sign-up form.
  const fixtures = new pg.Pool({ connectionString: migratorUrl, max: 2 });
  const owner = await createFixtureUser(fixtures);
  const orgId = await createFixtureOrganization(fixtures, owner.id, 'Load Test Org');
  const eventId = await createFixtureEvent(fixtures, orgId, owner.id);
  const admins: Array<{ token: string; ip: string }> = [];
  for (let i = 0; i < ADMIN_USERS; i++) {
    const user = await createFixtureUser(fixtures);
    await addFixtureMembership(fixtures, orgId, user.id, 'admin');
    admins.push({ token: user.token, ip: randomIp() });
  }
  await fixtures.end();

  const ownerIp = randomIp();
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `load-${randomUUID()}`,
        authorization: `Bearer ${owner.token}`,
        ...visitor(ownerIp),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  const evtUrl = `/v1/organizations/${orgId}/events/${eventId}`;
  const evt = await call<{ version: number; slug: string }>('PATCH', evtUrl, {
    expectedVersion: 1,
    settings: {
      visibility: 'public',
      sharing: { title: 'Load Test Summit', description: 'A popular event.' },
      legal: { privacyPolicyUrl: 'https://example.com/privacy' },
    },
  });
  const scheduled = await call<{ version: number }>('POST', `${evtUrl}/transitions`, {
    to: 'scheduled',
    expectedVersion: evt.version,
    acknowledgedWarnings: ['contact.details', 'registration.window', 'legal.terms'],
  });
  await call('POST', `${evtUrl}/page/draft`, {
    expectedVersion: 0,
    sections: [
      {
        id: 'hero',
        type: 'hero',
        version: 1,
        visible: true,
        heading: 'Load Test Summit',
        body: 'Two days.',
        ctaLabel: 'Save my seat',
      },
      {
        id: 'register',
        type: 'register',
        version: 1,
        visible: true,
        heading: 'Save your seat',
        body: 'Free.',
        ctaLabel: 'Save my seat',
      },
    ],
  });
  await call('POST', `${evtUrl}/page/publish`, { expectedVersion: 1 });
  const handle = `load-${randomBytes(4).toString('hex')}`;
  await call('PATCH', `/v1/organizations/${orgId}`, { expectedVersion: 1, publicHandle: handle });
  await call('POST', `${evtUrl}/transitions`, {
    to: 'published',
    expectedVersion: scheduled.version,
  });

  const page = `${api}/v1/public/sites/${handle}/events/${evt.slug}`;
  const scenarios: Scenario[] = [
    {
      name: 'public event page',
      ...TARGET.publicPage,
      ratePerSecond: TARGET.publicPage.ratePerSecond * scale,
      okStatuses: [200],
      send: (_i, signal) => fetch(page, { headers: visitor(randomIp()), signal }),
    },
    {
      name: 'sign-up',
      ...TARGET.signUp,
      ratePerSecond: TARGET.signUp.ratePerSecond * scale,
      okStatuses: [202],
      send: (i, signal) =>
        fetch(`${page}/registrations`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json', ...visitor(randomIp()) },
          body: JSON.stringify({
            name: `Load Attendee ${i}`,
            email: `attendee-${i}-${randomBytes(3).toString('hex')}@example.test`,
            privacyConsent: true,
            website: '',
          }),
        }),
    },
    {
      name: 'organizer reads',
      ...TARGET.organizerReads,
      ratePerSecond: TARGET.organizerReads.ratePerSecond * scale,
      okStatuses: [200],
      send: (i, signal) => {
        const a = admins[i % admins.length]!;
        // The attendee list (it grows with every sign-up) and the summary: the busiest admin pages.
        const path = i % 2 === 0 ? `${evtUrl}/registrations` : `${evtUrl}/registrations/summary`;
        return fetch(`${api}${path}`, {
          headers: { authorization: `Bearer ${a.token}`, ...visitor(a.ip) },
          signal,
        });
      },
    },
  ];

  process.stdout.write(`Running ${durationSeconds} s at ${scale}x the target load...\n`);
  const results = await runLoad(scenarios, durationSeconds);
  process.stdout.write(`${formatReport(results)}\n`);
  const missed = breaches(results);
  for (const b of missed) process.stdout.write(`BUDGET MISSED: ${b.scenario}: ${b.reason}\n`);
  if (process.env.LOAD_REPORT) {
    await writeFile(
      process.env.LOAD_REPORT,
      JSON.stringify({ durationSeconds, scale, results, breaches: missed }, null, 2),
    );
  }
  exitCode = missed.length === 0 ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
} finally {
  for (const child of children) child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  await rm(mailDir, { recursive: true, force: true });
  if (created) {
    const teardown = new pg.Client({ connectionString: adminUrl });
    await teardown.connect();
    await teardown.query(
      `DROP DATABASE IF EXISTS ${teardown.escapeIdentifier(database)} WITH (FORCE)`,
    );
    await teardown.end();
  }
}
process.exit(exitCode);
