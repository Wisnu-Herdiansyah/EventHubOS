import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import {
  InMemoryEmailSender,
  InMemoryPaymentGateway,
  type Refund,
  type RefundRequest,
} from '@eventhub/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import { setPlatformStaff } from '../../apps/api/src/modules/platform/staff-admin.ts';
import { sendPaymentAlertConsumer } from '../../apps/worker/src/consumers/send-payment-alert-email.ts';
import { sendSecondPaymentReturnedConsumer } from '../../apps/worker/src/consumers/send-second-payment-returned-email.ts';
import { sendSecondPaymentConsumer } from '../../apps/worker/src/consumers/send-second-payment-email.ts';
import { OutboxDispatchPublisher } from '../../apps/worker/src/outbox-dispatch-publisher.ts';
import { relayOnce } from '../../apps/worker/src/outbox-relay.ts';
import { raisePaymentAlertsOnce } from '../../apps/worker/src/payment-alerts.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0089';
const APP = 'https://admin.example.test';

/** Fails refund calls while `silent`, as a provider that does not answer. */
class QuietGateway extends InMemoryPaymentGateway {
  silent = false;
  override async createRefund(request: RefundRequest): Promise<Refund> {
    if (this.silent) throw new Error('timeout');
    return super.createRefund(request);
  }
}

interface Alert {
  id: string;
  kind: string;
  organizationName: string | null;
  eventName: string | null;
  reference: string;
  providerPaymentId: string | null;
  expectedAmountRupiah: number | null;
  reportedAmountRupiah: number | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  note: string | null;
  moneyReturned: boolean | null;
}

