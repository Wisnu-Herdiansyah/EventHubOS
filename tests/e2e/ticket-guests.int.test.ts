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
import { InMemoryEmailSender, InMemoryPaymentGateway } from '@eventhub/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import {
  sendGuestTicketConsumer,
  sendGuestWithdrawnConsumer,
} from '../../apps/worker/src/consumers/send-guest-ticket-email.ts';
import { sendOrderRefundedConsumer } from '../../apps/worker/src/consumers/send-refund-email.ts';
import { sendTicketsIssuedConsumer } from '../../apps/worker/src/consumers/send-ticket-email.ts';
import { OutboxDispatchPublisher } from '../../apps/worker/src/outbox-dispatch-publisher.ts';
import { relayOnce } from '../../apps/worker/src/outbox-relay.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0085';
const SITE = 'https://{handle}.events.example.test';

interface Registration {
  id: string;
  name: string;
  email: string;
  status: string;
  tickets: { total: number; checkedIn: number } | null;
}
interface DoorList {
  confirmed: number;
  checkedIn: number;
  data: Registration[];
  ticket?: { id: string; refunded: boolean };
}
interface Order {
  id: string;
  reference: string;
}

/** A buyer puts a guest's name on a ticket (ADR-0085). */
describe('ticket guests', () => {
  const pools = createTestPools();
  const gateway = new InMemoryPaymentGateway(SIGNING_KEY);
  const inbox = new InMemoryEmailSender();
  const publisher = new OutboxDispatchPublisher(pools.worker, [
    sendTicketsIssuedConsumer(inbox, { publicSiteUrl: SITE }),
    sendOrderRefundedConsumer(inbox),
    sendGuestTicketConsumer(inbox, { publicSiteUrl: SITE }),
    sendGuestWithdrawnConsumer(inbox),
  ]);
  let app: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.85.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const mails = (to: string, template: string) =>
    inbox.sent.filter((m) => m.to === to && m.template === template);
  async function drain(until: () => boolean) {
    for (let i = 0; i < 30 && !until(); i++) {
      await relayOnce(pools.worker, publisher, { batchSize: 100, maxAttempts: 5 });
    }
  }

  beforeAll(async () => {
    app = await buildApp({
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false,
      validateResponses: true,
      rateLimitPerMinute: 10_000,
      ticketing: {
        gateway,
        platformFee: { basisPoints: 250, flatRupiahPerTicket: 1_000 },
        refundPlatformFee: 'return',
        publicSiteUrl: SITE,
      },
    });
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  /** A published public event, with members by role. */
  async function event(roles: string[] = []) {
    const owner = await createFixtureUser(pools.migrator);
    const orgId = await createFixtureOrganization(pools.migrator, owner.id);
    const eventId = await createFixtureEvent(pools.migrator, orgId, owner.id);
    const handle = `p-${randomUUID().slice(0, 8)}`;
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
    const slug = rows[0]!.slug;
    const base = `/v1/organizations/${orgId}/events/${eventId}`;
    return {
      owner,
      orgId,
      eventId,
      handle,
      slug,
      members,
      base,
      publicBase: `/v1/public/sites/${handle}/events/${slug}`,
    };
  }
  type E = Awaited<ReturnType<typeof event>>;

  async function selling(e: E) {
    const res = await call({
      method: 'POST',
      url: `/v1/organizations/${e.orgId}/payments/seller-account`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect(res.statusCode).toBe(200);
  }

  async function addType(e: E, name: string, priceRupiah: number, quantity: number) {
    const res = await call({
      method: 'POST',
      url: `${e.base}/ticket-types`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { name, priceRupiah, quantity },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: string }>();
  }

  async function order(
    e: E,
    lines: Array<{ ticketTypeId: string; quantity: number }>,
    email = `buyer-${randomUUID().slice(0, 6)}@example.test`,
  ) {
    const res = await call({
      method: 'POST',
      url: `${e.publicBase}/orders`,
      payload: {
        checkoutKey: randomUUID(),
        name: 'Ayu Lestari',
        email,
        privacyConsent: true,
        lines,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return { reference: res.json<{ reference: string }>().reference, email };
  }

  /** A webhook body signed as the in-memory gateway signs (test key, `${ts}.${body}`). */
  async function pay(reference: string, amount?: number, eventId = `evt_${randomUUID()}`) {
    const { rows } = await pools.migrator.query<{
      provider_checkout_id: string;
      amount_rupiah: string;
    }>(
      'SELECT provider_checkout_id, amount_rupiah FROM eventhub.ticket_order WHERE reference = $1',
      [reference],
    );
    const body = JSON.stringify({
      id: eventId,
      type: 'paid',
      reference,
      checkout_id: rows[0]!.provider_checkout_id,
      amount: amount ?? Number(rows[0]!.amount_rupiah),
      occurred_at: new Date().toISOString(),
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', SIGNING_KEY).update(`${ts}.${body}`).digest('hex');
    const res = await call({
      method: 'POST',
      url: '/v1/webhooks/payments',
      headers: {
        'content-type': 'application/json',
        'x-in-memory-signature': sig,
        'x-in-memory-timestamp': ts,
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(204);
  }

  async function ticketsOf(reference: string) {
    const { rows } = await pools.migrator.query<{
      id: string;
      number: number;
      registration_id: string;
    }>(
      `SELECT t.id, t.number, t.registration_id FROM eventhub.admission_ticket t
         JOIN eventhub.ticket_order o ON o.id = t.order_id
        WHERE o.reference = $1 ORDER BY t.number`,
      [reference],
    );
    return rows;
  }

  async function registrations(e: E, as = e.owner) {
    const res = await call({ method: 'GET', url: `${e.base}/registrations`, headers: auth(as) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: Registration[] }>().data;
  }

  const door = async (e: E, ticket?: string, as = e.owner) => {
    const res = await call({
      method: 'GET',
      url: `${e.base}/check-in${ticket ? `?ticket=${ticket}` : ''}`,
      headers: auth(as),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<DoorList>();
  };

  const ticketAction = (
    e: E,
    ticketId: string,
    action: 'check-in' | 'undo-check-in',
    as = e.owner,
  ) =>
    call({
      method: 'POST',
      url: `${e.base}/tickets/${ticketId}/${action}`,
      headers: { ...auth(as), ...idem() },
    });

  const regAction = (e: E, registrationId: string, action: 'check-in' | 'undo-check-in') =>
    call({
      method: 'POST',
      url: `${e.base}/registrations/${registrationId}/${action}`,
      headers: { ...auth(e.owner), ...idem() },
    });

  /** An event selling one ticket type, and a paid order for `quantity` of it. */
  async function paidOrder(quantity = 2, opts: { roles?: string[]; paid?: number } = {}) {
    const e = await event(opts.roles);
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const o = await order(e, [{ ticketTypeId: type.id, quantity }]);
    await pay(o.reference, opts.paid);
    return { e, type, ...o, orderId: (await orderOf(e, o.reference)).id };
  }

  async function orderOf(e: E, reference: string) {
    const res = await call({ method: 'GET', url: `${e.base}/orders`, headers: auth(e.owner) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: Order[] }>().data.find((o) => o.reference === reference)!;
  }

  const guest = (label: string) => `${label}-${randomUUID().slice(0, 6)}@example.test`;
  const nameGuest = (
    reference: string,
    ticketNumber: number,
    email: string,
    name = 'Budi Santoso',
    extra: Record<string, unknown> = {},
  ) =>
    call({
      method: 'POST',
      url: `/v1/public/orders/${reference}/guests`,
      payload: { ticketNumber, name, email, guestConsent: true, ...extra },
    });
  async function named(reference: string, n: number, email: string, name?: string) {
    const res = await nameGuest(reference, n, email, name);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ outcome: string }>().outcome;
  }
  async function refused(res: Promise<{ statusCode: number; json: () => unknown }>) {
    const r = await res;
    expect(r.statusCode).toBe(409);
    return (r.json() as { error: { details: { reason: string } } }).error.details.reason;
  }
  const byEmail = async (e: E, email: string) =>
    (await registrations(e)).filter((r) => r.email === email);
  const page = async (reference: string) => {
    const res = await call({ method: 'GET', url: `/v1/public/orders/${reference}` });
    expect(res.statusCode).toBe(200);
    return res;
  };

  /** Asks for a refund and reports how it ended, as the provider's signed webhook would. */
  async function askRefund(e: E, orderId: string) {
    const res = await call({
      method: 'POST',
      url: `${e.base}/orders/${orderId}/refund`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
  }
  async function refundEnds(orderId: string, type: 'refund_succeeded' | 'refund_failed') {
    const { rows } = await pools.migrator.query<{
      reference: string;
      provider_refund_id: string;
      amount_rupiah: string;
    }>(
      `SELECT reference, provider_refund_id, amount_rupiah FROM eventhub.ticket_refund
        WHERE order_id = $1 ORDER BY requested_at DESC LIMIT 1`,
      [orderId],
    );
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type,
      reference: rows[0]!.reference,
      refund_id: rows[0]!.provider_refund_id,
      amount: Number(rows[0]!.amount_rupiah),
      occurred_at: new Date().toISOString(),
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await call({
      method: 'POST',
      url: '/v1/webhooks/payments',
      headers: {
        'content-type': 'application/json',
        'x-in-memory-signature': createHmac('sha256', SIGNING_KEY)
          .update(`${ts}.${body}`)
          .digest('hex'),
        'x-in-memory-timestamp': ts,
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(204);
  }

  it('makes the guest an attendee with a new code, emails it, and stops the old code', async () => {
    const { e, reference, email } = await paidOrder(2);
    const before = await ticketsOf(reference);
    const to = guest('budi');
    expect(await named(reference, 2, to)).toBe('named');

    const after = await ticketsOf(reference);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]!.id).not.toBe(before[1]!.id);
    const [budi] = await byEmail(e, to);
    expect(budi).toMatchObject({
      name: 'Budi Santoso',
      status: 'confirmed',
      tickets: { total: 1, checkedIn: 0 },
    });
    expect((await byEmail(e, email))[0]!.tickets).toEqual({ total: 1, checkedIn: 0 });

    // The guest's email carries the code that works; the buyer's old one finds nobody.
    await drain(() => mails(to, 'guest_ticket').length > 0);
    const mail = mails(to, 'guest_ticket')[0]!;
    expect(mail.text).toContain('Ayu Lestari got you a ticket');
    expect(mail.text).toContain(`/ticket#id=${after[1]!.id}`);
    expect(mail.text).toContain('https://example.com/privacy');
    expect(mail.text).not.toContain(reference);
    expect((await door(e, before[1]!.id)).data).toEqual([]);
    expect((await ticketAction(e, before[1]!.id, 'check-in')).statusCode).toBe(404);
    expect((await door(e, after[1]!.id)).data[0]!.name).toBe('Budi Santoso');
    expect((await ticketAction(e, after[1]!.id, 'check-in')).statusCode).toBe(200);
    expect(await door(e)).toMatchObject({ confirmed: 2, checkedIn: 1 });
  });

  it('tells the buyer where to name guests, and leaves tickets already given out of their email', async () => {
    const { reference, email } = await paidOrder(2);
    await named(reference, 1, guest('early'));
    await drain(() => mails(email, 'tickets_issued').length > 0);
    const mail = mails(email, 'tickets_issued')[0]!;
    const tickets = await ticketsOf(reference);
    expect(mail.text).toContain(`/orders/${reference}`);
    expect(mail.text).toContain(tickets[1]!.id);
    expect(mail.text).not.toContain(tickets[0]!.id);
  });

  it('shows who holds each ticket without any personal data', async () => {
    const { reference, email } = await paidOrder(2);
    const to = guest('citra');
    await named(reference, 1, to, 'Citra Dewi');
    const res = await page(reference);
    expect(res.json<{ tickets: unknown[] }>().tickets).toEqual([
      { number: 1, ticketType: 'Regular', guest: true, used: false, canChangeGuest: true },
      { number: 2, ticketType: 'Regular', guest: false, used: false, canChangeGuest: true },
    ]);
    const ids = (await ticketsOf(reference)).map((t) => t.id);
    for (const secret of [to, email, 'Citra', 'Ayu', ...ids])
      expect(res.body).not.toContain(secret);
  });

  it('changes the guest: the earlier one loses their place and is told', async () => {
    const { e, reference } = await paidOrder(2);
    const [first, second] = [guest('first'), guest('second')];
    await named(reference, 2, first);
    const old = (await ticketsOf(reference))[1]!.id;
    await drain(() => mails(first, 'guest_ticket').length > 0);
    await named(reference, 2, second, 'Dewi');
    expect((await door(e, old)).data).toEqual([]);
    expect((await byEmail(e, first))[0]!.status).toBe('cancelled');
    expect((await byEmail(e, second))[0]!.status).toBe('confirmed');
    await drain(() => mails(first, 'guest_ticket_withdrawn').length > 0);
    expect(mails(first, 'guest_ticket_withdrawn')[0]!.text).toContain('no longer have a place');
    expect((await door(e)).confirmed).toBe(2);
  });

  it('fixes a misspelled name without a new code or email, and repeats change nothing', async () => {
    const { e, reference } = await paidOrder(1);
    const to = guest('eko');
    await named(reference, 1, to, 'Eko Prasetio');
    const id = (await ticketsOf(reference))[0]!.id;
    expect(await named(reference, 1, to, 'Eko Prasetyo')).toBe('renamed');
    expect(await named(reference, 1, to.toUpperCase(), 'Eko Prasetyo')).toBe('unchanged');
    expect((await ticketsOf(reference))[0]!.id).toBe(id);
    expect((await byEmail(e, to))[0]!.name).toBe('Eko Prasetyo');
    const { rows } = await pools.migrator.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM eventhub.outbox_event
        WHERE event_type = 'ticket_order.guest_named' AND organization_id = $1`,
      [e.orgId],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it('a buyer who gave every ticket away is not let in for free, and can take one back', async () => {
    const { e, reference, email } = await paidOrder(1);
    const to = guest('only');
    await named(reference, 1, to);
    const [buyer] = await byEmail(e, email);
    expect(buyer).toMatchObject({ status: 'confirmed', tickets: { total: 0, checkedIn: 0 } });
    expect(await refused(regAction(e, buyer!.id, 'check-in'))).toBe('no_ticket');
    expect((await door(e)).confirmed).toBe(1);

    expect(await named(reference, 1, email, 'Ayu Lestari')).toBe('named');
    expect((await byEmail(e, email))[0]!.tickets).toEqual({ total: 1, checkedIn: 0 });
    expect((await byEmail(e, to))[0]!.status).toBe('cancelled');
    await drain(() => mails(email, 'guest_ticket').length > 0);
    expect(mails(email, 'guest_ticket')[0]!.text).toContain('is yours again');
  });

  it('someone already registered for free keeps their place and name', async () => {
    const e = await event();
    const to = guest('free');
    const signUp = await call({
      method: 'POST',
      url: `${e.publicBase}/registrations`,
      payload: { name: 'Fitri Handayani', email: to, privacyConsent: true },
    });
    expect(signUp.statusCode, signUp.body).toBe(202);
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const o = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
    await pay(o.reference);
    await named(o.reference, 1, to, 'Somebody Else');
    expect(await byEmail(e, to)).toMatchObject([
      { name: 'Fitri Handayani', tickets: { total: 1 } },
    ]);
    expect(await named(o.reference, 1, to, 'Somebody Else')).toBe('unchanged');
    await named(o.reference, 1, guest('next'));
    // Free again: null tickets, still confirmed, still let in.
    const [free] = await byEmail(e, to);
    expect(free).toMatchObject({ status: 'confirmed', tickets: null });
    expect((await door(e)).confirmed).toBe(2);
    expect((await regAction(e, free!.id, 'check-in')).statusCode).toBe(200);
  });

  it('refuses a used ticket, a sixth change, a cancelled event and a blocked guest', async () => {
    const used = await paidOrder(1);
    await ticketAction(used.e, (await ticketsOf(used.reference))[0]!.id, 'check-in');
    expect(await refused(nameGuest(used.reference, 1, guest('late')))).toBe('ticket_used');

    const many = await paidOrder(1);
    for (let i = 0; i < 5; i++) await named(many.reference, 1, guest(`g${i}`));
    expect(await refused(nameGuest(many.reference, 1, guest('g6')))).toBe('ticket_too_many');

    const off = await paidOrder(1);
    await pools.migrator.query(
      `UPDATE eventhub.event SET cancelled_at = now(), cancelled_by = $2,
              cancellation_reason = 'Rain' WHERE id = $1`,
      [off.e.eventId, off.e.owner.id],
    );
    expect(await refused(nameGuest(off.reference, 1, guest('off')))).toBe('ticket_closed');

    // The organizer cancelled this guest: the buyer cannot hand the place on.
    const blocked = await paidOrder(1);
    const to = guest('blocked');
    await named(blocked.reference, 1, to);
    await pools.migrator.query(
      `UPDATE eventhub.registration SET status = 'cancelled', cancelled_at = now(),
              cancelled_by = 'organizer' WHERE event_id = $1 AND email = $2`,
      [blocked.e.eventId, to],
    );
    expect(await refused(nameGuest(blocked.reference, 1, guest('swap')))).toBe('ticket_blocked');
  });

  it('a guest who cancelled themselves can be replaced', async () => {
    const { e, reference } = await paidOrder(1);
    const [gone, next] = [guest('gone'), guest('next')];
    await named(reference, 1, gone);
    await pools.migrator.query(
      `UPDATE eventhub.registration SET status = 'cancelled', cancelled_at = now(),
              cancelled_by = 'attendee' WHERE event_id = $1 AND email = $2`,
      [e.eventId, gone],
    );
    expect(await named(reference, 1, next)).toBe('named');
    expect((await door(e)).confirmed).toBe(1);
    await drain(() => mails(next, 'guest_ticket').length > 0);
    // They left on their own: no email that their ticket stopped.
    expect(mails(gone, 'guest_ticket_withdrawn')).toEqual([]);
  });

  it('refuses unpaid orders, unknown tickets, missing consent and a filled honeypot', async () => {
    const e = await event();
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const unpaid = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
    const to = guest('nobody');
    expect((await nameGuest(unpaid.reference, 1, to)).statusCode).toBe(404);
    await pay(unpaid.reference);
    expect((await nameGuest(unpaid.reference, 2, to)).statusCode).toBe(404);
    expect((await nameGuest(`ord-${'0'.repeat(32)}`, 1, to)).statusCode).toBe(404);
    expect(
      (await nameGuest(unpaid.reference, 1, to, 'Bot', { guestConsent: false })).statusCode,
    ).toBe(400);
    expect((await nameGuest(unpaid.reference, 1, to, 'Bot', { website: 'x' })).statusCode).toBe(
      404,
    );
    expect(await byEmail(e, to)).toEqual([]);
  });

  it('a refund stops guests’ tickets, a failed one restores them, a done one ends their place', async () => {
    const { e, reference, orderId, email } = await paidOrder(2);
    const to = guest('refund');
    await named(reference, 2, to);
    const id = (await ticketsOf(reference))[1]!.id;
    await askRefund(e, orderId);
    expect(await refused(ticketAction(e, id, 'check-in'))).toBe('ticket_refunded');
    expect(await refused(nameGuest(reference, 2, guest('x')))).toBe('ticket_refunded');
    expect((await page(reference)).json<{ tickets: unknown[] }>().tickets).toEqual([]);

    await refundEnds(orderId, 'refund_failed');
    expect((await byEmail(e, to))[0]).toMatchObject({ status: 'confirmed', tickets: { total: 1 } });

    await askRefund(e, orderId);
    await refundEnds(orderId, 'refund_succeeded');
    expect((await byEmail(e, to))[0]!.status).toBe('cancelled');
    expect((await byEmail(e, email))[0]!.status).toBe('cancelled');
    expect((await door(e)).confirmed).toBe(0);
    await drain(() => mails(to, 'guest_ticket_withdrawn').length > 0);
    expect(mails(to, 'guest_ticket_withdrawn')).toHaveLength(1);
  });

  it('a guest with tickets from two orders keeps their place when one is refunded', async () => {
    const { e, type, reference, orderId } = await paidOrder(1);
    const other = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
    await pay(other.reference);
    const to = guest('both');
    await named(reference, 1, to);
    await named(other.reference, 1, to);
    expect((await byEmail(e, to))[0]!.tickets!.total).toBe(2);
    await askRefund(e, orderId);
    await refundEnds(orderId, 'refund_succeeded');
    expect((await byEmail(e, to))[0]).toMatchObject({ status: 'confirmed', tickets: { total: 1 } });
  });

  it('two changes at once leave one holder and one place', async () => {
    const { e, reference } = await paidOrder(1);
    const both = [guest('race-a'), guest('race-b')];
    expect(await Promise.all(both.map((to) => named(reference, 1, to)))).toEqual([
      'named',
      'named',
    ]);
    const live = (await registrations(e)).filter(
      (r) => both.includes(r.email) && r.status === 'confirmed',
    );
    expect(live).toHaveLength(1);
    expect((await ticketsOf(reference))[0]!.registration_id).toBe(live[0]!.id);
    expect((await door(e)).confirmed).toBe(1);
  });

  it('stays inside the organization and records who changed without personal data', async () => {
    const mine = await paidOrder(1);
    const other = await paidOrder(1);
    const to = guest('shared');
    await named(mine.reference, 1, to);
    const id = (await ticketsOf(mine.reference))[0]!.id;
    expect(await byEmail(other.e, to)).toEqual([]);
    expect((await door(other.e, id)).data).toEqual([]);
    expect((await ticketAction(other.e, id, 'check-in')).statusCode).toBe(404);
    // The worker's functions answer only for the event's own organization.
    for (const org of [mine.e.orgId, other.e.orgId]) {
      const { rowCount } = await pools.worker.query(
        'SELECT * FROM eventhub.guest_ticket_details($1, $2)',
        [id, org],
      );
      expect(rowCount).toBe(org === mine.e.orgId ? 1 : 0);
    }
    const { rows } = await pools.migrator.query<{ line: string }>(
      `SELECT a::text AS line FROM eventhub.audit_event a
        WHERE organization_id = $1 AND action = 'ticket_order.guest_named'`,
      [mine.e.orgId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.line).not.toContain(to);
    expect(rows[0]!.line).not.toContain('Budi');
  });
});
