import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { VISITOR_ADDRESS_HEADER, signVisitorAddress } from '@eventhub/kernel/visitor-address';
import { test as base, expect, type Browser, type Page } from '@playwright/test';

export const API_URL = process.env.E2E_API_URL ?? '';
const MAIL_DIR = process.env.E2E_MAIL_DIR ?? '';
export const PASSWORD = 'Systematic elegance 2027!'; // pragma: allowlist secret

/** A random address in 198.18.0.0/15 (reserved for benchmarking), one simulated client each. */
export function testClientIp(): string {
  const b = randomBytes(3);
  return `198.${18 + (b[0]! % 2)}.${b[1]}.${b[2]}`;
}

/** Headers for a direct API call from its own simulated visitor, signed as the web apps sign. */
export function asVisitor(ip: string = testClientIp()): Record<string, string> {
  const signed = signVisitorAddress(process.env.E2E_VISITOR_ADDRESS_KEY ?? '', ip);
  if (!signed) throw new Error('could not sign a test visitor address');
  return { [VISITOR_ADDRESS_HEADER]: signed };
}

/**
 * Each test browses from its own simulated client IP, sent the way a load balancer would. The
 * harness runs the admin app with ADMIN_TRUSTED_PROXY_HOPS=1, so the API's per-IP limits see one
 * client per test instead of every login coming from the admin server's address.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': testClientIp() });
    await use(page);
  },
});

export function uniqueEmail(label: string): string {
  return `${label}-${randomUUID()}@example.test`;
}

interface Mail {
  to: string;
  template: string;
  text: string;
}

/** Waits for the worker to write an email for `to` and returns its subject, text and HTML. */
export async function mailMessage(
  to: string,
  template: string,
): Promise<{ subject: string; text: string; html?: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const file of await readdir(MAIL_DIR).catch(() => [] as string[])) {
      try {
        const mail = JSON.parse(await readFile(join(MAIL_DIR, file), 'utf8')) as Mail & {
          subject: string;
        };
        if (mail.to === to && mail.template === template) return mail;
      } catch {
        // Still being written; picked up on the next poll.
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`No ${template} email arrived for ${to}`);
}

/** Waits for the worker to write an email for `to` and returns the link it contains. */
export async function mailLink(to: string, template: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const file of await readdir(MAIL_DIR).catch(() => [] as string[])) {
      let mail: Mail;
      try {
        mail = JSON.parse(await readFile(join(MAIL_DIR, file), 'utf8')) as Mail;
      } catch {
        // The worker may still be writing this file (writes are not atomic); retry next poll.
        continue;
      }
      if (mail.to === to && mail.template === template) {
        const link = /https?:\/\/\S+#token=[A-Za-z0-9_-]{43}/.exec(mail.text)?.[0];
        if (link) return link;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`No ${template} email arrived for ${to}`);
}

