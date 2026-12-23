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
import { runRetentionOnce } from '../../apps/worker/src/retention.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0086';
const SITE = 'https://{handle}.events.example.test';

interface Order {
  id: string;
  reference: string;
  status: string;
}

/** How long ticket orders are kept (ADR-0086). */
describe('order retention', () => {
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
    app.inject({ ...opts, remoteAddress: `10.86.${Math.floor(++ip / 250)}.${ip % 250}` });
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

  /** Runs passes until no order is due any more (other test files may leave some). */
  async function sweep() {
    for (let i = 0; i < 20; i++) {
      const pass = await runRetentionOnce(pools.worker, { batchSize: 500 });
      if (Object.values(pass.orders).every((n) => n === 0)) return;
    }
  }
  /** Moves an order's payment, and its event, into the past. */
  async function paidAgo(e: E, orderId: string, ago: string) {
    await pools.migrator.query(
      // The hold ended back then too, so a paid order must not pass for an unpaid one.
      `UPDATE eventhub.ticket_order SET paid_at = now() - $2::interval,
              expires_at = now() - $2::interval, hold_until = now() - $2::interval
        WHERE id = $1`,
      [orderId, ago],
    );
    await pools.migrator.query(
      `UPDATE eventhub.event SET lifecycle = 'ended', starts_at = now() - $2::interval,
              ends_at = now() - $2::interval + interval '1 hour' WHERE id = $1`,
      [e.eventId, ago],
    );
  }
  const row = async (reference: string) =>
    (
      await pools.migrator.query<{
        buyer_name: string | null;
        buyer_email: string | null;
        personal_data_erased_at: Date | null;
        amount_rupiah: string;
      }>('SELECT * FROM eventhub.ticket_order WHERE reference = $1', [reference])
    ).rows[0];
  const childRows = async (orderId: string) => {
    const { rows } = await pools.migrator.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM eventhub.ticket_order_line WHERE order_id = $1)
             + (SELECT count(*) FROM eventhub.admission_ticket WHERE order_id = $1)
             + (SELECT count(*) FROM eventhub.ticket_refund WHERE order_id = $1))::int AS n`,
      [orderId],
    );
    return rows[0]!.n;
  };
  const audits = async (e: E, action: string) =>
    (
      await pools.migrator.query<{ metadata: Record<string, unknown>; target_id: string }>(
        `SELECT metadata, target_id FROM eventhub.audit_event
          WHERE organization_id = $1 AND action = $2`,
        [e.orgId, action],
      )
    ).rows;

  /** An order that was never paid, whose hold ended or was closed `ago`. */
  async function unpaid(ago: string, closed: boolean) {
    const e = await event();
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const o = await order(e, [{ ticketTypeId: type.id, quantity: 1 }]);
    await pools.migrator.query(
      closed
        ? `UPDATE eventhub.ticket_order SET status = 'expired', closed_at = now() - $2::interval
            WHERE reference = $1`
        : `UPDATE eventhub.ticket_order SET expires_at = now() - $2::interval,
                  hold_until = now() - $2::interval WHERE reference = $1`,
      [o.reference, ago],
    );
    return { e, ...o };
  }

  it('deletes unpaid orders 30 days after they closed, webhook or not', async () => {
    const old = [await unpaid('31 days', true), await unpaid('31 days', false)];
    const recent = [await unpaid('29 days', true), await unpaid('29 days', false)];
    await sweep();
    for (const o of old) {
      expect(await row(o.reference)).toBeUndefined();
      expect(await audits(o.e, 'retention.unpaid_orders_deleted')).toEqual([
        { metadata: { orders: 1 }, target_id: o.e.eventId },
      ]);
      const status = await call({ method: 'GET', url: `/v1/public/orders/${o.reference}` });
      expect(status.statusCode).toBe(404);
    }
    for (const o of recent) expect((await row(o.reference))!.buyer_email).toBe(o.email);
  });

  it('removes the buyer five years after payment and keeps the amounts', async () => {
    const before = await paidOrder(2);
    const after = await paidOrder(2);
    await paidAgo(before.e, before.orderId, '4 years 11 months');
    await paidAgo(after.e, after.orderId, '5 years 1 day');
    await sweep();
    expect(await row(before.reference)).toMatchObject({
      buyer_name: 'Ayu Lestari',
      personal_data_erased_at: null,
    });
    expect(await row(after.reference)).toMatchObject({
      buyer_name: null,
      buyer_email: null,
      personal_data_erased_at: expect.any(Date),
      amount_rupiah: '200000',
    });
    expect(await childRows(after.orderId)).toBe(3);
    expect(await orderOf(after.e, after.reference)).toMatchObject({
      buyerName: null,
      buyerEmail: null,
      status: 'paid',
      amountRupiah: 200_000,
    });
    const trail = await audits(after.e, 'retention.order_buyers_erased');
    expect(trail).toEqual([{ metadata: { orders: 1 }, target_id: after.e.eventId }]);
  });

  it('deletes a paid order with everything in it after ten years', async () => {
    const before = await paidOrder(1);
    const after = await paidOrder(2);
    await paidAgo(before.e, before.orderId, '9 years 11 months');
    await paidAgo(after.e, after.orderId, '10 years 1 day');
    await sweep();
    expect(await row(before.reference)).toMatchObject({ amount_rupiah: '100000' });
    expect(await row(after.reference)).toBeUndefined();
    expect(await childRows(after.orderId)).toBe(0);
    expect(await audits(after.e, 'retention.paid_orders_deleted')).toEqual([
      { metadata: { orders: 1 }, target_id: after.e.eventId },
    ]);
    // Orders of the same age in the same pass are deleted, not reported as erased first.
    expect(await audits(after.e, 'retention.order_buyers_erased')).toEqual([]);
  });

  it('counts the ten years from a later refund, and deletes the refund with the order', async () => {
    const { e, orderId, reference } = await paidOrder(1);
    await askRefund(e, orderId);
    await refundEnds(orderId, 'refund_succeeded');
    await paidAgo(e, orderId, '10 years 1 month');
    const refundedAgo = (ago: string) =>
      pools.migrator.query(
        'UPDATE eventhub.ticket_order SET refunded_at = now() - $2::interval WHERE id = $1',
        [orderId, ago],
      );
    await refundedAgo('9 years 11 months');
    await sweep();
    expect(await row(reference)).toBeDefined();
    await refundedAgo('10 years 1 day');
    await sweep();
    expect(await row(reference)).toBeUndefined();
    expect(await childRows(orderId)).toBe(0);
  });

  it('waits for a refund under way, and for the event to be over', async () => {
    const refunding = await paidOrder(1);
    await askRefund(refunding.e, refunding.orderId);
    await paidAgo(refunding.e, refunding.orderId, '11 years');
    const ahead = await paidOrder(1);
    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET paid_at = now() - interval '11 years' WHERE id = $1`,
      [ahead.orderId],
    );
    await sweep();
    for (const o of [refunding, ahead]) {
      expect((await row(o.reference))!.buyer_email).toBe(o.email);
    }
  });

  it('follows its own clock, not the attendee setting, and still tells a refunded buyer', async () => {
    const { e, orderId, reference, email } = await paidOrder(1);
    await paidAgo(e, orderId, '2 years');
    await sweep();
    const { rows } = await pools.migrator.query<{ email: string | null }>(
      'SELECT email FROM eventhub.registration WHERE event_id = $1',
      [e.eventId],
    );
    expect(rows).toEqual([{ email: null }]);
    expect((await row(reference))!.buyer_email).toBe(email);
    await askRefund(e, orderId);
    await refundEnds(orderId, 'refund_succeeded');
    await drain(() => mails(email, 'order_refunded').length > 0);
    expect(mails(email, 'order_refunded')).toHaveLength(1);
  });

  it('a refund after the buyer was removed works, and writes to nobody', async () => {
    const { e, orderId, reference } = await paidOrder(1);
    await paidAgo(e, orderId, '6 years');
    await sweep();
    await askRefund(e, orderId);
    await refundEnds(orderId, 'refund_succeeded');
    expect((await orderOf(e, reference)).status).toBe('refunded');
    const sent = inbox.sent.length;
    await drain(() => false);
    expect(inbox.sent.slice(sent).filter((m) => m.template === 'order_refunded')).toEqual([]);
    const { rows } = await pools.migrator.query<{ status: string }>(
      `SELECT status FROM eventhub.outbox_event
        WHERE organization_id = $1 AND event_type = 'ticket_order.refunded'`,
      [e.orgId],
    );
    expect(rows).toEqual([{ status: 'published' }]);
  });

  it('records a payment for an order that was already deleted', async () => {
    const o = await unpaid('31 days', true);
    const { rows: was } = await pools.migrator.query<{ provider_checkout_id: string }>(
      'SELECT provider_checkout_id FROM eventhub.ticket_order WHERE reference = $1',
      [o.reference],
    );
    await sweep();
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'paid',
      reference: o.reference,
      checkout_id: was[0]!.provider_checkout_id,
      amount: 100_000,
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
    expect(res.statusCode).toBe(204);
    const { rows } = await pools.migrator.query<{ metadata: unknown }>(
      `SELECT metadata FROM eventhub.audit_event
        WHERE action = 'ticket_order.payment_without_order' AND metadata->>'reference' = $1`,
      [o.reference],
    );
    expect(rows).toEqual([
      { metadata: { provider: 'in_memory', reference: o.reference, paidAmountRupiah: 100_000 } },
    ]);
  });

  it('works in batches, keeps the row shape, and only the worker may run it', async () => {
    const orders = [await unpaid('40 days', true), await unpaid('40 days', true)];
    const first = await runRetentionOnce(pools.worker, { batchSize: 1 });
    expect(first.orders.unpaid_orders_deleted).toBe(1);
    await sweep();
    for (const o of orders) expect(await row(o.reference)).toBeUndefined();
    await expect(
      pools.app.query('SELECT * FROM eventhub.retention_ticket_orders(10)'),
    ).rejects.toThrow(/permission denied/);
    const { orderId } = await paidOrder(1);
    await expect(
      pools.migrator.query('UPDATE eventhub.ticket_order SET buyer_email = NULL WHERE id = $1', [
        orderId,
      ]),
    ).rejects.toThrow(/ticket_order_erasure_shape/);
    await expect(
      pools.migrator.query(
        'UPDATE eventhub.ticket_order SET personal_data_erased_at = now() WHERE id = $1',
        [orderId],
      ),
    ).rejects.toThrow(/ticket_order_erasure_shape/);
  });
});
