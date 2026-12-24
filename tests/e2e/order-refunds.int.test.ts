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
import {
  InMemoryEmailSender,
  InMemoryPaymentGateway,
  RefundRefused,
  type Refund,
  type RefundOutcome,
  type RefundRequest,
} from '@eventhub/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import { sendOrderRefundedConsumer } from '../../apps/worker/src/consumers/send-refund-email.ts';
import { sendTicketsIssuedConsumer } from '../../apps/worker/src/consumers/send-ticket-email.ts';
import { OutboxDispatchPublisher } from '../../apps/worker/src/outbox-dispatch-publisher.ts';
import { relayOnce } from '../../apps/worker/src/outbox-relay.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0083';
const SITE = 'https://{handle}.events.example.test';

/** The in-memory gateway, recording refund calls and failing the next one when told to. */
class RefundGateway extends InMemoryPaymentGateway {
  readonly refunds: RefundRequest[] = [];
  failNext: Error | null = null;
  override async createRefund(request: RefundRequest): Promise<Refund> {
    this.refunds.push(request);
    const error = this.failNext;
    this.failNext = null;
    if (error) throw error;
    return super.createRefund(request);
  }
}

interface Registration {
  id: string;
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
interface RefundState {
  status: 'pending' | 'succeeded' | 'failed';
  amountRupiah: number;
  platformFeeReturnedRupiah: number;
  sent: boolean;
  failureReason: string | null;
  direct: boolean;
  note: string | null;
}
interface Order {
  id: string;
  reference: string;
  status: string;
  refund: RefundState | null;
}

/** Organizers refund whole paid orders (ADR-0083). */
describe('order refunds', () => {
  const pools = createTestPools();
  const gateway = new RefundGateway(SIGNING_KEY);
  const inbox = new InMemoryEmailSender();
  const publisher = new OutboxDispatchPublisher(pools.worker, [
    sendTicketsIssuedConsumer(inbox, { publicSiteUrl: SITE }),
    sendOrderRefundedConsumer(inbox),
  ]);
  let app: FastifyInstance;
  /** The same deployment with another refund rule: `keep`, or none (refunds off). */
  let keepFee: FastifyInstance;
  let noRule: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions, on = app) =>
    on.inject({ ...opts, remoteAddress: `10.83.${Math.floor(++ip / 250)}.${ip % 250}` });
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
    const build = (refundPlatformFee: 'return' | 'keep' | null) =>
      buildApp({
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
          refundPlatformFee,
          publicSiteUrl: SITE,
        },
      });
    app = await build('return');
    keepFee = await build('keep');
    noRule = await build(null);
  });
  afterAll(async () => {
    await Promise.all([app.close(), keepFee.close(), noRule.close()]);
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

  async function taken(e: E) {
    const res = await call({
      method: 'GET',
      url: `${e.base}/ticket-types`,
      headers: auth(e.owner),
    });
    return res.json<{ data: Array<{ taken: number }> }>().data[0]!.taken;
  }

  const refund = (e: E, orderId: string, as = e.owner, key = idem(), on = app) =>
    call(
      {
        method: 'POST',
        url: `${e.base}/orders/${orderId}/refund`,
        headers: { ...auth(as), ...key },
      },
      on,
    );

  /** The provider's webhook for the refund attempt with this reference. */
  async function providerSays(
    outcome: RefundOutcome,
    reference: string,
    over: Record<string, unknown> = {},
  ) {
    const d = gateway.refundWebhookFor(reference, outcome, new Date());
    const body = JSON.stringify({ ...(JSON.parse(d.body) as object), ...over });
    const ts = d.headers['x-in-memory-timestamp']!;
    const deliver = () =>
      call({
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
    expect((await deliver()).statusCode).toBe(204);
    // Every delivery is retried once: the second changes nothing.
    expect((await deliver()).statusCode).toBe(204);
  }
  const lastReference = () => gateway.refunds.at(-1)!.reference;

  async function refundAudit(e: E) {
    const { rows } = await pools.migrator.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM eventhub.audit_event
        WHERE organization_id = $1 AND action LIKE 'ticket_order.refund%'
        ORDER BY occurred_at, id`,
      [e.orgId],
    );
    expect(JSON.stringify(rows)).not.toMatch(/Ayu|@example\.test/);
    return rows.map((r) => r.action);
  }

  it('stops the tickets at once, and gives seats and money back when the provider confirms', async () => {
    const { e, reference, email, orderId } = await paidOrder(3);
    const [t1] = await ticketsOf(reference);
    const calls = gateway.refunds.length;
    const key = idem();
    const res = await refund(e, orderId, e.owner, key);
    expect(res.statusCode, res.body).toBe(200);
    // Everything the buyer paid; EventHub's fee (2.5% + Rp 1.000 a ticket) is part of it.
    expect(res.json()).toMatchObject({
      status: 'pending',
      amountRupiah: 300_000,
      platformFeeReturnedRupiah: 10_500,
      sent: true,
      failureReason: null,
    });
    expect(gateway.refunds.at(-1)).toMatchObject({ amount: 300_000, platformFeeReturned: 10_500 });

    // The same click again, and a second person's click: still one refund, sent once.
    expect((await refund(e, orderId, e.owner, key)).json()).toMatchObject({ status: 'pending' });
    expect((await refund(e, orderId)).json()).toMatchObject({ status: 'pending' });
    expect(gateway.refunds.length).toBe(calls + 1);

    // Under way: nobody gets in on these tickets, by scan or by name; seats are not resold yet.
    expect((await orderOf(e, reference)).status).toBe('refund_pending');
    expect(await taken(e)).toBe(3);
    expect(await door(e, t1!.id)).toMatchObject({ confirmed: 0, ticket: { refunded: true } });
    for (const [attempt, reason] of [
      [await ticketAction(e, t1!.id, 'check-in'), 'ticket_refunded'],
      [await regAction(e, t1!.registration_id, 'check-in'), 'no_ticket'],
    ] as const) {
      expect(attempt.statusCode).toBe(409);
      expect(attempt.json().error.details.reason).toBe(reason);
    }
    await drain(() => false);
    expect(mails(email, 'order_refunded')).toEqual([]);

    await providerSays('refund_succeeded', lastReference());
    expect(await orderOf(e, reference)).toMatchObject({
      status: 'refunded',
      refund: { status: 'succeeded' },
    });
    expect(await taken(e)).toBe(0);
    expect((await registrations(e))[0]).toMatchObject({ status: 'cancelled' });
    const status = await call({ method: 'GET', url: `/v1/public/orders/${reference}` });
    expect(status.json()).toMatchObject({ status: 'refunded', paymentUrl: null });
    // Asking again does nothing more.
    expect((await refund(e, orderId)).json()).toMatchObject({ status: 'succeeded' });
    expect(gateway.refunds.length).toBe(calls + 1);
    expect(await refundAudit(e)).toEqual([
      'ticket_order.refund_requested',
      'ticket_order.refund_succeeded',
    ]);

    await drain(() => mails(email, 'order_refunded').length > 0);
    await drain(() => false);
    const sent = mails(email, 'order_refunded');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Rp 300.000, the full amount you paid');
    expect(sent[0]!.text).toContain('The 3 tickets from this order no longer work');
    expect(sent[0]!.text).not.toContain('still registered');
  });

  it('puts the tickets back when a refund fails, and lets the organizer ask again', async () => {
    const { e, reference, orderId } = await paidOrder(2);
    const [t1] = await ticketsOf(reference);
    await refund(e, orderId);
    const first = lastReference();
    await providerSays('refund_failed', first);
    expect(await orderOf(e, reference)).toMatchObject({
      status: 'paid',
      refund: { status: 'failed', failureReason: 'provider_failed' },
    });
    expect((await ticketAction(e, t1!.id, 'check-in')).statusCode).toBe(200);

    // A new attempt has its own reference; the used ticket stops too.
    await refund(e, orderId);
    expect(lastReference()).not.toBe(first);
    expect((await registrations(e))[0]!.tickets).toEqual({ total: 0, checkedIn: 0 });
    // Money that went back for the attempt reported failed is flagged, not applied twice.
    await providerSays('refund_succeeded', first);
    expect((await orderOf(e, reference)).status).toBe('refund_pending');
    await providerSays('refund_succeeded', lastReference());
    expect((await orderOf(e, reference)).status).toBe('refunded');
    expect(await refundAudit(e)).toEqual([
      'ticket_order.refund_requested',
      'ticket_order.refund_failed',
      'ticket_order.refund_requested',
      'ticket_order.refund_conflict',
      'ticket_order.refund_succeeded',
    ]);
  });

  it('sends the same refund again when the provider did not answer, and explains a refusal', async () => {
    const { e, reference, orderId } = await paidOrder(1);
    const [t1] = await ticketsOf(reference);
    const key = idem();
    gateway.failNext = new Error('connection reset');
    const lost = await refund(e, orderId, e.owner, key);
    expect(lost.statusCode).toBe(503);
    expect(lost.body).not.toContain('connection reset');
    expect(await orderOf(e, reference)).toMatchObject({
      status: 'refund_pending',
      refund: { sent: false },
    });
    // It may have gone through, so the ticket stays on hold.
    expect((await ticketAction(e, t1!.id, 'check-in')).statusCode).toBe(409);
    const reference1 = lastReference();
    expect((await refund(e, orderId, e.owner, key)).json()).toMatchObject({ sent: true });
    expect(lastReference()).toBe(reference1);

    const other = await paidOrder(1);
    gateway.failNext = new RefundRefused('insufficient_balance');
    const refused = await refund(other.e, other.orderId);
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toMatchObject({
      status: 'failed',
      failureReason: 'insufficient_balance',
    });
    const [ticket] = await ticketsOf(other.reference);
    expect((await ticketAction(other.e, ticket!.id, 'check-in')).statusCode).toBe(200);
    expect(await refundAudit(other.e)).toEqual([
      'ticket_order.refund_requested',
      'ticket_order.refund_failed',
    ]);
  });

  describe('repaid directly (ADR-0092)', () => {
    const NOTE = 'Bank transfer, 24 December';
    const mark = (
      e: E,
      orderId: string,
      { as = e.owner, key = idem(), note = NOTE, on = app } = {},
    ) =>
      call(
        {
          method: 'POST',
          url: `${e.base}/orders/${orderId}/repaid`,
          headers: { ...auth(as), ...key },
          payload: { note },
        },
        on,
      );
    /** A paid order whose refund the provider said it can never make. */
    async function stuckOrder(quantity = 1, opts: { roles?: string[]; paid?: number } = {}) {
      const o = await paidOrder(quantity, opts);
      gateway.failNext = new RefundRefused('not_refundable');
      expect((await refund(o.e, o.orderId)).json()).toMatchObject({
        failureReason: 'not_refundable',
      });
      return { ...o, attempt: lastReference() };
    }
    const reason = (r: { json: () => { error: { details: { reason: string } } } }) =>
      r.json().error.details.reason;

    it('stops the tickets, frees the seats and tells the buyer, once', async () => {
      const { e, reference, email, orderId } = await stuckOrder(2);
      const [t1] = await ticketsOf(reference);
      expect((await mark(e, orderId, { note: '   ' })).statusCode).toBe(400);
      expect(await taken(e)).toBe(2);
      const calls = gateway.refunds.length;
      const key = idem();
      // Works where refunds are switched off: no provider is asked.
      const done = await mark(e, orderId, { key, on: noRule });
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json()).toMatchObject({
        status: 'succeeded',
        direct: true,
        note: NOTE,
        amountRupiah: 200_000,
        platformFeeReturnedRupiah: 0,
      });
      expect((await mark(e, orderId, { key })).json()).toEqual(done.json());
      expect(reason(await mark(e, orderId))).toBe('already_refunded');
      expect((await refund(e, orderId)).json()).toMatchObject({
        status: 'succeeded',
        direct: true,
      });
      expect(gateway.refunds.length).toBe(calls);

      expect(await orderOf(e, reference)).toMatchObject({
        status: 'refunded',
        refund: { direct: true, note: NOTE },
      });
      expect(await taken(e)).toBe(0);
      expect((await registrations(e))[0]).toMatchObject({ status: 'cancelled' });
      expect(reason(await ticketAction(e, t1!.id, 'check-in'))).toBe('ticket_refunded');

      await drain(() => mails(email, 'order_refunded').length > 0);
      await drain(() => false);
      const sent = mails(email, 'order_refunded');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toContain('says they repaid you directly');
      expect(sent[0]!.text).toContain('Rp 200.000');
      expect(sent[0]!.text).toContain('If you have not received it, contact the organizer');
      expect(sent[0]!.text).not.toContain('goes back the way you paid');
      expect(sent[0]!.text).not.toContain(NOTE);

      const { rows } = await pools.migrator.query<{ actor_id: string; metadata: unknown }>(
        `SELECT actor_id, metadata FROM eventhub.audit_event
          WHERE organization_id = $1 AND action = 'ticket_order.repaid_directly'`,
        [e.orgId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_id: e.owner.id,
        metadata: { amountRupiah: 200_000 },
      });
      expect(JSON.stringify(rows)).not.toContain(NOTE);
    });

    it('is refused for every order the provider could still refund', async () => {
      const paid = await paidOrder(1);
      expect(reason(await mark(paid.e, paid.orderId))).toBe('not_repayable');
      gateway.failNext = new RefundRefused('insufficient_balance');
      await refund(paid.e, paid.orderId);
      expect(reason(await mark(paid.e, paid.orderId))).toBe('not_repayable');
      await refund(paid.e, paid.orderId);
      expect(reason(await mark(paid.e, paid.orderId))).toBe('already_refunded');
      expect((await orderOf(paid.e, paid.reference)).status).toBe('refund_pending');
    });

    it('is for Owners and billing admins of that organization', async () => {
      const others = ['admin', 'event_manager', 'registration_manager', 'viewer'];
      const { e, reference, orderId } = await stuckOrder(1, {
        roles: [...others, 'billing_admin'],
      });
      for (const role of others) {
        expect((await mark(e, orderId, { as: e.members[role]! })).statusCode, role).toBe(403);
      }
      const b = await event();
      expect((await mark(e, orderId, { as: b.owner })).statusCode).toBe(404);
      const crossed = { ...e, base: `/v1/organizations/${b.orgId}/events/${e.eventId}` };
      expect((await mark(crossed, orderId, { as: b.owner })).statusCode).toBe(404);
      const wrongEvent = { ...e, base: `/v1/organizations/${e.orgId}/events/${b.eventId}` };
      expect((await mark(wrongEvent, orderId)).statusCode).toBe(404);
      expect((await orderOf(e, reference)).status).toBe('paid');
      const done = await mark(e, orderId, { as: e.members.billing_admin! });
      expect(done.statusCode, done.body).toBe(200);
    });

    it('lets two people click at once and records one repayment', async () => {
      const { e, orderId } = await stuckOrder();
      const both = await Promise.all([mark(e, orderId), mark(e, orderId)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    });

    it('gives back what was really paid, and alerts staff if the provider refunded it too', async () => {
      const { e, reference, orderId, attempt } = await stuckOrder(1, { paid: 90_000 });
      expect((await mark(e, orderId)).json()).toMatchObject({ amountRupiah: 90_000 });
      const alerts = async () => {
        const { rows } = await pools.migrator.query<{ kind: string; open: boolean }>(
          `SELECT kind, resolved_at IS NULL AS open FROM eventhub.payment_alert
            WHERE order_id = $1 ORDER BY kind`,
          [orderId],
        );
        return rows;
      };
      expect(await alerts()).toEqual([{ kind: 'amount_mismatch', open: false }]);
      const body = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: 'refund_succeeded',
        reference: attempt,
        refund_id: 'rfd_late',
        amount: 90_000,
        occurred_at: new Date().toISOString(),
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const late = await call({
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
      expect(late.statusCode).toBe(204);
      expect(await alerts()).toContainEqual({ kind: 'refund_conflict', open: true });
      expect(await orderOf(e, reference)).toMatchObject({
        status: 'refunded',
        refund: { direct: true },
      });
    });

    it('removes the note with the buyer’s name and email', async () => {
      const { e, reference, orderId } = await stuckOrder();
      await mark(e, orderId);
      await pools.migrator.query(
        `UPDATE eventhub.ticket_order SET buyer_email = NULL, buyer_name = NULL,
                personal_data_erased_at = now() WHERE id = $1`,
        [orderId],
      );
      expect((await orderOf(e, reference)).refund).toMatchObject({ direct: true, note: null });
    });
  });

  it('keeps someone who has another order, or who registered before buying', async () => {
    const e = await event();
    const signedUp = await call({
      method: 'POST',
      url: `${e.publicBase}/registrations`,
      payload: { privacyConsent: true, name: 'Budi Santoso', email: 'budi@example.test' },
    });
    expect(signedUp.statusCode).toBe(202);
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const buy = async (email: string) => {
      const o = await order(e, [{ ticketTypeId: type.id, quantity: 1 }], email);
      await pay(o.reference);
      return (await orderOf(e, o.reference)).id;
    };
    const statusOf = async (email: string) =>
      (await registrations(e)).find((r) => r.email === email);
    const giveBack = async (orderId: string) => {
      expect((await refund(e, orderId)).statusCode).toBe(200);
      await providerSays('refund_succeeded', lastReference());
    };

    // Two orders by one buyer: still an attendee until the last one is refunded.
    const [a1, a2] = [await buy('ayu@example.test'), await buy('ayu@example.test')];
    await giveBack(a1);
    expect(await statusOf('ayu@example.test')).toMatchObject({
      status: 'confirmed',
      tickets: { total: 1, checkedIn: 0 },
    });
    await giveBack(a2);
    expect(await statusOf('ayu@example.test')).toMatchObject({ status: 'cancelled' });

    // Registered for free first: a free attendee again, and let in as one.
    await giveBack(await buy('budi@example.test'));
    const budi = await statusOf('budi@example.test');
    expect(budi).toMatchObject({ status: 'confirmed', tickets: null });
    expect(await door(e)).toMatchObject({ confirmed: 1, checkedIn: 0 });
    expect((await regAction(e, budi!.id, 'check-in')).statusCode).toBe(200);
    await drain(() => mails('budi@example.test', 'order_refunded').length > 0);
    expect(mails('budi@example.test', 'order_refunded')[0]!.text).toContain(
      'You are still registered',
    );
  });

  it('refunds what was really paid when the amount was wrong', async () => {
    const { e, reference, orderId } = await paidOrder(2, { paid: 1_000 });
    expect((await orderOf(e, reference)).status).toBe('needs_review');
    // The fee returned can never be more than the refund.
    expect((await refund(e, orderId)).json()).toMatchObject({
      amountRupiah: 1_000,
      platformFeeReturnedRupiah: 1_000,
    });
    await providerSays('refund_succeeded', lastReference());
    expect((await orderOf(e, reference)).status).toBe('refunded');
    expect(await taken(e)).toBe(0);
  });

  it('follows the configured fee rule, and is off without one', async () => {
    const { e, orderId } = await paidOrder(1);
    const off = await refund(e, orderId, e.owner, idem(), noRule);
    expect(off.statusCode).toBe(409);
    expect(off.json().error.details.reason).toBe('refunds_unavailable');
    const seller = async (on: FastifyInstance) =>
      (
        await call(
          {
            method: 'GET',
            url: `/v1/organizations/${e.orgId}/payments/seller-account`,
            headers: auth(e.owner),
          },
          on,
        )
      ).json<{ refundsAvailable: boolean }>().refundsAvailable;
    expect([await seller(app), await seller(noRule)]).toEqual([true, false]);
    // `keep`: the buyer still gets everything; the organizer pays all of it.
    expect((await refund(e, orderId, e.owner, idem(), keepFee)).json()).toMatchObject({
      amountRupiah: 100_000,
      platformFeeReturnedRupiah: 0,
    });
  });

  it('changes nothing on a webhook that does not match the refund', async () => {
    const { e, reference, orderId } = await paidOrder(1);
    await refund(e, orderId);
    await providerSays('refund_succeeded', lastReference(), { amount: 1 });
    await providerSays('refund_succeeded', lastReference(), {
      id: `evt_${randomUUID()}`,
      refund_id: 'rfd_other',
    });
    await providerSays('refund_succeeded', lastReference(), {
      id: `evt_${randomUUID()}`,
      reference: `rfd-${'0'.repeat(32)}`,
    });
    expect((await orderOf(e, reference)).status).toBe('refund_pending');
    expect(await refundAudit(e)).toEqual([
      'ticket_order.refund_requested',
      'ticket_order.refund_mismatch',
      'ticket_order.refund_mismatch',
    ]);
  });

  it('is for Owners and billing admins, on their own paid orders only', async () => {
    const roles = ['admin', 'event_manager', 'registration_manager', 'viewer', 'billing_admin'];
    const { e, orderId } = await paidOrder(1, { roles });
    const calls = gateway.refunds.length;
    for (const role of roles.slice(0, 4)) {
      expect((await refund(e, orderId, e.members[role])).statusCode, role).toBe(403);
    }
    // Another organization's owner, on either address; and another event of the same one.
    const b = await event();
    expect((await refund(e, orderId, b.owner)).statusCode).toBe(404);
    expect((await refund(b, orderId)).statusCode).toBe(404);
    const otherEvent = await createFixtureEvent(pools.migrator, e.orgId, e.owner.id);
    const elsewhere = { ...e, base: `/v1/organizations/${e.orgId}/events/${otherEvent}` };
    expect((await refund(elsewhere, orderId)).statusCode).toBe(404);
    // An unpaid order.
    const type = await addType(e, 'Late', 50_000, 5);
    const unpaid = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
    const refused = await refund(e, (await orderOf(e, unpaid.reference)).id);
    expect(refused.json().error.details.reason).toBe('order_not_paid');
    expect(gateway.refunds.length).toBe(calls);

    expect((await refund(e, orderId, e.members.billing_admin)).statusCode).toBe(200);

    // The database alone keeps refunds apart: reading, starting, sending and refusing them.
    const client = await pools.app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.organization_id', $1, true)", [b.orgId]);
      expect((await client.query('SELECT id FROM eventhub.ticket_refund')).rows).toEqual([]);
      const started = await client.query<{ out_outcome: string }>(
        `SELECT out_outcome FROM eventhub.request_order_refund($1, $2, $3, 'in_memory', true)`,
        [e.eventId, orderId, b.owner.id],
      );
      expect(started.rows[0]!.out_outcome).toBe('not_found');
      const { rows } = await pools.migrator.query<{ id: string }>(
        'SELECT id FROM eventhub.ticket_refund WHERE order_id = $1',
        [orderId],
      );
      const r = await client.query<{ result: string }>(
        `SELECT eventhub.refuse_order_refund($1, 'refused') AS result`,
        [rows[0]!.id],
      );
      expect(r.rows[0]!.result).toBe('ignored');
      await client.query('ROLLBACK');
      await expect(
        client.query('SELECT eventhub.settle_order_refund($1, NULL, now())', [rows[0]!.id]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      client.release();
    }
  });

  describe('of a cancelled event (ADR-0084)', () => {
    interface Refunds {
      toRefund: { orders: number; amountRupiah: number };
      underWay: number;
      refunded: number;
      failed: number;
      elsewhere: number;
    }
    interface Run {
      runStartedAt: string;
      remaining: number;
      stopped: string | null;
      refunds: Refunds;
    }
    const cancel = (e: E) =>
      pools.migrator.query(
        `UPDATE eventhub.event
            SET cancelled_at = now(), cancelled_by = $2, cancellation_reason = 'Flooded'
          WHERE id = $1`,
        [e.eventId, e.owner.id],
      );
    const step = (e: E, runStartedAt?: string, as = e.owner, on = app) =>
      call(
        {
          method: 'POST',
          url: `${e.base}/refunds`,
          headers: auth(as),
          payload: runStartedAt ? { runStartedAt } : {},
        },
        on,
      );
    async function run(e: E, runStartedAt?: string) {
      const res = await step(e, runStartedAt);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<Run>();
    }
    const progress = async (e: E, as = e.owner) =>
      call({ method: 'GET', url: `${e.base}/refunds`, headers: auth(as) });

    /** An event with `count` paid orders of one ticket each, then cancelled. */
    async function cancelledWith(count: number, roles: string[] = []) {
      const e = await event(roles);
      await selling(e);
      const type = await addType(e, 'Regular', 100_000, 50);
      const references: string[] = [];
      for (let i = 0; i < count; i++) {
        const o = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
        await pay(o.reference);
        references.push(o.reference);
      }
      return { e, type, references };
    }

    it('refunds every paid order, a few per call, each exactly once', async () => {
      const { e, type, references } = await cancelledWith(12);
      // Not paid: nothing to give back.
      await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
      const early = await step(e);
      expect(early.statusCode).toBe(409);
      expect(early.json().error.details.reason).toBe('event_not_cancelled');
      await cancel(e);
      expect((await progress(e)).json()).toEqual({
        toRefund: { orders: 12, amountRupiah: 1_200_000 },
        underWay: 0,
        refunded: 0,
        failed: 0,
        repayDirectly: { orders: 0, amountRupiah: 0 },
        elsewhere: 0,
      });

      const calls = gateway.refunds.length;
      const first = await run(e);
      expect(first).toMatchObject({ remaining: 2, stopped: null, refunds: { underWay: 10 } });
      const second = await run(e, first.runStartedAt);
      expect(second).toMatchObject({
        remaining: 0,
        stopped: null,
        refunds: { toRefund: { orders: 0, amountRupiah: 0 }, underWay: 12 },
      });
      // Again, from the start: nothing more is sent.
      expect((await run(e)).remaining).toBe(0);
      const sent = gateway.refunds.slice(calls);
      expect(sent).toHaveLength(12);
      expect(new Set(sent.map((r) => r.providerCheckoutId)).size).toBe(12);

      const [ticket] = await ticketsOf(references[0]!);
      expect((await ticketAction(e, ticket!.id, 'check-in')).statusCode).toBe(409);
      for (const r of sent) await providerSays('refund_succeeded', r.reference);
      expect((await progress(e)).json()).toMatchObject({ underWay: 0, refunded: 12 });
      const audited = await refundAudit(e);
      expect(audited.filter((a) => a === 'ticket_order.refund_requested')).toHaveLength(12);
    });

    it('lets two people run it at once without refunding anyone twice', async () => {
      const { e } = await cancelledWith(6);
      await cancel(e);
      const calls = gateway.refunds.length;
      const both = await Promise.all([run(e), run(e)]);
      expect(both.map((r) => r.stopped)).toEqual([null, null]);
      expect((await progress(e)).json()).toMatchObject({ toRefund: { orders: 0 }, underWay: 6 });
      // The two may send the same refund, but only under one reference per order.
      const references = gateway.refunds.slice(calls).map((r) => r.reference);
      expect(new Set(references).size).toBe(6);
    });

    it('stops when the balance runs out or the provider is silent, and carries on later', async () => {
      const { e } = await cancelledWith(3);
      await cancel(e);
      const calls = gateway.refunds.length;
      gateway.failNext = new RefundRefused('insufficient_balance');
      const broke = await run(e);
      expect(broke).toMatchObject({
        remaining: 2,
        stopped: 'insufficient_balance',
        refunds: { toRefund: { orders: 3 }, failed: 1 },
      });
      expect(gateway.refunds.length).toBe(calls + 1);

      gateway.failNext = new Error('connection reset');
      const silent = await run(e);
      expect(silent).toMatchObject({
        stopped: 'payment_provider_unavailable',
        refunds: { toRefund: { orders: 3 }, underWay: 0 },
      });
      const unanswered = lastReference();
      expect(await run(e)).toMatchObject({
        remaining: 0,
        stopped: null,
        refunds: { toRefund: { orders: 0 }, underWay: 3, failed: 0 },
      });
      // The unanswered refund went out again under its own reference.
      expect(gateway.refunds.filter((r) => r.reference === unanswered)).toHaveLength(2);
    });

    it('goes past an order the provider refuses, and tries it again only in a new run', async () => {
      const { e } = await cancelledWith(3);
      await cancel(e);
      gateway.failNext = new RefundRefused('refused');
      const first = await run(e);
      expect(first).toMatchObject({
        remaining: 0,
        stopped: null,
        refunds: { toRefund: { orders: 1 }, underWay: 2, failed: 1 },
      });
      const calls = gateway.refunds.length;
      await run(e, first.runStartedAt);
      expect(gateway.refunds.length).toBe(calls);
      expect((await run(e)).refunds).toMatchObject({ toRefund: { orders: 0 }, underWay: 3 });
    });

    it('sets aside what the provider can never refund, and does not ask again (ADR-0091)', async () => {
      const { e, references } = await cancelledWith(3);
      await cancel(e);
      gateway.failNext = new RefundRefused('not_refundable');
      expect(await run(e)).toMatchObject({
        remaining: 0,
        stopped: null,
        refunds: {
          toRefund: { orders: 0, amountRupiah: 0 },
          underWay: 2,
          failed: 0,
          repayDirectly: { orders: 1, amountRupiah: 100_000 },
        },
      });
      const calls = gateway.refunds.length;
      expect(await run(e)).toMatchObject({
        remaining: 0,
        refunds: { repayDirectly: { orders: 1 } },
      });
      expect(gateway.refunds.length).toBe(calls);
      // An ordinary refusal is still to refund, not to repay.
      const other = await cancelledWith(1);
      await cancel(other.e);
      gateway.failNext = new RefundRefused('refused');
      expect((await run(other.e)).refunds).toMatchObject({
        toRefund: { orders: 1 },
        failed: 1,
        repayDirectly: { orders: 0, amountRupiah: 0 },
      });
      // The order stays paid, says why, and its ticket is not on hold.
      const orders = await Promise.all(references.map((r) => orderOf(e, r)));
      const stuck = orders.filter((o) => o.status === 'paid');
      expect(stuck).toHaveLength(1);
      expect(stuck[0]!.refund).toMatchObject({
        status: 'failed',
        failureReason: 'not_refundable',
      });
      const [ticket] = await ticketsOf(stuck[0]!.reference);
      const { rows } = await pools.migrator.query<{ voided_at: Date | null }>(
        'SELECT voided_at FROM eventhub.admission_ticket WHERE id = $1',
        [ticket!.id],
      );
      expect(rows[0]!.voided_at).toBeNull();
    });

    it('is for Owners and billing admins of that organization, when refunds are on', async () => {
      const roles = ['admin', 'event_manager', 'registration_manager', 'viewer', 'billing_admin'];
      const { e } = await cancelledWith(1, roles);
      await cancel(e);
      for (const role of roles.slice(0, 4)) {
        expect((await step(e, undefined, e.members[role])).statusCode, role).toBe(403);
        expect((await progress(e, e.members[role])).statusCode, role).toBe(403);
      }
      const b = await event();
      expect((await step(e, undefined, b.owner)).statusCode).toBe(404);
      expect((await progress(e, b.owner)).statusCode).toBe(404);
      const crossed = { ...e, base: `/v1/organizations/${b.orgId}/events/${e.eventId}` };
      expect((await step(crossed, undefined, b.owner)).statusCode).toBe(404);
      expect((await progress(crossed, b.owner)).statusCode).toBe(404);
      const off = await step(e, undefined, e.owner, noRule);
      expect(off.json().error.details.reason).toBe('refunds_unavailable');
      const done = await step(e, undefined, e.members.billing_admin);
      expect(done.json()).toMatchObject({ remaining: 0, refunds: { underWay: 1 } });
      expect(done.body).not.toMatch(/Ayu|@example/);
    });
  });
});