export async function apiCall<T>(
  method: string,
  path: string,
  body: unknown,
  token?: string,
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'idempotency-key': `e2e-${randomUUID()}`,
      // Fixtures act as separate visitors, vouched for the way the web apps do (ADR-0058).
      ...asVisitor(),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/**
 * Redeems an emailed token. The worker sends the email inside the transaction that stores the
 * token's hash (ADR-0008: retry-stable delivery), so for a few milliseconds the link exists before
 * the token is committed. People never notice; a test reading the mail file can. Retry briefly;
 * a token that is really invalid still fails after the deadline.
 */
async function redeemToken<T>(path: string, token: string, bearer?: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return await apiCall<T>('POST', path, { token }, bearer);
    } catch (error) {
      if (Date.now() > deadline || !/-> 400: .*invalid/i.test(String(error))) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Fixture shortcut: a verified account created through the API (the UI flow has its own test). */
export async function verifiedAccount(label: string): Promise<{ email: string; token: string }> {
  const email = uniqueEmail(label);
  await apiCall('POST', '/v1/auth/signup', { email, password: PASSWORD });
  const link = await mailLink(email, 'verify_email');
  const token = link.split('#token=')[1];
  await redeemToken('/v1/auth/verify-email', token!);
  const session = await apiCall<{ token: string }>('POST', '/v1/auth/login', {
    email,
    password: PASSWORD,
  });
  return { email, token: session.token };
}

export async function createOrgViaApi(token: string, displayName: string): Promise<string> {
  const org = await apiCall<{ id: string }>(
    'POST',
    '/v1/organizations',
    { displayName, locale: 'en', timezone: 'Asia/Jakarta' },
    token,
  );
  return org.id;
}

export async function createEventViaApi(token: string, orgId: string): Promise<string> {
  const evt = await apiCall<{ id: string }>(
    'POST',
    `/v1/organizations/${orgId}/events`,
    {
      name: 'Private Summit',
      slug: `private-${randomUUID().slice(0, 8)}`,
      timezone: 'Asia/Jakarta',
      startsAt: '2027-03-01T02:00:00Z',
      endsAt: '2027-03-01T10:00:00Z',
      primaryLanguage: 'en',
      venueMode: 'in_person',
    },
    token,
  );
  return evt.id;
}

export async function inviteViaApi(
  token: string,
  orgId: string,
  email: string,
  role: string,
): Promise<void> {
  await apiCall('POST', `/v1/organizations/${orgId}/invitations`, { email, role }, token);
}

export async function signIn(page: Page, email: string, next?: string): Promise<void> {
  await page.goto(next ? `/login?next=${encodeURIComponent(next)}` : '/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // Signed in once the browser has left the sign-in page (the session cookie is set by then).
  await page.waitForURL((url) => url.pathname !== '/login');
}

/** WCAG 2.x A/AA automated checks. Automated scans catch only part of the issues. */
export async function expectAccessible(page: Page): Promise<void> {
  // Next.js streams page metadata, so the <title> can land just after the content. Every page
  // must end up with a proper title; wait for it before scanning.
  await expect(page).toHaveTitle(/\S.* · EventHub OS$|^EventHub OS$/);
  await axeScan(page);
}

/** The axe scan alone, for pages with their own titles (public event sites). */
export async function axeScan(page: Page): Promise<void> {
  // The title is streamed here too, also after a form is sent: wait for it. A page that never gets
  // one still fails.
  await expect(page).toHaveTitle(/\S/);
  // Let opening transitions (dialogs, drawers) finish: mid-fade colours are not the real ones.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity),
  );
  // Scan from the top of the page. Content scrolled under the sticky top bar is "obscured" to
  // axe, so the result would otherwise depend on where the page happens to be scrolled, e.g.
  // where the browser restores scroll after a reload (CI saw a table button at y≈22, under the
  // bar). Scrolling never changes the document, so every element is still scanned.
  await page.evaluate(() => window.scrollTo(0, 0));
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  // On failure, say why (axe's own summary, e.g. which element covers a button) and how big the
  // element was, so a CI-only failure can be diagnosed from the log alone.
  const details: string[] = [];
  for (const v of results.violations) {
    for (const n of v.nodes) {
      const box = await page
        .locator(n.target.join(' '))
        .first()
        .boundingBox()
        .catch(() => null);
      details.push(
        `${v.id}: ${n.target.join(' ')}\n  ${(n.failureSummary ?? '').replace(/\n/g, '\n  ')}\n  box: ${JSON.stringify(box)}\n  viewport: ${JSON.stringify(page.viewportSize())}`,
      );
    }
  }
  expect(details).toEqual([]);
}

/** The invitee accepts through the API, using the token from their invitation email. */
export async function acceptInvitationViaApi(inviteeEmail: string, inviteeToken: string) {
  const link = await mailLink(inviteeEmail, 'organization_invitation');
  await redeemToken('/v1/invitations/accept', link.split('#token=')[1]!, inviteeToken);
}

export async function joinAs(
  ownerToken: string,
  orgId: string,
  label: string,
  role: string,
): Promise<{ email: string; token: string }> {
  const member = await verifiedAccount(label);
  await inviteViaApi(ownerToken, orgId, member.email, role);
  await acceptInvitationViaApi(member.email, member.token);
  return member;
}

/** Changes an organization through the API, as another person editing at the same time would. */
export async function patchOrgViaApi(
  token: string,
  orgId: string,
  changes: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${API_URL}/v1/organizations/${orgId}`, {
    headers: { authorization: `Bearer ${token}`, ...asVisitor() },
  });
  const { version } = (await res.json()) as { version: number };
  await apiCall(
    'PATCH',
    `/v1/organizations/${orgId}`,
    { expectedVersion: version, ...changes },
    token,
  );
}

/** An account that signed up but has not verified its email yet. */
export async function unverifiedAccount(label: string): Promise<{ email: string }> {
  const email = uniqueEmail(label);
  await apiCall('POST', '/v1/auth/signup', { email, password: PASSWORD });
  return { email };
}

/** Waits until `count` emails of a template reached `to`, and returns their links. */
export async function mailLinks(to: string, template: string, count: number): Promise<string[]> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const links: string[] = [];
    for (const file of await readdir(MAIL_DIR).catch(() => [] as string[])) {
      try {
        const mail = JSON.parse(await readFile(join(MAIL_DIR, file), 'utf8')) as Mail;
        const link = /https?:\/\/\S+#token=[A-Za-z0-9_-]{43}/.exec(mail.text)?.[0];
        if (mail.to === to && mail.template === template && link) links.push(link);
      } catch {
        // Still being written; picked up on the next poll.
      }
    }
    if (links.length >= count) return links;
    if (Date.now() > deadline) throw new Error(`Expected ${count} ${template} emails for ${to}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Adds `count` registered attendees named "Guest 001", "Guest 002", …, one second apart, the
 * highest number newest (test database only): enough to page through (ADR-0080).
 */
export async function seedRegistrations(eventId: string, count: number): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO eventhub.registration
              (organization_id, event_id, email, name, privacy_policy_url, created_at)
       SELECT e.organization_id, e.id,
              format('guest-%s-%s@example.test', lpad(n::text, 3, '0'), left(e.id::text, 8)),
              format('Guest %s', lpad(n::text, 3, '0')),
              'https://example.com/privacy', now() - make_interval(secs => $2 - n)
         FROM eventhub.event e, generate_series(1, $2) AS n
        WHERE e.id = $1`,
      [eventId, count],
    );
  } finally {
    await client.end();
  }
}

/** Moves an event into the past, so it ended `minutes` ago (test database only). */
export async function endEventMinutesAgo(eventId: string, minutes: number): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE eventhub.event
          SET starts_at = now() - make_interval(mins => $2 + 120),
              ends_at = now() - make_interval(mins => $2)
        WHERE id = $1`,
      [eventId, minutes],
    );
  } finally {
    await client.end();
  }
}

