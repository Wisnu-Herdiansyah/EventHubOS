import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { XenditPaymentGateway } from '../../apps/api/src/adapters/xendit-payment-gateway.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import { SimulatedXendit, type Row } from '../../apps/api/test/simulated-xendit.ts';

/** Orders through the Xendit adapter (ADR-0090), against a simulation of its documentation. */
describe('orders on Xendit (simulated)', () => {
  const pools = createTestPools();
  const xendit = new SimulatedXendit();
  let app: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.90.0.${++ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const made = (path: string) =>
    xendit.calls.filter((c) => c.method === 'POST' && c.path === path).length;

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
        gateway: new XenditPaymentGateway({
          secretKey: `xnd_development_${'placeholder'}`,
          webhookToken: SimulatedXendit.TOKEN,
          platformAccountId: 'a'.repeat(24),
          fetch: xendit.fetch,
        }),
        platformFee: { basisPoints: 250, flatRupiahPerTicket: 1_000 },
        refundPlatformFee: 'keep',
        publicSiteUrl: 'https://{handle}.events.example.test',
      },
    });
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  /** A published public event, with its owner. */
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
      base,
      publicBase: `/v1/public/sites/${handle}/events/${slug}`,
    };
  }
  type E = Awaited<ReturnType<typeof event>>;

  const sell = (e: E) =>
    call({
      method: 'POST',
      url: `/v1/organizations/${e.orgId}/payments/seller-account`,
      headers: { ...auth(e.owner), ...idem() },
    });
  const deliver = (d: { body: string; headers: Record<string, string> }) =>
    call({
      method: 'POST',
      url: '/v1/webhooks/payments',
      headers: { 'content-type': 'application/json', ...d.headers },
      payload: d.body,
    });
  const status = async (reference: string) =>
    (await call({ method: 'GET', url: `/v1/public/orders/${reference}` })).json<{
      status: string;
    }>().status;

  it('sells, issues tickets once, and refunds, keeping one account and one checkout', async () => {
    const e = await event();
    expect((await sell(e)).statusCode).toBe(200);
    // Xendit would open a second account: a repeat uses the recorded one.
    expect((await sell(e)).statusCode).toBe(200);
    expect(made('/v3/accounts')).toBe(1);

    const type = await call({
      method: 'POST',
      url: `${e.base}/ticket-types`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { name: 'Regular', priceRupiah: 150_000, quantity: 5 },
    });
    const payload = {
      checkoutKey: randomUUID(),
      name: 'Ayu Lestari',
      email: 'ayu@example.test',
      privacyConsent: true,
      lines: [{ ticketTypeId: type.json<{ id: string }>().id, quantity: 2 }],
    };
    const first = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
    expect(first.statusCode, first.body).toBe(201);
    // Xendit may open a second session for the reference: a repeat gets the stored page.
    const again = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(made('/sessions')).toBe(1);
    const { reference } = first.json<{ reference: string }>();

    const paid = xendit.webhookFor(reference, 'paid', new Date());
    const forged = await deliver({ ...paid, headers: { 'x-callback-token': 'someone-else' } });
    expect(forged.statusCode).toBe(401);
    expect(await status(reference)).toBe('awaiting_payment');
    for (let i = 0; i < 2; i++) expect((await deliver(paid)).statusCode).toBe(204);
    expect(await status(reference)).toBe('paid');
    const { rows } = await pools.migrator.query<{ id: string; tickets: number; events: number }>(
      `SELECT o.id,
              (SELECT count(*)::int FROM eventhub.admission_ticket t WHERE t.order_id = o.id) AS tickets,
              (SELECT count(*)::int FROM eventhub.payment_event p 
                WHERE p.provider = 'xendit'
                  AND p.event_id LIKE 'payment_session.completed:' || o.provider_checkout_id || '%') AS events
         FROM eventhub.ticket_order o WHERE o.reference = $1`,
      [reference],
    );
    expect(rows[0]).toMatchObject({ tickets: 2, events: 1 });

    // The fee could not be moved (ADR-0097): the documented report leads back to the order.
    expect((await deliver(xendit.splitFor(reference, 'COMPLETED', new Date()))).statusCode).toBe(
      204,
    );
    expect((await deliver(xendit.splitFor(reference, 'FAILED', new Date()))).statusCode).toBe(204);
    const split = await pools.migrator.query(
      `SELECT kind, order_id, expected_amount_rupiah = reported_amount_rupiah AS whole_fee
         FROM eventhub.payment_alert WHERE reference = $1`,
      [reference],
    );
    expect(split.rows).toEqual([
      { kind: 'fee_split_failed', order_id: rows[0]!.id, whole_fee: true },
    ]);

    // Paid again (ADR-0093): staff hear about that payment, and the refund returns the first.
    const firstPayment = (JSON.parse(paid.body) as { data: Row }).data.payment_id;
    const second = xendit.webhookFor(reference, 'paid', new Date());
    for (let i = 0; i < 2; i++) expect((await deliver(second)).statusCode).toBe(204);
    const alerts = await pools.migrator.query(
      `SELECT kind, provider_payment_id FROM eventhub.payment_alert
        WHERE reference = $1 AND kind <> 'fee_split_failed'`,
      [reference],
    );
    expect(alerts.rows).toEqual([
      {
        kind: 'second_payment',
        provider_payment_id: (JSON.parse(second.body) as { data: Row }).data.payment_id,
      },
    ]);

    const refund = await call({
      method: 'POST',
      url: `${e.base}/orders/${rows[0]!.id}/refund`,
      headers: { ...auth(e.owner), ...idem() },
      payload: {},
    });
    expect(refund.statusCode, refund.body).toBeLessThan(300);
    expect(xendit.refunds).toHaveLength(1);
    const sent = xendit.refunds[0]! as Row & { amount: number };
    expect(sent.amount).toBe(300_000);
    expect(sent.payment_id).toBe(firstPayment);
    const done = xendit.delivery(
      'refund.succeeded',
      { ...sent, updated: new Date().toISOString() },
      new Date(),
    );
    expect((await deliver(done)).statusCode).toBe(204);
    expect(await status(reference)).toBe('refunded');
  });

  it('answers "try again" when Xendit fails, and opens the checkout on the retry', async () => {
    const e = await event();
    await sell(e);
    const type = await call({
      method: 'POST',
      url: `${e.base}/ticket-types`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { name: 'Regular', priceRupiah: 150_000, quantity: 1 },
    });
    const payload = {
      checkoutKey: randomUUID(),
      name: 'Ayu Lestari',
      email: 'ayu@example.test',
      privacyConsent: true,
      lines: [{ ticketTypeId: type.json<{ id: string }>().id, quantity: 1 }],
    };
    xendit.override = (c) =>
      c.path === '/sessions' ? xendit.error(500, 'SERVER_ERROR') : undefined;
    const failed = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toMatch(/xendit|private detail/i);
    const retry = await call({ method: 'POST', url: `${e.publicBase}/orders`, payload });
    expect(retry.statusCode, retry.body).toBe(201);
  });
});