/** EventHub staff hear about payments and refunds that need a person (ADR-0089). */
describe('payment alerts', () => {
  const pools = createTestPools();
  const gateway = new QuietGateway(SIGNING_KEY);
  const inbox = new InMemoryEmailSender();
  const publisher = new OutboxDispatchPublisher(pools.worker, [
    sendPaymentAlertConsumer(inbox, { appBaseUrl: APP }),
    sendSecondPaymentConsumer(inbox),
    sendSecondPaymentReturnedConsumer(inbox),
  ]);
  let app: FastifyInstance;
  let staff: FixtureUser;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.89.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const drain = async () => {
    for (let i = 0; i < 10; i++) {
      await relayOnce(pools.worker, publisher, { batchSize: 100, maxAttempts: 5 });
    }
  };
  const withMfa = (u: FixtureUser) =>
    pools.migrator.query(
      `INSERT INTO eventhub.auth_mfa_factor (user_id, secret_sealed, status, activated_at)
       VALUES ($1, $2, 'active', now())`,
      [u.id, randomBytes(40)],
    );
  async function staffMember(mfa = true) {
    const u = await createFixtureUser(pools.migrator);
    await setPlatformStaff(pools.migrator, { action: 'grant', email: u.email, operator: 'Test' });
    if (mfa) await withMfa(u);
    return u;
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
        publicSiteUrl: 'https://{handle}.events.example.test',
      },
    });
    staff = await staffMember();
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  /** A published public event. */
  async function event() {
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
    const slug = rows[0]!.slug;
    const base = `/v1/organizations/${orgId}/events/${eventId}`;
    return {
      owner,
      orgId,
      eventId,
      handle,
      slug,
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

  async function deliver(message: object) {
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      occurred_at: new Date().toISOString(),
      ...message,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const send = () =>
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
    expect((await send()).statusCode).toBe(204);
    return send;
  }
  const checkoutOf = async (reference: string) =>
    (
      await pools.migrator.query<{ id: string; checkout: string }>(
        `SELECT id, provider_checkout_id AS checkout FROM eventhub.ticket_order
          WHERE reference = $1`,
        [reference],
      )
    ).rows[0]!;
  /** An order of two 100,000 tickets, awaiting payment. */
  async function newOrder() {
    const e = await event();
    await selling(e);
    const type = await addType(e, 'Regular', 100_000, 10);
    const o = await order(e, [{ ticketTypeId: type.id, quantity: 2 }]);
    const { id, checkout } = await checkoutOf(o.reference);
    const paid = (over: object = {}) =>
      deliver({
        type: 'paid',
        reference: o.reference,
        checkout_id: checkout,
        amount: 200_000,
        ...over,
      });
    return { e, ...o, orderId: id, paid };
  }
  const refund = (e: E, orderId: string) =>
    call({
      method: 'POST',
      url: `${e.base}/orders/${orderId}/refund`,
      headers: { ...auth(e.owner), ...idem() },
    });
  const refundOf = async (orderId: string) =>
    (
      await pools.migrator.query<{ id: string; reference: string }>(
        `SELECT id, reference FROM eventhub.ticket_refund WHERE order_id = $1
          ORDER BY requested_at DESC LIMIT 1`,
        [orderId],
      )
    ).rows[0]!;
  const refundWebhook = async (
    reference: string,
    outcome: 'refund_succeeded' | 'refund_failed',
    over: object = {},
  ) =>
    deliver({
      ...(JSON.parse(gateway.refundWebhookFor(reference, outcome, new Date()).body) as object),
      id: `evt_${randomUUID()}`,
      ...over,
    });
  const list = (as: FixtureUser, status = 'open') =>
    call({ method: 'GET', url: `/v1/platform/payment-alerts?status=${status}`, headers: auth(as) });
  const alertsFor = async (reference: string, status = 'open') => {
    const res = await list(staff, status);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: Alert[] }>().data.filter((a) => a.reference === reference);
  };
  const resolve = (id: string, note: string, as = staff, key = idem(), moneyReturned?: boolean) =>
    call({
      method: 'POST',
      url: `/v1/platform/payment-alerts/${id}/resolve`,
      headers: { ...auth(as), ...key },
      payload: { note, ...(moneyReturned === undefined ? {} : { moneyReturned }) },
    });
  const mailsAbout = (text: string, to = staff.email) =>
    inbox.sent.filter(
      (m) => m.to === to && m.template === 'payment_alert' && m.text.includes(text),
    );
  const age = (refundId: string, interval: string) =>
    pools.migrator.query(
      'UPDATE eventhub.ticket_refund SET requested_at = now() - $2::interval WHERE id = $1',
      [refundId, interval],
    );

  it('raises nothing when a payment and its refund go as they should', async () => {
    const o = await newOrder();
    await o.paid();
    expect((await refund(o.e, o.orderId)).statusCode).toBeLessThan(300);
    const r = await refundOf(o.orderId);
    await refundWebhook(r.reference, 'refund_succeeded');
    expect(await alertsFor(o.reference)).toEqual([]);
    expect(await alertsFor(r.reference)).toEqual([]);
  });

  it('tells staff about money for an order that is not here, once per payment', async () => {
    const reference = `ord-${randomUUID().replaceAll('-', '')}`;
    const again = await deliver({
      type: 'paid',
      reference,
      checkout_id: 'chk_gone',
      amount: 75_000,
    });
    expect((await again()).statusCode).toBe(204);
    // Not money: nothing to alert about.
    await deliver({
      type: 'expired',
      reference: `ord-${'e'.repeat(32)}`,
      checkout_id: 'chk_gone',
      amount: 1,
    });
    expect(await alertsFor(`ord-${'e'.repeat(32)}`)).toEqual([]);
    expect(await alertsFor(reference)).toMatchObject([
      {
        kind: 'payment_without_order',
        organizationName: null,
        eventName: null,
        expectedAmountRupiah: null,
        reportedAmountRupiah: 75_000,
      },
    ]);
    await drain();
    const sent = mailsAbout(reference);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('Payment alert: Payment for an order that is not here');
    expect(sent[0]!.text).toContain('Rp 75.000');
    expect(sent[0]!.text).toContain(`${APP}/platform#payment-alerts-heading`);
  });

  it('emails only current staff with two-step verification', async () => {
    const noMfa = await staffMember(false);
    const former = await staffMember();
    await setPlatformStaff(pools.migrator, {
      action: 'revoke',
      email: former.email,
      operator: 'Test',
    });
    const o = await newOrder();
    await o.paid({ amount: 150_000 });
    await drain();
    expect(mailsAbout(o.reference)).toHaveLength(1);
    for (const u of [noMfa, former, o.e.owner]) {
      expect(mailsAbout(o.reference, u.email)).toEqual([]);
    }
  });

  it('shows a wrong amount without the buyer, and closes it once the order is refunded', async () => {
    const o = await newOrder();
    await o.paid({ amount: 150_000 });
    const res = await list(staff);
    expect(res.body).not.toContain(o.email);
    expect(res.body).not.toContain('Ayu Lestari');
    expect(await alertsFor(o.reference)).toMatchObject([
      {
        kind: 'amount_mismatch',
        organizationName: expect.any(String) as string,
        eventName: expect.any(String) as string,
        expectedAmountRupiah: 200_000,
        reportedAmountRupiah: 150_000,
      },
    ]);
    await refund(o.e, o.orderId);
    const r = await refundOf(o.orderId);
    await refundWebhook(r.reference, 'refund_failed');
    expect(await alertsFor(o.reference)).toHaveLength(1);
    await refund(o.e, o.orderId);
    await refundWebhook((await refundOf(o.orderId)).reference, 'refund_succeeded');
    expect(await alertsFor(o.reference)).toEqual([]);
    expect(await alertsFor(o.reference, 'resolved')).toMatchObject([
      { resolvedBy: null, note: null, resolvedAt: expect.any(String) as string },
    ]);
  });

  it('raises a payment through another checkout, but not one that merely expired there', async () => {
    const o = await newOrder();
    await deliver({
      type: 'expired',
      reference: o.reference,
      checkout_id: 'chk_other',
      amount: 200_000,
    });
    expect(await alertsFor(o.reference)).toEqual([]);
    await o.paid({ checkout_id: 'chk_other' });
    expect(await alertsFor(o.reference)).toMatchObject([{ kind: 'checkout_mismatch' }]);
  });

  it('raises a second payment once, names it, and leaves the order alone (ADR-0093)', async () => {
    const o = await newOrder();
    await o.paid({ payment_id: 'pay_first' });
    // The same payment reported again, or one the provider does not name.
    await o.paid({ payment_id: 'pay_first' });
    await o.paid();
    expect(await alertsFor(o.reference)).toEqual([]);

    const [b, c] = [`pay_${randomUUID()}`, `pay_${randomUUID()}`];
    const again = await o.paid({ payment_id: b });
    await again();
    await o.paid({ payment_id: b }); // another event about the same payment
    // Still noticed once the order is refunded, whatever the amount.
    await refund(o.e, o.orderId);
    await refundWebhook((await refundOf(o.orderId)).reference, 'refund_succeeded');
    await o.paid({ payment_id: c, amount: 1_000 });
    const alerts = await alertsFor(o.reference);
    expect(alerts).toMatchObject([
      { kind: 'second_payment', providerPaymentId: b, reportedAmountRupiah: 200_000 },
      { kind: 'second_payment', providerPaymentId: c, reportedAmountRupiah: 1_000 },
    ]);
    expect(alerts[0]).toMatchObject({ expectedAmountRupiah: 200_000, note: null });
    expect((await list(staff)).body).not.toContain(o.email);

    const { rows } = await pools.migrator.query(
      `SELECT o.status, o.provider_payment_id, o.paid_amount_rupiah::int AS paid,
              (SELECT count(*)::int FROM eventhub.admission_ticket t WHERE t.order_id = o.id) AS tickets,
              (SELECT count(*)::int FROM eventhub.audit_event a
                WHERE a.target_id = o.id AND a.organization_id = o.organization_id
                  AND a.action = 'ticket_order.second_payment') AS audits
         FROM eventhub.ticket_order o WHERE o.id = $1`,
      [o.orderId],
    );
    expect(rows).toEqual([
      { status: 'paid', provider_payment_id: 'pay_first', paid: 200_000, tickets: 2, audits: 2 },
    ]);
    await drain();
    expect(mailsAbout(`Payment ID to return: ${b}`)).toHaveLength(1);
    expect(mailsAbout(b)[0]!.subject).toBe('Payment alert: Order paid twice');
  });

  it('tells the buyer once per second payment, and whether their tickets work (ADR-0094)', async () => {
    const mine = (email: string) =>
      inbox.sent.filter((m) => m.to === email && m.template === 'second_payment');
    const STILL = 'The tickets you already have still work.';
    const o = await newOrder();
    await o.paid({ payment_id: 'pay_1' });
    await o.paid({ payment_id: 'pay_1' });
    await drain();
    expect(mine(o.email)).toEqual([]);

    const second = `pay_${randomUUID()}`;
    const again = await o.paid({ payment_id: second, amount: 175_000 });
    await again();
    await o.paid({ payment_id: second });
    await drain();
    expect(mine(o.email)).toHaveLength(1);
    const { subject, text } = mine(o.email)[0]!;
    expect(subject).toMatch(/^We received a second payment: /);
    expect(text).toContain('Hello Ayu Lestari,');
    expect(text).toContain('another payment of Rp 175.000');
    expect(text).toContain('Please do not pay again.');
    expect(text).toContain(STILL);
    expect(text).toContain(`Order reference: ${o.reference}`);
    expect(text).not.toContain(second);
    expect(text).not.toMatch(/https?:/);

    // While a refund is under way the tickets are on hold.
    await refund(o.e, o.orderId);
    await o.paid({ payment_id: `pay_${randomUUID()}` });
    await drain();
    expect(mine(o.email)).toHaveLength(2);
    expect(mine(o.email)[1]!.text).not.toContain(STILL);

    // A wrong amount waits for review, so there are no tickets.
    const wrong = await newOrder();
    await wrong.paid({ amount: 150_000, payment_id: 'pay_1' });
    await wrong.paid({ payment_id: `pay_${randomUUID()}` });
    await drain();
    expect(mine(wrong.email)).toHaveLength(1);
    expect(mine(wrong.email)[0]!.text).not.toContain(STILL);

    // Another organization cannot read it, nor can the API's role.
    const a = (await alertsFor(wrong.reference)).find((x) => x.kind === 'second_payment');
    const details = (pool: typeof pools.app, org: string) =>
      pool.query('SELECT * FROM eventhub.second_payment_details($1, $2)', [a!.id, org]);
    expect((await details(pools.worker, wrong.e.orgId)).rows).toHaveLength(1);
    expect((await details(pools.worker, o.e.orgId)).rows).toEqual([]);
    await expect(details(pools.app, wrong.e.orgId)).rejects.toThrow(/permission denied/);
  });

  it('writes to nobody once the buyer is removed, and still alerts staff (ADR-0094)', async () => {
    const o = await newOrder();
    await o.paid({ payment_id: 'pay_1' });
    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET buyer_email = NULL, buyer_name = NULL,
              personal_data_erased_at = now() WHERE id = $1`,
      [o.orderId],
    );
    const sent = inbox.sent.length;
    await o.paid({ payment_id: `pay_${randomUUID()}` });
    await drain();
    expect(inbox.sent.slice(sent).filter((m) => m.template === 'second_payment')).toEqual([]);
    expect(mailsAbout(o.reference)).toHaveLength(1);
  });

  it('shows the organizer their order’s second payments, without what is internal (ADR-0095)', async () => {
    const o = await newOrder();
    const orders = async (e: E, as = e.owner) => {
      const res = await call({ method: 'GET', url: `${e.base}/orders`, headers: auth(as) });
      return { status: res.statusCode, body: res.body, data: res.json<{ data: unknown[] }>().data };
    };
    await o.paid({ payment_id: 'pay_1' });
    await o.paid({ payment_id: 'pay_1' });
    expect((await orders(o.e)).data).toMatchObject([{ status: 'paid', secondPayments: [] }]);

    const [b, c] = [`pay_${randomUUID()}`, `pay_${randomUUID()}`];
    await o.paid({ payment_id: b });
    await o.paid({ payment_id: c, amount: 175_000 });
    const first = (await alertsFor(o.reference)).find((a) => a.providerPaymentId === b)!;
    expect(
      (await resolve(first.id, 'Returned it at the provider.', staff, idem(), true)).statusCode,
    ).toBe(200);
    // An alert of another kind is not a second payment.
    await deliver({ type: 'paid', reference: o.reference, checkout_id: 'chk_x', amount: 1_000 });
    expect((await alertsFor(o.reference)).map((a) => a.kind).sort()).toEqual([
      'checkout_mismatch',
      'second_payment',
    ]);
    // The event's other order has none of its own.
    const vip = await addType(o.e, 'VIP', 300_000, 5);
    const neighbour = await order(o.e, [{ ticketTypeId: vip.id, quantity: 1 }]);
    const seen = await orders(o.e);
    const secondOf = (reference: string) =>
      (seen.data as Array<{ reference: string; secondPayments: unknown }>).find(
        (x) => x.reference === reference,
      )!.secondPayments;
    expect(secondOf(neighbour.reference)).toEqual([]);
    const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) as string;
    // Exactly these fields: no note, no staff name, no payment ID.
    expect(secondOf(o.reference)).toEqual([
      { amountRupiah: 200_000, receivedAt: time, handled: true, returned: true },
      { amountRupiah: 175_000, receivedAt: time, handled: false, returned: null },
    ]);
    expect(seen.body).not.toContain(b);
    expect(seen.body).not.toContain('Returned it');

    // Another organization: neither through the API nor through the function.
    const other = await event();
    expect((await orders(o.e, other.owner)).status).toBe(404);
    const read = async (orgId: string | null) => {
      const client = await pools.app.connect();
      try {
        await client.query('BEGIN');
        if (orgId) {
          await client.query("SELECT set_config('app.organization_id', $1, true)", [orgId]);
        }
        const { rows } = await client.query<{ p: unknown[] }>(
          'SELECT eventhub.order_second_payments_v2($1) AS p',
          [o.orderId],
        );
        return rows[0]!.p.length;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await read(o.e.orgId)).toBe(2);
    expect(await read(other.orgId)).toBe(0);
    expect(await read(null)).toBe(0);
  });

  it('tells the buyer once staff say a second payment was returned (ADR-0098)', async () => {
    const back = (email: string) =>
      inbox.sent.filter((m) => m.to === email && m.template === 'second_payment_returned');
    const o = await newOrder();
    await o.paid({ payment_id: 'pay_1' });
    const [b, c] = [`pay_${randomUUID()}`, `pay_${randomUUID()}`];
    await o.paid({ payment_id: b, amount: 175_000 });
    await o.paid({ payment_id: c });
    const alertOf = async (payment: string, status = 'open') =>
      (await alertsFor(o.reference, status)).find((a) => a.providerPaymentId === payment)!;
    const first = await alertOf(b);
    expect(first.moneyReturned).toBeNull();

    // The answer is required, and nothing happens without it.
    const missing = await resolve(first.id, 'Sent back');
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.details.fields).toMatchObject([{ path: 'moneyReturned' }]);
    expect(await alertOf(b)).toBeTruthy();

    const key = idem();
    const note = 'Sent back, internal case 12';
    expect((await resolve(first.id, note, staff, key, true)).statusCode).toBe(200);
    expect((await resolve(first.id, note, staff, key, true)).statusCode).toBe(200);
    expect((await resolve(first.id, note, staff, idem(), true)).statusCode).toBe(409);
    await drain();
    expect(back(o.email)).toHaveLength(1);
    const { subject, text } = back(o.email)[0]!;
    expect(subject).toMatch(/^Your second payment was returned: /);
    expect(text).toContain('Hello Ayu Lestari,');
    expect(text).toContain('returned your second payment of Rp 175.000');
    expect(text).toContain('your tickets are not affected');
    expect(text).toContain(`Order reference: ${o.reference}`);
    for (const hidden of [b, note, staff.email]) expect(text).not.toContain(hidden);
    expect(text).not.toMatch(/https?:/);
    expect(await alertOf(b, 'resolved')).toMatchObject({ moneyReturned: true, note });

    // Not returned: handled, and no email.
    expect(
      (await resolve((await alertOf(c)).id, 'Buyer keeps it', staff, idem(), false)).statusCode,
    ).toBe(200);
    await drain();
    expect(back(o.email)).toHaveLength(1);
    expect(await alertOf(c, 'resolved')).toMatchObject({ moneyReturned: false });
    const audits = await pools.migrator.query(
      `SELECT organization_id, actor_type, metadata FROM eventhub.audit_event
        WHERE action = 'ticket_order.second_payment_returned' AND target_id = $1`,
      [o.orderId],
    );
    expect(audits.rows).toEqual([
      {
        organization_id: o.e.orgId,
        actor_type: 'platform_support',
        metadata: { amountRupiah: 175_000 },
      },
    ]);

    // The worker reads only what was returned, for the right organization; the API's role never.
    const details = async (alert: string, org: string) =>
      (
        await pools.worker.query('SELECT * FROM eventhub.second_payment_returned_details($1, $2)', [
          alert,
          org,
        ])
      ).rows.length;
    expect(await details(first.id, o.e.orgId)).toBe(1);
    expect(await details(first.id, (await event()).orgId)).toBe(0);
    expect(await details((await alertOf(c, 'resolved')).id, o.e.orgId)).toBe(0);
    await expect(
      pools.app.query('SELECT * FROM eventhub.second_payment_returned_details($1, $2)', [
        first.id,
        o.e.orgId,
      ]),
    ).rejects.toThrow(/permission denied/);
  });

  it('does not claim working tickets, or write to a removed buyer, about a returned payment (ADR-0098)', async () => {
    const back = (email: string) =>
      inbox.sent.filter((m) => m.to === email && m.template === 'second_payment_returned');
    const twice = async () => {
      const o = await newOrder();
      await o.paid({ payment_id: 'pay_1' });
      await o.paid({ payment_id: `pay_${randomUUID()}` });
      return { ...o, alert: (await alertsFor(o.reference))[0]! };
    };
    const refunded = await twice();
    await refund(refunded.e, refunded.orderId);
    await resolve(refunded.alert.id, 'Sent back', staff, idem(), true);
    await drain();
    expect(back(refunded.email)).toHaveLength(1);
    expect(back(refunded.email)[0]!.text).not.toContain('tickets');

    const removed = await twice();
    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET buyer_email = NULL, buyer_name = NULL,
              personal_data_erased_at = now() WHERE id = $1`,
      [removed.orderId],
    );
    await resolve(removed.alert.id, 'Sent back', staff, idem(), true);
    await drain();
    expect(back(removed.email)).toEqual([]);

    // Another kind takes no answer.
    const wrong = await newOrder();
    await wrong.paid({ amount: 1_000 });
    const [a] = await alertsFor(wrong.reference);
    expect((await resolve(a!.id, 'Sent back', staff, idem(), true)).statusCode).toBe(400);
    expect(await alertsFor(wrong.reference)).toHaveLength(1);
  });

  it('lets the previous API version close and read second payments during a deployment (ADR-0098)', async () => {
    const o = await newOrder();
    await o.paid({ payment_id: 'pay_1' });
    await o.paid({ payment_id: `pay_${randomUUID()}` });
    const [a] = await alertsFor(o.reference);
    const { rows } = await pools.app.query<{ outcome: string }>(
      `SELECT eventhub.platform_resolve_payment_alert($1, $2, 'x', 'c') AS outcome`,
      [staff.id, a!.id],
    );
    expect(rows).toEqual([{ outcome: 'resolved' }]);
    expect(await alertsFor(o.reference, 'resolved')).toMatchObject([{ moneyReturned: null }]);
    await drain();
    expect(
      inbox.sent.filter((m) => m.template === 'second_payment_returned' && m.to === o.email),
    ).toEqual([]);
  });

  it('raises a second payment while a wrong amount waits, and never without both IDs (ADR-0093)', async () => {
    const wrong = await newOrder();
    await wrong.paid({ amount: 150_000, payment_id: 'pay_wrong' });
    await wrong.paid({ payment_id: `pay_${randomUUID()}` });
    expect((await alertsFor(wrong.reference)).map((a) => a.kind).sort()).toEqual([
      'amount_mismatch',
      'second_payment',
    ]);
    const unnamed = await newOrder();
    await unnamed.paid();
    await unnamed.paid({ payment_id: `pay_${randomUUID()}` });
    expect(await alertsFor(unnamed.reference)).toEqual([]);

    // A repeated report is no second payment, whatever its event ID.
    const { checkout } = await checkoutOf(wrong.reference);
    const repeat = await pools.app.query<{ out_result: string }>(
      `SELECT * FROM eventhub.apply_payment_event('in_memory', $1, 'paid', $2, $3, 150000, now(),
                                                  'pay_wrong')`,
      [`evt_${randomUUID()}`, wrong.reference, checkout],
    );
    expect(repeat.rows).toMatchObject([{ out_result: 'ignored' }]);
    // The database checks it again: not for the order's own payment, or an unpaid order.
    const raise = async (reference: string, payment: string) =>
      (
        await pools.app.query<{ id: string | null }>(
          `SELECT eventhub.raise_second_payment_alert('in_memory', $1, $2, 5, 'c') AS id`,
          [reference, payment],
        )
      ).rows[0]!.id;
    expect(await raise(wrong.reference, 'pay_wrong')).toBeNull();
    expect(await raise((await newOrder()).reference, 'pay_x')).toBeNull();
  });

  it('tells staff once when a fee stays with the organizer, and leaves the order alone (ADR-0097)', async () => {
    const o = await newOrder();
    const payment = `pay_${randomUUID()}`;
    await o.paid({ payment_id: payment });
    const fee = 7_000; // 2.5% of 200,000 and 1,000 for each of two tickets
    // The provider's reference is not ours: the payment finds the order.
    const again = await deliver({
      type: 'fee_split_failed',
      reference: 'provider-own-reference',
      payment_id: payment,
      amount: fee - 1,
    });
    expect((await again()).statusCode).toBe(204);
    const alerts = await alertsFor(o.reference);
    expect(alerts).toMatchObject([
      {
        kind: 'fee_split_failed',
        providerPaymentId: payment,
        expectedAmountRupiah: fee,
        reportedAmountRupiah: fee - 1,
        resolvedAt: null,
      },
    ]);
    expect(alerts[0]!.organizationName).toBeTruthy();
    expect(alerts[0]!.eventName).toBeTruthy();
    const { rows } = await pools.migrator.query(
      `SELECT o.status,
              (SELECT count(*)::int FROM eventhub.admission_ticket t WHERE t.order_id = o.id) AS tickets,
              (SELECT array_agg(a.organization_id::text || ' ' || (a.metadata->>'feeRupiah'))
                 FROM eventhub.audit_event a
                WHERE a.target_id = o.id AND a.action = 'ticket_order.fee_split_failed') AS audits
         FROM eventhub.ticket_order o WHERE o.id = $1`,
      [o.orderId],
    );
    expect(rows).toEqual([{ status: 'paid', tickets: 2, audits: [`${o.e.orgId} ${fee - 1}`] }]);
    await drain();
    const sent = mailsAbout(o.reference);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('Payment alert: EventHub fee not received');
    expect(sent[0]!.text).toContain(`Payment ID: ${payment}`);
    expect(sent[0]!.text).not.toContain('to return');
    expect(sent[0]!.text).not.toContain(o.email);
    // Not something the buyer hears about.
    expect(inbox.sent.filter((m) => m.to === o.email)).toEqual([]);

    // A refund does not settle the fee: a person does.
    expect((await refund(o.e, o.orderId)).statusCode).toBeLessThan(300);
    await refundWebhook((await refundOf(o.orderId)).reference, 'refund_succeeded');
    expect(await alertsFor(o.reference)).toHaveLength(1);
  });

  it('finds the order by our reference, and still tells staff without one (ADR-0097)', async () => {
    const o = await newOrder();
    await o.paid();
    await deliver({
      type: 'fee_split_failed',
      reference: o.reference,
      payment_id: 'pay_unknown_here',
      amount: 7_000,
    });
    const found = await alertsFor(o.reference);
    expect(found).toMatchObject([
      {
        kind: 'fee_split_failed',
        providerPaymentId: 'pay_unknown_here',
        expectedAmountRupiah: 7_000,
      },
    ]);
    expect(found[0]!.organizationName).toBeTruthy();

    const elsewhere = `other-${randomUUID()}`;
    await deliver({
      type: 'fee_split_failed',
      reference: elsewhere,
      payment_id: `pay_${randomUUID()}`,
      amount: 500,
    });
    expect(await alertsFor(elsewhere)).toMatchObject([
      { kind: 'fee_split_failed', organizationName: null, expectedAmountRupiah: null },
    ]);
    // An order of another provider is never matched.
    const { rows } = await pools.app.query<{ out_order_id: string | null }>(
      `SELECT * FROM eventhub.raise_fee_split_alert('xendit', $1, $2, NULL, 5, 'c')`,
      [`evt_${randomUUID()}`, o.reference],
    );
    expect(rows).toMatchObject([{ out_order_id: null }]);
  });

  it('still takes payments from the previous API version during a deployment (ADR-0093)', async () => {
    const o = await newOrder();
    const { checkout } = await checkoutOf(o.reference);
    const { rows } = await pools.app.query<{ out_result: string }>(
      `SELECT * FROM eventhub.apply_payment_event('in_memory', $1, 'paid', $2, $3, 200000, now())`,
      [`evt_${randomUUID()}`, o.reference, checkout],
    );
    expect(rows).toMatchObject([{ out_result: 'paid' }]);
  });

  it('raises refunds that do not match, were not asked for, or may have been paid twice', async () => {
    const o = await newOrder();
    await o.paid();
    await refund(o.e, o.orderId);
    const first = await refundOf(o.orderId);
    await refundWebhook(first.reference, 'refund_succeeded', { amount: 1 });
    expect(await alertsFor(first.reference)).toMatchObject([
      { kind: 'refund_mismatch', expectedAmountRupiah: 200_000, reportedAmountRupiah: 1 },
    ]);
    await refundWebhook(first.reference, 'refund_failed');
    await refund(o.e, o.orderId);
    await refundWebhook(first.reference, 'refund_succeeded');
    expect((await alertsFor(first.reference)).map((a) => a.kind).sort()).toEqual([
      'refund_conflict',
      'refund_mismatch',
    ]);
    const unknown = `rfd-${randomUUID().replaceAll('-', '')}`;
    await refundWebhook(first.reference, 'refund_failed', { reference: unknown });
    expect(await alertsFor(unknown)).toEqual([]);
    await refundWebhook(first.reference, 'refund_succeeded', { reference: unknown });
    expect(await alertsFor(unknown)).toMatchObject([
      { kind: 'refund_without_order', organizationName: null },
    ]);
  });

  it('raises a silent refund after a day, or a week once the provider took it, and closes it when settled', async () => {
    const lost = await newOrder();
    await lost.paid();
    gateway.silent = true;
    await refund(lost.e, lost.orderId);
    gateway.silent = false;
    const taken = await newOrder();
    await taken.paid();
    await refund(taken.e, taken.orderId);
    const [l, t] = [await refundOf(lost.orderId), await refundOf(taken.orderId)];

    await age(l.id, '23 hours');
    await age(t.id, '6 days');
    await raisePaymentAlertsOnce(pools.worker);
    expect(await alertsFor(l.reference)).toEqual([]);
    expect(await alertsFor(t.reference)).toEqual([]);

    await age(l.id, '25 hours');
    await age(t.id, '8 days');
    inbox.sent.length = 0;
    expect(await raisePaymentAlertsOnce(pools.worker)).toBe(2);
    expect(await raisePaymentAlertsOnce(pools.worker)).toBe(0);
    for (const r of [l, t]) {
      expect(await alertsFor(r.reference)).toMatchObject([
        { kind: 'refund_unanswered', expectedAmountRupiah: 200_000, reportedAmountRupiah: null },
      ]);
    }
    // One email for the pass, not one per refund.
    await drain();
    expect(mailsAbout('2 refunds')).toHaveLength(1);

    await refundWebhook(t.reference, 'refund_succeeded');
    expect(await alertsFor(t.reference)).toEqual([]);
    // Dealt with by a person while still silent: the same silence is not raised again.
    const [open] = await alertsFor(l.reference);
    expect((await resolve(open!.id, 'Provider confirms it was never sent')).statusCode).toBe(200);
    expect(await raisePaymentAlertsOnce(pools.worker)).toBe(0);
  });

  it('is marked as handled once, with a note, audited without it, and never emailed late', async () => {
    const o = await newOrder();
    await o.paid({ amount: 199_000 });
    const [a] = await alertsFor(o.reference);
    expect((await resolve(a!.id, '   ')).statusCode).toBe(400);
    const key = idem();
    const note = 'Returned Rp 199.000 at the provider';
    expect((await resolve(a!.id, note, staff, key)).statusCode).toBe(200);
    expect((await resolve(a!.id, note, staff, key)).statusCode).toBe(200);
    const twice = await resolve(a!.id, 'Again');
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.details.reason).toBe('already_resolved');
    expect((await resolve(randomUUID(), note)).statusCode).toBe(404);
    expect(await alertsFor(o.reference)).toEqual([]);
    expect(await alertsFor(o.reference, 'resolved')).toMatchObject([
      { note, resolvedBy: staff.email },
    ]);
    const { rows } = await pools.migrator.query(
      `SELECT organization_id, actor_id, metadata FROM eventhub.audit_event
        WHERE action = 'platform.payment_alert_resolved' AND target_id = $1`,
      [a!.id],
    );
    expect(rows).toEqual([
      {
        organization_id: null,
        actor_id: staff.id,
        metadata: { kind: 'amount_mismatch', provider: gateway.name, reference: o.reference },
      },
    ]);
    // The order itself is untouched.
    const order = await pools.migrator.query(
      'SELECT status FROM eventhub.ticket_order WHERE id = $1',
      [o.orderId],
    );
    expect(order.rows).toEqual([{ status: 'needs_review' }]);
    await drain();
    expect(mailsAbout(o.reference)).toEqual([]);
  });

  it('is closed to everyone but staff with two-step verification, in the API and the database', async () => {
    const o = await newOrder();
    await o.paid({ amount: 1_000 });
    const [a] = await alertsFor(o.reference);
    // Not even that the alert is a second payment, which needs an answer (ADR-0098).
    const paidTwice = await newOrder();
    await paidTwice.paid({ payment_id: 'pay_1' });
    await paidTwice.paid({ payment_id: `pay_${randomUUID()}` });
    const [twice] = await alertsFor(paidTwice.reference);
    const noMfa = await staffMember(false);
    for (const u of [o.e.owner, noMfa]) {
      expect((await list(u)).statusCode).toBe(403);
      expect((await resolve(a!.id, 'x', u)).statusCode).toBe(403);
      await expect(
        pools.app.query('SELECT * FROM eventhub.platform_payment_alerts($1, false)', [u.id]),
      ).rejects.toThrow('not platform staff');
      await expect(
        pools.app.query(`SELECT eventhub.platform_resolve_payment_alert($1, $2, 'x', 'c')`, [
          u.id,
          a!.id,
        ]),
      ).rejects.toThrow('not platform staff');
      await expect(
        pools.app.query(`SELECT eventhub.platform_resolve_payment_alert($1, $2, 'x', NULL, 'c')`, [
          u.id,
          twice!.id,
        ]),
      ).rejects.toThrow('not platform staff');
    }
    for (const pool of [pools.app, pools.worker]) {
      await expect(pool.query('SELECT * FROM eventhub.payment_alert')).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(pools.app.query('SELECT eventhub.payment_alert_pass(1)')).rejects.toThrow(
      /permission denied/,
    );
    // A report that contradicts the order raises nothing.
    const forged = await pools.app.query<{ id: string | null }>(
      `SELECT eventhub.raise_payment_alert('payment_without_order', 'in_memory', $1, 5, 'c') AS id`,
      [o.reference],
    );
    expect(forged.rows).toEqual([{ id: null }]);
  });

  it('forgets handled alerts after 10 years', async () => {
    const o = await newOrder();
    await o.paid({ amount: 1_000 });
    const [a] = await alertsFor(o.reference);
    await resolve(a!.id, 'Done');
    const set = (interval: string) =>
      pools.migrator.query(
        'UPDATE eventhub.payment_alert SET resolved_at = now() - $2::interval WHERE id = $1',
        [a!.id, interval],
      );
    const left = async () =>
      (await pools.migrator.query('SELECT 1 FROM eventhub.payment_alert WHERE id = $1', [a!.id]))
        .rowCount;
    await set('9 years 11 months');
    await raisePaymentAlertsOnce(pools.worker);
    expect(await left()).toBe(1);
    await set('10 years 1 day');
    await raisePaymentAlertsOnce(pools.worker);
    expect(await left()).toBe(0);
  });
});