/** Pretends every session of `email` last made a request `minutes` ago (test database only). */
export async function lastActiveMinutesAgo(email: string, minutes: number): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE eventhub.auth_session s SET last_seen_at = now() - make_interval(mins => $2)
         FROM eventhub.app_user u
        WHERE u.id = s.user_id AND u.email = $1 AND s.revoked_at IS NULL`,
      [email, minutes],
    );
  } finally {
    await client.end();
  }
}

/** Signs out from the account menu in the top bar. */
export async function signOut(page: Page): Promise<void> {
  await page.getByRole('button', { name: /account menu$/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForURL((url) => url.pathname === '/login');
}

/**
 * The 6-digit code an authenticator app would show for a base32 key (RFC 6238), `offset` steps
 * from now. Tests use later steps because each step is accepted only once.
 */
export function totpFromKey(key: string, offset = 0): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // pragma: allowlist secret (the Base32 alphabet)
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of key.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const mac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const o = mac[mac.length - 1]! & 0x0f;
  const n = ((mac[o]! & 0x7f) << 24) | (mac[o + 1]! << 16) | (mac[o + 2]! << 8) | mac[o + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}

/**
 * Turns on two-step verification through the API and returns the authenticator key. Confirming
 * signs out the account's other sessions, browsers included. The confirming code's step is spent,
 * so the next sign-in uses `totpFromKey(key, 1)`.
 */
export async function enableMfaViaApi(token: string): Promise<string> {
  const setup = await apiCall<{ secret: string }>(
    'POST',
    '/v1/auth/mfa/setup',
    { currentPassword: PASSWORD },
    token,
  );
  await apiCall('POST', '/v1/auth/mfa/confirm', { code: totpFromKey(setup.secret) }, token);
  return setup.secret;
}

/** Makes an account EventHub platform staff, as the operator script does. */
export async function makeStaff(email: string): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO eventhub.platform_staff (user_id)
       SELECT id FROM eventhub.app_user WHERE email = $1`,
      [email],
    );
  } finally {
    await client.end();
  }
}

/** Signs in an account that has two-step verification on. */
export async function signInWithCode(page: Page, email: string, key: string): Promise<void> {
  await signIn(page, email);
  await page.getByLabel('Verification code').fill(totpFromKey(key, 1));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
}

/**
 * Publishes a Terms of Service or Privacy Policy version, as `pnpm legal:publish` does (test
 * database only). Published documents apply platform-wide, so only `*.platform.spec.ts` tests,
 * which run after all others, may call this.
 */
export async function publishLegalDocument(
  kind: 'terms' | 'privacy',
  version: string,
): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO eventhub.legal_document (kind, version, url, published_by)
       VALUES ($1, $2, $3, 'e2e')`,
      [kind, version, `https://legal.example.test/${kind}/${version}`],
    );
  } finally {
    await client.end();
  }
}

/**
 * Gives an event two attendees whose event ended `monthsAgo` months ago, then runs the retention
 * erasure (ADR-0074) as the worker would (test database only). Only events ended months ago are
 * affected, so tests running alongside are not.
 */
