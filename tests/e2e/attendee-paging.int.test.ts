import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  addFixtureMembership,
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';

interface Listed {
  id: string;
  name: string;
  status: string;
}
interface Page {
  data: Listed[];
  nextCursor: string | null;
}

/** The attendee list one page at a time (ADR-0080). */
describe('attendee list paging', () => {
  const pools = createTestPools();
  let app: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.78.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });

  beforeAll(async () => {
    app = await buildApp({
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false,
      validateResponses: true,
      rateLimitPerMinute: 10_000,
    });
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  async function event() {
    const owner = await createFixtureUser(pools.migrator);
    const orgId = await createFixtureOrganization(pools.migrator, owner.id);
    const eventId = await createFixtureEvent(pools.migrator, orgId, owner.id);
    const base = `/v1/organizations/${orgId}/events/${eventId}/registrations`;
    return { owner, orgId, eventId, base };
  }
  type E = Awaited<ReturnType<typeof event>>;

  /**
   * Registrations written directly, at chosen times: `at` is microseconds after a fixed instant,
   * so several can share one timestamp (the id then decides the order) or differ by 1 µs.
   */
  async function seed(e: E, rows: Array<{ name: string; at: number; status?: string }>) {
    for (const r of rows) {
      await pools.migrator.query(
        `INSERT INTO eventhub.registration
                (organization_id, event_id, email, name, status, privacy_policy_url, created_at,
                 cancelled_at, cancelled_by)
         VALUES ($1, $2, $3, $4, $5, 'https://example.com/privacy',
                 timestamptz '2026-11-01 09:00:00+00' + $6::bigint * interval '1 microsecond',
                 CASE WHEN $5 = 'cancelled' THEN now() END,
                 CASE WHEN $5 = 'cancelled' THEN 'attendee' END)
         RETURNING id`,
        [
          e.orgId,
          e.eventId,
          `${r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 6)}@example.test`,
          r.name,
          r.status ?? 'confirmed',
          r.at,
        ],
      );
    }
  }

  /** What the database says the whole list is, in the order the API promises. */
  async function expected(e: E, status?: string): Promise<string[]> {
    const joining = status === 'waitlisted' || status === 'pending';
    const { rows } = await pools.migrator.query<{ id: string }>(
      `SELECT id FROM eventhub.registration
        WHERE event_id = $1 AND personal_data_erased_at IS NULL
          AND ($2::text IS NULL OR status = $2)
        ORDER BY created_at ${joining ? 'ASC' : 'DESC'}, id ${joining ? 'ASC' : 'DESC'}`,
      [e.eventId, status ?? null],
    );
    return rows.map((r) => r.id);
  }

  type Query = Partial<Record<string, string | number>>;
  const page = async (e: E, query: Query, as = e.owner) => {
    const qs = new URLSearchParams(
      Object.entries(query).flatMap(([k, v]): Array<[string, string]> =>
        v === undefined ? [] : [[k, String(v)]],
      ),
    ).toString();
    return call({ method: 'GET', url: `${e.base}${qs ? `?${qs}` : ''}`, headers: auth(as) });
  };

  /** Follows nextCursor to the end; returns every page. */
  async function walk(e: E, query: Query): Promise<Page[]> {
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const res = await page(e, { ...query, ...(cursor ? { cursor } : {}) });
      expect(res.statusCode).toBe(200);
      const body = res.json<Page>();
      pages.push(body);
      cursor = body.nextCursor;
      expect(pages.length).toBeLessThan(50);
    } while (cursor);
    return pages;
  }

  it('walks every registration exactly once, newest first, ties and microseconds included', async () => {
    const e = await event();
    await seed(e, [
      // Five at the very same instant: only the id orders them.
      ...Array.from({ length: 5 }, (_, i) => ({ name: `Tied ${i}`, at: 1_000 })),
      // Neighbours one microsecond apart, either side of the tie.
      { name: 'Just before', at: 999 },
      { name: 'Just after', at: 1_001 },
      ...Array.from({ length: 14 }, (_, i) => ({ name: `Person ${i}`, at: 2_000 + i * 1_000 })),
      { name: 'Gone', at: 50_000, status: 'cancelled' },
    ]);
    const all = await expected(e);
    expect(all).toHaveLength(22);

    const pages = await walk(e, { limit: 5 });
    expect(pages.map((p) => p.data.length)).toEqual([5, 5, 5, 5, 2]);
    expect(pages.flatMap((p) => p.data.map((r) => r.id))).toEqual(all);
    expect(pages.at(-1)!.nextCursor).toBeNull();

    // A last page that is exactly full says so: no empty page after it.
    const exact = await walk(e, { limit: 11 });
    expect(exact.map((p) => p.data.length)).toEqual([11, 11]);
    expect(exact.flatMap((p) => p.data.map((r) => r.id))).toEqual(all);
  });

  it('pages the waitlist and requests in joining order, and keeps the filter and search', async () => {
    const e = await event();
    await seed(e, [
      ...Array.from({ length: 7 }, (_, i) => ({
        name: `Waiting ${i}`,
        at: 10 + (i % 3), // three shared instants
        status: 'waitlisted',
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `Asking ${i}`,
        at: 20 + i,
        status: 'pending',
      })),
      ...Array.from({ length: 6 }, (_, i) => ({ name: `Seated ${i}`, at: 30 + i })),
    ]);

    const waitlist = await walk(e, { status: 'waitlisted', limit: 3 });
    expect(waitlist.flatMap((p) => p.data.map((r) => r.id))).toEqual(
      await expected(e, 'waitlisted'),
    );
    expect(waitlist.flatMap((p) => p.data.map((r) => r.status))).toEqual(
      Array(7).fill('waitlisted'),
    );

    const requests = await walk(e, { status: 'pending', limit: 3 });
    expect(requests.flatMap((p) => p.data.map((r) => r.id))).toEqual(await expected(e, 'pending'));

    // Search narrows every page alike: 'ted' finds the six seated (and no one else).
    const found = await walk(e, { q: 'ted', limit: 4 });
    expect(found.flatMap((p) => p.data.map((r) => r.name))).toEqual([
      'Seated 5',
      'Seated 4',
      'Seated 3',
      'Seated 2',
      'Seated 1',
      'Seated 0',
    ]);
  });

  it('shows 100 by default, at most 200, and refuses a bad limit or cursor', async () => {
    const e = await event();
    await seed(
      e,
      Array.from({ length: 205 }, (_, i) => ({ name: `P ${i}`, at: i })),
    );

    const first = await page(e, {});
    expect(first.statusCode).toBe(200);
    expect(first.json<Page>().data).toHaveLength(100);
    expect(first.json<Page>().nextCursor).toEqual(expect.any(String));
    expect((await page(e, { limit: 200 })).json<Page>().data).toHaveLength(200);

    for (const query of [
      { limit: 201 },
      { limit: 0 },
      { limit: 'ten' },
      { cursor: 'not a cursor!' },
      { cursor: Buffer.from('12.not-a-uuid').toString('base64url') },
    ]) {
      const res = await page(e, query);
      expect(res.statusCode, JSON.stringify(query)).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('validation_failed');
    }
  });

  it('leaves out erased people on every page', async () => {
    const e = await event();
    await seed(
      e,
      Array.from({ length: 6 }, (_, i) => ({ name: `Kept ${i}`, at: i })),
    );
    await pools.migrator.query(
      `UPDATE eventhub.registration
          SET personal_data_erased_at = now(), name = NULL, email = NULL
        WHERE event_id = $1 AND name IN ('Kept 1', 'Kept 4')`,
      [e.eventId],
    );
    const pages = await walk(e, { limit: 2 });
    expect(pages.flatMap((p) => p.data.map((r) => r.name))).toEqual([
      'Kept 5',
      'Kept 3',
      'Kept 2',
      'Kept 0',
    ]);
  });

  it('a cursor is only a position: it never opens another organization’s list', async () => {
    const a = await event();
    const b = await event();
    await seed(
      a,
      Array.from({ length: 4 }, (_, i) => ({ name: `A ${i}`, at: i })),
    );
    await seed(
      b,
      Array.from({ length: 4 }, (_, i) => ({ name: `B ${i}`, at: i })),
    );
    const cursor = (await page(a, { limit: 2 })).json<Page>().nextCursor!;
    expect(cursor).toEqual(expect.any(String));

    // B's owner, with A's cursor, on A's event: not found, as without a cursor.
    const cross = await call({
      method: 'GET',
      url: `${a.base}?limit=2&cursor=${cursor}`,
      headers: auth(b.owner),
    });
    expect(cross.statusCode).toBe(404);

    // A's cursor on B's own event only moves through B's people.
    const own = await page(b, { limit: 10, cursor });
    expect(own.statusCode).toBe(200);
    expect(own.json<Page>().data.every((r) => r.name.startsWith('B '))).toBe(true);
  });

  it('needs registration.manage on every page', async () => {
    const e = await event();
    await seed(
      e,
      Array.from({ length: 3 }, (_, i) => ({ name: `V ${i}`, at: i })),
    );
    const viewer = await createFixtureUser(pools.migrator);
    await addFixtureMembership(pools.migrator, e.orgId, viewer.id, 'viewer');
    const cursor = (await page(e, { limit: 1 })).json<Page>().nextCursor!;
    const res = await page(e, { limit: 1, cursor }, viewer);
    expect(res.statusCode).toBe(403);
  });
});
