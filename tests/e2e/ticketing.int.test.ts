import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  addFixtureMembership,
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { InMemoryPaymentGateway } from '@eventhub/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0001';
const SITE = 'https://{handle}.events.example.test';

interface TicketType {
  id: string;
  name: string;
  priceRupiah: number;
  quantity: number;
  taken: number;
  archived: boolean;
  version: number;
}
interface Order {
  id: string;
  reference: string;
  buyerName: string;
  buyerEmail: string;
  status: string;
  amountRupiah: number;
  platformFeeRupiah: number;
  paidAmountRupiah: number | null;
  paidLate: boolean;
  lines: Array<{ ticketTypeId: string; name: string; quantity: number; unitPriceRupiah: number }>;
}

/** Paid tickets: ticket types, orders that hold seats, and the signed payment webhook (ADR-0081). */
describe('ticket types and orders', () => {
  const pools = createTestPools();
  const gateway = new InMemoryPaymentGateway(SIGNING_KEY);
  let app: FastifyInstance;
  let off: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions, to = app) =>
    to.inject({ ...opts, remoteAddress: `10.81.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });

  const deps = () => ({
    pool: pools.app,
    authenticator: new DatabaseSessionAuthenticator(pools.app),
    passwordHasher: new Argon2idPasswordHasher(),
    identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
    logger: false as const,
    validateResponses: true,
    rateLimitPerMinute: 10_000,
  });

  beforeAll(async () => {
    app = await buildApp({
      ...deps(),
      ticketing: {
        gateway,
        platformFee: { basisPoints: 250, flatRupiahPerTicket: 1_000 },
        refundPlatformFee: null,
        publicSiteUrl: SITE,
      },
    });
    off = await buildApp(deps());
  });
  afterAll(async () => {
    await app.close();
    await off.close();
    await pools.end();
  });

  /** A published public event, its organization's handle, and members by role. */
  async function event(roles: string[] = []) {
    const owner = await createFixtureUser(pools.migrator);
    const orgId = await createFixtureOrganization(pools.migrator, owner.id);
    const eventId = await createFixtureEvent(pools.migrator, orgId, owner.id);
    const handle = `t-${randomUUID().slice(0, 8)}`;
    await pools.migrator.query(
      'UPDATE eventhub.organization SET public_handle = $2 WHERE id = $1',
      [orgId, handle],
    );
    const { rows } = await pools.migrator.query<{ slug: string }>(
      `UPDATE eventhub.event SET lifecycle = 'published', settings = $2 WHERE id = $1 RETURNING slug`,
      [
        eventId,
        JSON.stringify({
          visibility: 'public',
          legal: { privacyPolicyUrl: 'https://example.com/privacy' },
        }),
      ],
    );
    const members: Record<string, FixtureUser> = {};
    for (const role of roles) {
      members[role] = await createFixtureUser(pools.migrator);
      await addFixtureMembership(pools.migrator, orgId, members[role].id, role);
    }
    const base = `/v1/organizations/${orgId}`;
    return {
      owner,
      orgId,
      eventId,
      handle,
      slug: rows[0]!.slug,
      members,
      types: `${base}/events/${eventId}/ticket-types`,
      orders: `${base}/events/${eventId}/orders`,
      seller: `${base}/payments/seller-account`,
      publicBase: `/v1/public/sites/${handle}/events/${rows[0]!.slug}`,
    };
  }
  type E = Awaited<ReturnType<typeof event>>;

  async function selling(e: E) {
    const res = await call({
      method: 'POST',
      url: e.seller,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect(res.statusCode).toBe(200);
  }

  async function addType(e: E, name: string, priceRupiah: number, quantity: number) {
    const res = await call({
      method: 'POST',
      url: e.types,
      headers: { ...auth(e.owner), ...idem() },
      payload: { name, priceRupiah, quantity },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<TicketType>();
  }

  const order = (e: E, lines: Array<{ ticketTypeId: string; quantity: number }>, over = {}) =>
    call({
      method: 'POST',
      url: `${e.publicBase}/orders`,
      payload: {
        checkoutKey: randomUUID(),
        name: 'Ayu Lestari',
        email: `buyer-${randomUUID().slice(0, 6)}@example.test`,
        privacyConsent: true,
        lines,
        ...over,
      },
    });

  /** A webhook body signed as the in-memory gateway signs (test key, `${ts}.${body}`). */
  function signed(payload: Record<string, unknown>, sentAt = new Date(), key = SIGNING_KEY) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(sentAt.getTime() / 1000));
    const sig = createHmac('sha256', key).update(`${ts}.${body}`).digest('hex');
    return {
      method: 'POST' as const,
      url: '/v1/webhooks/payments',
      headers: {
        'content-type': 'application/json',
        'x-in-memory-signature': sig,
        'x-in-memory-timestamp': ts,
      },
      payload: body,
    };
  }

  async function checkoutOf(reference: string) {
    const { rows } = await pools.migrator.query<{
      provider_checkout_id: string;
      amount_rupiah: string;
    }>(
      'SELECT provider_checkout_id, amount_rupiah FROM eventhub.ticket_order WHERE reference = $1',
      [reference],
    );
    return { checkoutId: rows[0]!.provider_checkout_id, amount: Number(rows[0]!.amount_rupiah) };
  }

  async function pay(reference: string, amount?: number, eventId = `evt_${randomUUID()}`) {
    const c = await checkoutOf(reference);
    return call(
      signed({
        id: eventId,
        type: 'paid',
        reference,
        checkout_id: c.checkoutId,
        amount: amount ?? c.amount,
        occurred_at: new Date().toISOString(),
      }),
    );
  }

  const list = async (e: E, as = e.owner) => {
    const res = await call({ method: 'GET', url: e.orders, headers: auth(as) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: Order[]; nextCursor: string | null }>();
  };

  it('turns on selling for Owners and billing admins only', async () => {
    const e = await event(['admin', 'billing_admin', 'event_manager']);
    const before = await call({ method: 'GET', url: e.seller, headers: auth(e.owner) });
    expect(before.json()).toEqual({
      paidCheckoutAvailable: true,
      refundsAvailable: false,
      account: null,
    });

    // Admins and event managers cannot sign the organization up with a payment provider.
    for (const role of ['admin', 'event_manager']) {
      const res = await call({
        method: 'POST',
        url: e.seller,
        headers: { ...auth(e.members[role]!), ...idem() },
      });
      expect(res.statusCode, role).toBe(403);
    }
    const res = await call({
      method: 'POST',
      url: e.seller,
      headers: { ...auth(e.members.billing_admin!), ...idem() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      paidCheckoutAvailable: true,
      account: { provider: 'in_memory', status: 'active' },
    });
    // Again: the same account, and one audit record.
    await selling(e);
    const audit = await pools.migrator.query<{ n: string }>(
      `SELECT count(*) AS n FROM eventhub.audit_event
        WHERE organization_id = $1 AND action = 'seller_account.created'`,
      [e.orgId],
    );
    expect(audit.rows[0]!.n).toBe('1');

    // Another organization's Owner cannot see or create it.
    const other = await event();
    for (const method of ['GET', 'POST'] as const) {
      const cross = await call({
        method,
        url: e.seller,
        headers: { ...auth(other.owner), ...(method === 'POST' ? idem() : {}) },
      });
      expect(cross.statusCode, method).toBe(404);
    }
  });

  it('keeps paid checkout off until a gateway and a fee are configured', async () => {
    const e = await event();
    const state = await call({ method: 'GET', url: e.seller, headers: auth(e.owner) }, off);
    expect(state.json()).toEqual({
      paidCheckoutAvailable: false,
      refundsAvailable: false,
      account: null,
    });
    const turnOn = await call(
      { method: 'POST', url: e.seller, headers: { ...auth(e.owner), ...idem() } },
      off,
    );
    expect(turnOn.statusCode).toBe(409);
    expect(turnOn.json().error.details.reason).toBe('paid_checkout_unavailable');
    const hook = await call(signed({ id: 'evt_x', type: 'paid' }), off);
    expect(hook.statusCode).toBe(404);
  });

  it('lets event managers define ticket types, with versions and limits', async () => {
    const e = await event(['event_manager', 'viewer']);
    const vip = await addType(e, 'VIP', 750_000, 20);
    expect(vip).toMatchObject({
      name: 'VIP',
      priceRupiah: 750_000,
      quantity: 20,
      taken: 0,
      version: 1,
    });

    const viewerTry = await call({
      method: 'POST',
      url: e.types,
      headers: { ...auth(e.members.viewer!), ...idem() },
      payload: { name: 'Free', priceRupiah: 1, quantity: 1 },
    });
    expect(viewerTry.statusCode).toBe(403);

    for (const payload of [
      { name: '', priceRupiah: 1000, quantity: 1 },
      { name: 'Zero', priceRupiah: 0, quantity: 1 },
      { name: 'Half', priceRupiah: 1000.5, quantity: 1 },
      { name: 'Huge', priceRupiah: 1_000_000_001, quantity: 1 },
      { name: 'None', priceRupiah: 1000, quantity: 0 },
      { name: 'Extra', priceRupiah: 1000, quantity: 1, organizationId: e.orgId },
    ]) {
      const res = await call({
        method: 'POST',
        url: e.types,
        headers: { ...auth(e.owner), ...idem() },
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const manager = e.members.event_manager!;
    const patch = (body: Record<string, unknown>) =>
      call({
        method: 'PATCH',
        url: `${e.types}/${vip.id}`,
        headers: { ...auth(manager), ...idem() },
        payload: body,
      });
    const renamed = await patch({ expectedVersion: 1, name: 'VIP lounge', priceRupiah: 800_000 });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'VIP lounge', priceRupiah: 800_000, version: 2 });
    const stale = await patch({ expectedVersion: 1, quantity: 30 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.details.reason).toBe('version_conflict');

    const archived = await call({
      method: 'POST',
      url: `${e.types}/${vip.id}/archive`,
      headers: { ...auth(manager), ...idem() },
    });
    expect(archived.json()).toMatchObject({ archived: true, version: 3 });
    const listed = await call({ method: 'GET', url: e.types, headers: auth(e.members.viewer!) });
    expect(listed.json().data.map((t: TicketType) => t.name)).toEqual(['VIP lounge']);

    // Another organization's Owner, with this event's address: not found.
    const other = await event();
    const cross = await call({
      method: 'PATCH',
      url: `${e.types}/${vip.id}`,
      headers: { ...auth(other.owner), ...idem() },
      payload: { expectedVersion: 3, name: 'Taken over' },
    });
    expect(cross.statusCode).toBe(404);
    const crossList = await call({ method: 'GET', url: e.types, headers: auth(other.owner) });
    expect(crossList.statusCode).toBe(404);
    // Nor through its own organization's address with this ticket type.
    const crossOwnUrl = await call({
      method: 'PATCH',
      url: `${other.types}/${vip.id}`,
      headers: { ...auth(other.owner), ...idem() },
      payload: { expectedVersion: 3, name: 'Taken over' },
    });
    expect(crossOwnUrl.statusCode).toBe(404);
  });

  it('sells only when the organizer sells, and shows what is left', async () => {
    const e = await event();
    const regular = await addType(e, 'Regular', 150_000, 3);
    const notYet = await call({ method: 'GET', url: `${e.publicBase}/tickets` });
    expect(notYet.json()).toEqual({
      selling: false,
      ticketTypes: [{ id: regular.id, name: 'Regular', priceRupiah: 150_000, available: 3 }],
    });
    const refused = await order(e, [{ ticketTypeId: regular.id, quantity: 1 }]);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe('not_selling');

    await selling(e);
    const offer = await call({ method: 'GET', url: `${e.publicBase}/tickets` });
    expect(offer.json().selling).toBe(true);
    // Not on this EventHub: no payment configuration, no sale.
    expect(
      (await call({ method: 'GET', url: `${e.publicBase}/tickets` }, off)).json().selling,
    ).toBe(false);
    expect(
      (await call({ method: 'GET', url: `/v1/public/sites/${e.handle}/events/nope/tickets` }))
        .statusCode,
    ).toBe(404);
  });

  it('holds seats for an order, charges the configured fee, and answers a repeat with the same order', async () => {
    const e = await event();
    await selling(e);
    const regular = await addType(e, 'Regular', 150_000, 5);
    const vip = await addType(e, 'VIP', 500_039, 2);
    const checkoutKey = randomUUID();
    const body = {
      checkoutKey,
      name: 'Ayu Lestari',
      email: 'ayu@example.test',
      privacyConsent: true,
      lines: [
        { ticketTypeId: regular.id, quantity: 2 },
        { ticketTypeId: vip.id, quantity: 1 },
      ],
    };
    const first = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload: body });
    expect(first.statusCode, first.body).toBe(201);
    const created = first.json<{ reference: string; paymentUrl: string; amountRupiah: number }>();
    expect(created.reference).toBe(`ord-${checkoutKey.replaceAll('-', '')}`);
    expect(created.amountRupiah).toBe(800_039);
    expect(created.paymentUrl).toMatch(/^https:\/\/payments\.example\.test\/checkout\//);

    // 2.5% of 800,039 = 20,000.975, rounded down, plus 1,000 for each of 3 tickets: from
    // configuration only.
    const [row] = (await list(e)).data;
    expect(row).toMatchObject({
      status: 'awaiting_payment',
      amountRupiah: 800_039,
      platformFeeRupiah: 23_000,
      buyerName: 'Ayu Lestari',
    });
    expect(row!.lines).toEqual(
      expect.arrayContaining([
        { ticketTypeId: regular.id, name: 'Regular', quantity: 2, unitPriceRupiah: 150_000 },
        { ticketTypeId: vip.id, name: 'VIP', quantity: 1, unitPriceRupiah: 500_039 },
      ]),
    );

    // The same checkout key again: the same order and payment page, no second hold.
    const again = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload: body });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(created);
    expect((await list(e)).data).toHaveLength(1);
    const offer = (await call({ method: 'GET', url: `${e.publicBase}/tickets` })).json<{
      ticketTypes: Array<{ id: string; available: number }>;
    }>();
    expect(offer.ticketTypes.find((t) => t.id === regular.id)!.available).toBe(3);
    expect(offer.ticketTypes.find((t) => t.id === vip.id)!.available).toBe(1);

    // The same key from someone else is refused, not attached to their order.
    const hijack = await call({
      method: 'POST',
      url: `${e.publicBase}/orders`,
      payload: { ...body, email: 'someone@example.test' },
    });
    expect(hijack.statusCode).toBe(409);

    // A price change does not touch the order already made.
    await call({
      method: 'PATCH',
      url: `${e.types}/${regular.id}`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { expectedVersion: 1, priceRupiah: 175_000 },
    });
    expect((await list(e)).data[0]!.amountRupiah).toBe(800_039);
    // The quantity can go down to what is held, not below it.
    const shrink = (id: string, quantity: number) =>
      call({
        method: 'PATCH',
        url: `${e.types}/${id}`,
        headers: { ...auth(e.owner), ...idem() },
        payload: { expectedVersion: 1, quantity },
      });
    expect((await shrink(vip.id, 1)).statusCode).toBe(200);
    const below = await shrink(regular.id, 1); // version 2 now: refused for the version first
    expect(below.statusCode).toBe(409);
    const tooFew = await call({
      method: 'PATCH',
      url: `${e.types}/${regular.id}`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { expectedVersion: 2, quantity: 1 },
    });
    expect(tooFew.statusCode).toBe(409);
    expect(tooFew.json().error.details.reason).toBe('quantity_below_taken');

    // Archiving stops sales and keeps the order already made.
    await call({
      method: 'POST',
      url: `${e.types}/${vip.id}/archive`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect((await list(e)).data[0]!.lines).toHaveLength(2);
    const gone = await order(e, [{ ticketTypeId: vip.id, quantity: 1 }]);
    expect(gone.statusCode).toBe(400);
  });

  it('refuses bad orders before holding anything', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 100_000, 50);
    const other = await event();
    await selling(other);
    const foreign = await addType(other, 'Theirs', 100_000, 50);
    for (const [lines, status] of [
      [[], 400],
      [[{ ticketTypeId: t.id, quantity: 11 }], 400],
      [
        [
          { ticketTypeId: t.id, quantity: 6 },
          { ticketTypeId: randomUUID(), quantity: 5 },
        ],
        400,
      ],
      [
        [
          { ticketTypeId: t.id, quantity: 1 },
          { ticketTypeId: t.id, quantity: 1 },
        ],
        400,
      ],
      [[{ ticketTypeId: randomUUID(), quantity: 1 }], 400],
      // Another organization's ticket type on this event's page.
      [[{ ticketTypeId: foreign.id, quantity: 1 }], 400],
    ] as const) {
      const res = await order(e, lines as never);
      expect(res.statusCode, JSON.stringify(lines)).toBe(status);
    }
    const noConsent = await order(e, [{ ticketTypeId: t.id, quantity: 1 }], {
      privacyConsent: false,
    });
    expect(noConsent.statusCode).toBe(400);
    const bot = await order(e, [{ ticketTypeId: t.id, quantity: 1 }], { website: 'spam.example' });
    expect(bot.statusCode).toBe(409);
    expect((await list(e)).data).toHaveLength(0);
    expect((await list(other)).data).toHaveLength(0);
  });

  it('never sells the same last seats twice, even at the same moment', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Last ones', 100_000, 3);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => order(e, [{ ticketTypeId: t.id, quantity: 1 }])),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(3);
    expect(codes.filter((c) => c === 409)).toHaveLength(5);
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.json().error.details.reason).toBe('sold_out');
    }
    const sold = await call({ method: 'GET', url: e.types, headers: auth(e.owner) });
    expect(sold.json().data[0]).toMatchObject({ quantity: 3, taken: 3 });
  });

  it('frees the seats of an unpaid order when its hold ends, without a sweep', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'One seat', 100_000, 1);
    const first = await order(e, [{ ticketTypeId: t.id, quantity: 1 }]);
    expect(first.statusCode).toBe(201);
    expect((await order(e, [{ ticketTypeId: t.id, quantity: 1 }])).statusCode).toBe(409);

    // The checkout expired, but the 5-minute grace still holds the seat.
    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET expires_at = now() - interval '1 minute',
              hold_until = now() + interval '4 minutes' WHERE reference = $1`,
      [first.json().reference],
    );
    expect((await order(e, [{ ticketTypeId: t.id, quantity: 1 }])).statusCode).toBe(409);
    expect((await list(e)).data[0]!.status).toBe('expired');

    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET hold_until = now() - interval '1 second' WHERE reference = $1`,
      [first.json().reference],
    );
    const second = await order(e, [{ ticketTypeId: t.id, quantity: 1 }]);
    expect(second.statusCode).toBe(201);

    // The first buyer pays anyway, late: the order is theirs, and the organizer can see why
    // there is one ticket too many.
    expect((await pay(first.json().reference)).statusCode).toBe(204);
    const orders = (await list(e)).data;
    expect(orders.find((o) => o.reference === first.json().reference)).toMatchObject({
      status: 'paid',
      paidLate: true,
    });
  });

  it('applies the signed payment webhook once, and refuses forged or stale ones', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 250_000, 10);
    const res = await order(e, [{ ticketTypeId: t.id, quantity: 2 }]);
    const { reference } = res.json<{ reference: string }>();
    const c = await checkoutOf(reference);
    const paid = {
      id: `evt_${randomUUID()}`,
      type: 'paid',
      reference,
      checkout_id: c.checkoutId,
      amount: 500_000,
      occurred_at: new Date().toISOString(),
    };

    // Forged (another key) and stale (10 minutes old) deliveries change nothing.
    const forged = await call(signed(paid, new Date(), 'not-the-gateway-key-but-just-as-long'));
    expect(forged.statusCode).toBe(401);
    const stale = await call(signed(paid, new Date(Date.now() - 10 * 60_000)));
    expect(stale.statusCode).toBe(401);
    const unsigned = await call({
      ...signed(paid),
      headers: { 'content-type': 'application/json' },
    });
    expect(unsigned.statusCode).toBe(401);
    expect((await list(e)).data[0]!.status).toBe('awaiting_payment');

    expect((await call(signed(paid))).statusCode).toBe(204);
    // A retried delivery of the same event, then a late "expired" for the paid order: no change.
    expect((await call(signed(paid))).statusCode).toBe(204);
    expect(
      (await call(signed({ ...paid, id: `evt_${randomUUID()}`, type: 'expired' }))).statusCode,
    ).toBe(204);
    const [row] = (await list(e)).data;
    expect(row).toMatchObject({ status: 'paid', paidAmountRupiah: 500_000, paidLate: false });

    const actions = await pools.migrator.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM eventhub.audit_event
        WHERE organization_id = $1 AND target_type = 'ticket_order' ORDER BY occurred_at, id`,
      [e.orgId],
    );
    // Written in one transaction with the payment: same time, so compare without order.
    expect(actions.rows.map((r) => r.action).sort()).toEqual([
      'ticket_order.created',
      'ticket_order.paid',
      // ADR-0082: the buyer's tickets, in the same transaction as the payment.
      'ticket_order.tickets_issued',
    ]);
    // No buyer in the audit trail.
    expect(JSON.stringify(actions.rows)).not.toMatch(/Ayu|@example\.test/);

    // The buyer's status page: the state, never the buyer.
    const status = await call({ method: 'GET', url: `/v1/public/orders/${reference}` });
    expect(status.json()).toEqual({
      status: 'paid',
      amountRupiah: 500_000,
      ticketCount: 2,
      eventName: 'Fixture event',
      paymentUrl: null,
      expiresAt: expect.any(String),
      // ADR-0085: who holds each, only as buyer or guest.
      tickets: [1, 2].map((number) => ({
        number,
        ticketType: 'Regular',
        guest: false,
        used: false,
        canChangeGuest: true,
      })),
    });
    expect(status.body).not.toMatch(/Ayu|@example\.test/);
    expect(
      (await call({ method: 'GET', url: `/v1/public/orders/ord-${'0'.repeat(32)}` })).statusCode,
    ).toBe(404);
    expect(
      (await call({ method: 'GET', url: '/v1/public/orders/not-a-reference' })).statusCode,
    ).toBe(400);
  });

  it('flags a payment of the wrong amount for review, and ignores mismatched checkouts', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 100_000, 10);
    const a = (await order(e, [{ ticketTypeId: t.id, quantity: 1 }])).json<{ reference: string }>();
    expect((await pay(a.reference, 90_000)).statusCode).toBe(204);
    const b = (await order(e, [{ ticketTypeId: t.id, quantity: 1 }])).json<{ reference: string }>();
    const wrongCheckout = await call(
      signed({
        id: `evt_${randomUUID()}`,
        type: 'paid',
        reference: b.reference,
        checkout_id: 'chk_someone-else',
        amount: 100_000,
        occurred_at: new Date().toISOString(),
      }),
    );
    expect(wrongCheckout.statusCode).toBe(204);
    const orders = (await list(e)).data;
    expect(orders.find((o) => o.reference === a.reference)).toMatchObject({
      status: 'needs_review',
      paidAmountRupiah: 90_000,
    });
    expect(orders.find((o) => o.reference === b.reference)!.status).toBe('awaiting_payment');
    // Unknown references are acknowledged and change nothing.
    const unknown = await call(
      signed({
        id: `evt_${randomUUID()}`,
        type: 'paid',
        reference: `ord-${'f'.repeat(32)}`,
        checkout_id: 'chk_x',
        amount: 1,
        occurred_at: new Date().toISOString(),
      }),
    );
    expect(unknown.statusCode).toBe(204);
  });

  it('shows orders to order.read only, one page at a time, never across organizations', async () => {
    const readers = ['admin', 'billing_admin', 'event_manager', 'registration_manager'];
    const others = ['viewer', 'analyst', 'content_editor'];
    const e = await event([...readers, ...others]);
    await selling(e);
    const t = await addType(e, 'Regular', 50_000, 100);
    for (let i = 0; i < 5; i++) {
      expect((await order(e, [{ ticketTypeId: t.id, quantity: 1 }])).statusCode).toBe(201);
    }
    for (const role of others) {
      const res = await call({ method: 'GET', url: e.orders, headers: auth(e.members[role]!) });
      expect(res.statusCode, role).toBe(403);
    }
    for (const role of readers) {
      expect((await list(e, e.members[role])).data, role).toHaveLength(5);
    }
    const all = await list(e);

    const pages: Order[][] = [];
    let cursor: string | null = null;
    do {
      const res = await call({
        method: 'GET',
        url: `${e.orders}?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        headers: auth(e.owner),
      });
      const body = res.json<{ data: Order[]; nextCursor: string | null }>();
      pages.push(body.data);
      cursor = body.nextCursor;
    } while (cursor);
    expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
    expect(pages.flat().map((o) => o.id)).toEqual(all.data.map((o) => o.id));

    const paidOnly = await call({
      method: 'GET',
      url: `${e.orders}?status=paid`,
      headers: auth(e.owner),
    });
    expect(paidOnly.json().data).toEqual([]);

    const other = await event();
    const cross = await call({ method: 'GET', url: e.orders, headers: auth(other.owner) });
    expect(cross.statusCode).toBe(404);
    // RLS: even with tenant context set to the other organization, no rows leak.
    const client = await pools.app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.organization_id', $1, true)", [other.orgId]);
      const leaked = await client.query(
        'SELECT 1 FROM eventhub.ticket_order WHERE event_id = $1 UNION ALL SELECT 1 FROM eventhub.ticket_type WHERE event_id = $1',
        [e.eventId],
      );
      expect(leaked.rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('gives billing admins orders and events, and nothing about attendees (ADR-0087)', async () => {
    const e = await event(['billing_admin']);
    await selling(e);
    const t = await addType(e, 'Regular', 50_000, 10);
    const billing = auth(e.members.billing_admin!);
    const base = `/v1/organizations/${e.orgId}/events/${e.eventId}`;
    for (const url of [base, e.types, e.orders, e.seller, `${base}/registrations/summary`]) {
      const res = await call({ method: 'GET', url, headers: billing });
      expect(res.statusCode, url).toBe(200);
    }
    for (const url of [`${base}/registrations`, `${base}/check-in`, `${base}/report`]) {
      const res = await call({ method: 'GET', url, headers: billing });
      expect(res.statusCode, url).toBe(403);
    }
    const write = await call({
      method: 'POST',
      url: e.types,
      headers: { ...billing, ...idem() },
      payload: { name: 'VIP', priceRupiah: 90_000, quantity: 1 },
    });
    expect(write.statusCode).toBe(403);
    const stop = await call({
      method: 'POST',
      url: `${e.types}/${t.id}/archive`,
      headers: { ...billing, ...idem() },
      payload: {},
    });
    expect(stop.statusCode).toBe(403);
    // Another organization's billing admin finds nothing.
    const other = await event(['billing_admin']);
    const cross = await call({
      method: 'GET',
      url: e.orders,
      headers: auth(other.members.billing_admin!),
    });
    expect(cross.statusCode).toBe(404);
  });

  it('stops selling when the event is cancelled or over', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 50_000, 100);
    await pools.migrator.query(
      `UPDATE eventhub.event SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 day' WHERE id = $1`,
      [e.eventId],
    );
    const over = await order(e, [{ ticketTypeId: t.id, quantity: 1 }]);
    expect(over.json().error.details.reason).toBe('sales_closed');
    expect((await call({ method: 'GET', url: `${e.publicBase}/tickets` })).json().selling).toBe(
      false,
    );

    const c = await event();
    await selling(c);
    const ct = await addType(c, 'Regular', 50_000, 100);
    await pools.migrator.query(
      `UPDATE eventhub.event SET cancelled_at = now(), cancellation_reason = 'Venue closed', cancelled_by = $2 WHERE id = $1`,
      [c.eventId, c.owner.id],
    );
    const cancelled = await order(c, [{ ticketTypeId: ct.id, quantity: 1 }]);
    expect(cancelled.json().error.details.reason).toBe('event_cancelled');
  });

  it('answers 503 and keeps the hold when the provider is down; a retry with the same key works', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 50_000, 1);
    const original = gateway.createCheckout.bind(gateway);
    let fail = true;
    gateway.createCheckout = (r) =>
      fail ? Promise.reject(new Error('network down')) : original(r);
    try {
      const payload = {
        checkoutKey: randomUUID(),
        name: 'Budi',
        email: 'budi@example.test',
        privacyConsent: true,
        lines: [{ ticketTypeId: t.id, quantity: 1 }],
      };
      const down = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
      expect(down.statusCode).toBe(503);
      expect(down.json().error).toMatchObject({ retryable: true });
      expect(down.body).not.toContain('network down');
      fail = false;
      const retry = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
      expect(retry.statusCode).toBe(201);
      expect((await list(e)).data).toHaveLength(1);
    } finally {
      gateway.createCheckout = original;
    }
  });
});