export async function eraseAfterRetention(
  orgId: string,
  eventId: string,
  monthsAgo: number,
): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE eventhub.event
          SET starts_at = now() - make_interval(months => $2) - interval '2 hours',
              ends_at = now() - make_interval(months => $2)
        WHERE id = $1`,
      [eventId, monthsAgo],
    );
    for (const name of ['Retained One', 'Retained Two']) {
      await client.query(
        `INSERT INTO eventhub.registration (organization_id, event_id, email, name, privacy_policy_url)
         VALUES ($1, $2, $3, $4, 'https://example.com/privacy')`,
        [orgId, eventId, `${randomUUID()}@example.test`, name],
      );
    }
    await client.query('SELECT * FROM eventhub.retention_erase_attendee_data(1000)');
  } finally {
    await client.end();
  }
}

/** Moves a paid order and its event `years` back, then runs order retention (ADR-0086). */
export async function ageOrder(eventId: string, reference: string, years: number): Promise<void> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE eventhub.event
          SET starts_at = now() - make_interval(years => $2) - interval '2 hours',
              ends_at = now() - make_interval(years => $2)
        WHERE id = $1`,
      [eventId, years],
    );
    await client.query(
      `UPDATE eventhub.ticket_order SET paid_at = now() - make_interval(years => $2, days => 1)
        WHERE reference = $1`,
      [reference, years],
    );
    await client.query('SELECT * FROM eventhub.retention_ticket_orders(1000)');
  } finally {
    await client.end();
  }
}

const TEMPLATE = process.env.E2E_SITE_URL_TEMPLATE ?? '';

/** A published event with a public page and a registration section, set up through the API. */
export async function publishedEvent(label: string, registration: Record<string, unknown> = {}) {
  const owner = await verifiedAccount(label);
  const orgId = await createOrgViaApi(owner.token, `${label} Org`);
  const eventId = await createEventViaApi(owner.token, orgId);
  const evtUrl = `/v1/organizations/${orgId}/events/${eventId}`;
  const evt = await apiCall<{ version: number; slug: string }>(
    'PATCH',
    evtUrl,
    {
      expectedVersion: 1,
      settings: {
        visibility: 'public',
        sharing: { title: 'Jakarta Summit 2027', description: 'Two days.' },
        legal: { privacyPolicyUrl: 'https://example.com/privacy' },
        registration,
      },
    },
    owner.token,
  );
  const scheduled = await apiCall<{ version: number }>(
    'POST',
    `${evtUrl}/transitions`,
    {
      to: 'scheduled',
      expectedVersion: evt.version,
      acknowledgedWarnings: ['contact.details', 'registration.window', 'legal.terms'],
    },
    owner.token,
  );
  await apiCall(
    'POST',
    `${evtUrl}/page/draft`,
    {
      expectedVersion: 0,
      sections: [
        {
          id: 'hero',
          type: 'hero',
          version: 1,
          visible: true,
          heading: 'Jakarta Summit',
          body: 'Two days.',
          ctaLabel: 'Save my seat',
        },
        {
          id: 'register',
          type: 'register',
          version: 1,
          visible: true,
          heading: 'Save your seat',
          body: 'Free to attend.',
          ctaLabel: 'Save my seat',
        },
      ],
    },
    owner.token,
  );
  await apiCall('POST', `${evtUrl}/page/publish`, { expectedVersion: 1 }, owner.token);
  const handle = `reg-${randomBytes(4).toString('hex')}`;
  const org = await apiCall<{ version: number }>(
    'PATCH',
    `/v1/organizations/${orgId}`,
    {
      expectedVersion: 1,
      publicHandle: handle,
    },
    owner.token,
  );
  void org;
  await apiCall(
    'POST',
    `${evtUrl}/transitions`,
    { to: 'published', expectedVersion: scheduled.version },
    owner.token,
  );
  return {
    owner,
    orgId,
    eventId,
    handle,
    slug: evt.slug,
    url: `${TEMPLATE.replace('{handle}', handle)}/${evt.slug}`,
  };
}

/** A person on the public site: an ordinary browser, so their page loads count as views. */
export const PERSON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export async function visitor(browser: Browser) {
  const context = await browser.newContext({
    userAgent: PERSON_UA,
    extraHTTPHeaders: { 'x-forwarded-for': `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}` },
  });
  return { context, page: await context.newPage() };
}

/** The latest refund asked for an order: what the payment provider would report about (ADR-0083). */
export async function refundOf(
  orderReference: string,
): Promise<{ reference: string; providerRefundId: string; amount: number }> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ reference: string; id: string; amount: string }>(
      `SELECT f.reference, f.provider_refund_id AS id, f.amount_rupiah AS amount
         FROM eventhub.ticket_refund f JOIN eventhub.ticket_order o ON o.id = f.order_id
        WHERE o.reference = $1 ORDER BY f.requested_at DESC LIMIT 1`,
      [orderReference],
    );
    const r = rows[0];
    if (!r) throw new Error(`no refund for ${orderReference}`);
    return { reference: r.reference, providerRefundId: r.id, amount: Number(r.amount) };
  } finally {
    await client.end();
  }
}
