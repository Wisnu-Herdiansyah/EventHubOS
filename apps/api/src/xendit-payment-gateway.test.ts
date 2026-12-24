import { randomUUID } from 'node:crypto';
import { InvalidPaymentRequest, RefundRefused, type WebhookRejected } from '@eventhub/kernel';
import { paymentGatewayContract } from '@eventhub/kernel/testing';
import { describe, expect, it } from 'vitest';
import { SimulatedXendit, type Row } from '../test/simulated-xendit.ts';
import { XenditError, XenditPaymentGateway } from './adapters/xendit-payment-gateway.ts';

const KEY = `xnd_development_${'placeholder'}`;
const TOKEN = SimulatedXendit.TOKEN;
const PLATFORM = 'a'.repeat(24);
const now = new Date('2027-03-01T09:00:00Z');

function setup() {
  const xendit = new SimulatedXendit();
  const gateway = new XenditPaymentGateway({
    secretKey: KEY,
    webhookToken: TOKEN,
    platformAccountId: PLATFORM,
    fetch: xendit.fetch,
  });
  return { xendit, gateway };
}

paymentGatewayContract('xendit (simulated from its documentation)', async () => {
  const { xendit, gateway } = setup();
  const seller = await gateway.createSellerAccount({
    organizationId: randomUUID(),
    businessName: 'Contoh Acara',
    email: 'owner@example.test',
  });
  return {
    traits: {
      idempotentCheckout: false,
      failedCheckouts: false,
      returnsPlatformFee: false,
      signedWebhooks: false,
    },
    gateway,
    sellerAccountId: seller.providerAccountId,
    webhookFor: (reference, outcome, sentAt) =>
      Promise.resolve(xendit.webhookFor(reference, outcome, sentAt)),
    secondPaymentFor: (reference, sentAt) =>
      Promise.resolve(xendit.webhookFor(reference, 'paid', sentAt)),
    feeSplitWebhookFor: (reference, sentAt) =>
      Promise.resolve(xendit.splitFor(reference, 'FAILED', sentAt)),
    refundWebhookFor: (reference, outcome, sentAt) => {
      const r = xendit.refunds.find((x) => x.reference_id === reference)!;
      return Promise.resolve(
        xendit.delivery(outcome.replace('_', '.'), { ...r, updated: sentAt.toISOString() }, sentAt),
      );
    },
    forge: () => ({ 'x-callback-token': `${TOKEN}-forged` }),
  };
});

describe('XenditPaymentGateway', () => {
  const checkout = (over = {}) => ({
    reference: `ord-${randomUUID().replaceAll('-', '')}`,
    sellerAccountId: 'b'.repeat(24),
    amount: 150_000,
    platformFee: 7_500,
    description: 'Tickets',
    payerEmail: 'buyer@example.test',
    successUrl: 'https://site.example.test/o',
    failureUrl: 'https://site.example.test/o',
    expiresAt: new Date(now.getTime() + 15 * 60_000),
    ...over,
  });
  const paid = async ({ xendit, gateway }: ReturnType<typeof setup>) => {
    const r = checkout();
    const c = await gateway.createCheckout(r);
    xendit.webhookFor(r.reference, 'paid', now);
    return {
      reference: `rfd-${randomUUID().replaceAll('-', '')}`,
      sellerAccountId: r.sellerAccountId,
      providerCheckoutId: c.providerCheckoutId,
      amount: r.amount,
      platformFeeReturned: 0,
    };
  };

  it('refuses a key that is not a test mode secret key', () => {
    for (const secretKey of ['xnd_production_placeholder', 'xnd_public_development_x', '']) {
      expect(
        () =>
          new XenditPaymentGateway({ secretKey, webhookToken: TOKEN, platformAccountId: PLATFORM }),
      ).toThrow('test mode key');
    }
  });

  it('opens the session on the seller’s account, with the fee split to the platform', async () => {
    const { xendit, gateway } = setup();
    const r = checkout();
    await gateway.createCheckout(r);
    const [rule, session] = xendit.calls;
    expect(rule!.body!.routes).toEqual([
      {
        flat_amount: 7_500,
        currency: 'IDR',
        destination_account_id: PLATFORM,
        reference_id: 'platform-fee',
      },
    ]);
    expect(session!.headers.get('for-user-id')).toBe(r.sellerAccountId);
    expect(session!.headers.get('with-split-rule')).toMatch(/^splitru_/);
    expect(session!.headers.get('authorization')).toBe(
      `Basic ${Buffer.from(`${KEY}:`).toString('base64')}`,
    );
    expect(session!.redirect).toBe('error');
    expect(session!.body).toMatchObject({
      session_type: 'PAY',
      currency: 'IDR',
      amount: 150_000,
      expires_at: r.expiresAt.toISOString(),
    });
    // The buyer's address stays with us.
    expect(JSON.stringify(xendit.calls)).not.toContain('buyer@example.test');

    // The same fee uses the same rule; no fee, no rule.
    await gateway.createCheckout(checkout());
    await gateway.createCheckout(checkout({ platformFee: 0 }));
    expect(xendit.calls.map((c) => c.path)).toEqual([
      '/split_rules',
      '/sessions',
      '/sessions',
      '/sessions',
    ]);
    expect(xendit.calls[3]!.headers.has('with-split-rule')).toBe(false);
  });

  it('refuses a session that is not the one asked for', async () => {
    for (const wrong of [
      { amount: 1 },
      { currency: 'PHP' },
      { reference_id: 'ord-another' },
      { payment_link_url: 'http://xen.to/x' },
      { payment_session_id: '../x' },
      { expires_at: null },
    ]) {
      const { xendit, gateway } = setup();
      xendit.override = (c) =>
        c.path === '/sessions'
          ? xendit.json(201, {
              ...c.body,
              payment_session_id: `ps-${'0'.repeat(24)}`,
              payment_link_url: 'https://xen.to/x',
              ...wrong,
            })
          : undefined;
      await expect(gateway.createCheckout(checkout()), JSON.stringify(wrong)).rejects.toThrow(
        'UNEXPECTED_RESPONSE',
      );
    }
  });

  it('reports failures by code only, without the key or Xendit’s message', async () => {
    const { xendit, gateway } = setup();
    const failures: [Response | Error, string][] = [
      [xendit.error(401, 'INVALID_API_KEY'), 'INVALID_API_KEY'],
      [new Response('<html>', { status: 502 }), 'UNKNOWN'],
      [new TypeError(`fetch failed ${KEY}`), 'UNREACHABLE'],
      [new DOMException('late', 'TimeoutError'), 'TIMEOUT'],
    ];
    for (const [answer, code] of failures) {
      xendit.override = () => answer;
      const error = await gateway.createCheckout(checkout()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(XenditError);
      expect((error as XenditError).code).toBe(code);
      expect(String(error)).not.toMatch(/xnd_|private detail/);
    }
  });

  it('refunds the payment on the seller’s account, and never the fee', async () => {
    const s = setup();
    const r = await paid(s);
    await expect(s.gateway.createRefund({ ...r, platformFeeReturned: 1 })).rejects.toThrow(
      InvalidPaymentRequest,
    );
    await s.gateway.createRefund(r);
    const call = s.xendit.calls.at(-1)!;
    expect(call.headers.get('for-user-id')).toBe(r.sellerAccountId);
    expect(call.body).toEqual({
      reference_id: r.reference,
      payment_id: s.xendit.sessions.get(r.providerCheckoutId)!.payment_id,
      amount: r.amount,
      reason: 'REQUESTED_BY_CUSTOMER',
    });
  });

  it('finds a refund whose answer was lost instead of making a second one', async () => {
    const s = setup();
    const r = await paid(s);
    s.xendit.override = (c) => {
      if (c.method !== 'POST') return undefined;
      s.xendit.answer(c, new URL('https://api.xendit.co/v3/refunds')); // made, answer lost
      return new TypeError('connection reset');
    };
    await expect(s.gateway.createRefund(r)).rejects.toThrow('UNREACHABLE');
    expect((await s.gateway.createRefund(r)).providerRefundId).toBe(s.xendit.refunds[0]!.refund_id);
    expect(s.xendit.refunds).toHaveLength(1);

    // The same when another request with the reference wins the race.
    const s2 = setup();
    const r2 = await paid(s2);
    s2.xendit.override = (c) => {
      if (c.method !== 'POST') return undefined;
      s2.xendit.answer(c, new URL('https://api.xendit.co/v3/refunds'));
      return s2.xendit.error(409, 'DUPLICATE_ERROR');
    };
    expect((await s2.gateway.createRefund(r2)).providerRefundId).toBe(
      s2.xendit.refunds[0]!.refund_id,
    );
  });

  it('tells a refusal from an unknown outcome', async () => {
    const outcome = async (status: number, code: string) => {
      const s = setup();
      const r = await paid(s);
      s.xendit.override = (c) => (c.method === 'POST' ? s.xendit.error(status, code) : undefined);
      const e = await s.gateway.createRefund(r).catch((x: unknown) => x);
      return e instanceof RefundRefused ? e.reason : 'unknown';
    };
    expect(await outcome(400, 'INSUFFICIENT_BALANCE')).toBe('insufficient_balance');
    // Bank virtual accounts and convenience stores cannot be refunded.
    expect(await outcome(403, 'REFUND_NOT_SUPPORTED')).toBe('not_refundable');
    expect(await outcome(403, 'INELIGIBLE_TRANSACTION')).toBe('not_refundable');
    // Refused now, but not because of how the buyer paid.
    expect(await outcome(400, 'INELIGIBLE_TRANSACTION_STATUS')).toBe('refused');
    expect(await outcome(403, 'PARTIAL_REFUND_NOT_SUPPORTED')).toBe('refused');
    // Money may already have moved, or may yet.
    for (const code of [
      'REFUND_AMOUNT_EXCEEDED',
      'REFUND_IN_PROGRESS',
      'REFUND_TEMPORARILY_UNAVAILABLE',
      'SERVER_ERROR',
    ]) {
      expect(await outcome(code === 'SERVER_ERROR' ? 500 : 400, code), code).toBe('unknown');
    }
    // Xendit may say it when asked for the payment's refunds.
    const listed = setup();
    const lr = await paid(listed);
    listed.xendit.override = (c) =>
      c.path.startsWith('/v3/refunds') && c.method === 'GET'
        ? listed.xendit.error(403, 'REFUND_NOT_SUPPORTED')
        : undefined;
    await expect(listed.gateway.createRefund(lr)).rejects.toMatchObject({
      reason: 'not_refundable',
    });
    // A refund already reported as failed.
    const s = setup();
    const r = await paid(s);
    await s.gateway.createRefund(r);
    s.xendit.refunds[0]!.status = 'FAILED';
    await expect(s.gateway.createRefund(r)).rejects.toThrow(RefundRefused);
  });

  it('refunds the payment the order was paid with, not the one the session names now (ADR-0093)', async () => {
    const s = setup();
    const r = await paid(s);
    const session = s.xendit.sessions.get(r.providerCheckoutId)!;
    const first = session.payment_id as string;
    session.payment_id = 'py-second';
    await s.gateway.createRefund({ ...r, providerPaymentId: first });
    expect(s.xendit.refunds).toMatchObject([{ payment_id: first }]);
  });

  it('still reads a payment whose ID is missing or cannot be stored (ADR-0093)', async () => {
    const { xendit, gateway } = setup();
    const r = checkout();
    const c = await gateway.createCheckout(r);
    const d = xendit.webhookFor(r.reference, 'paid', now);
    for (const payment_id of [null, 'p'.repeat(129), 'a b']) {
      const body = JSON.parse(d.body) as { data: Row };
      body.data.payment_id = payment_id;
      expect(gateway.parseWebhook(JSON.stringify(body), d.headers)).toMatchObject({
        outcome: 'paid',
        providerPaymentId: null,
        eventId: `payment_session.completed:${c.providerCheckoutId}`,
      });
    }
  });

  it('accepts a retry a day later under the same event ID', async () => {
    const { xendit, gateway } = setup();
    const r = checkout();
    await gateway.createCheckout(r);
    const d = xendit.webhookFor(r.reference, 'paid', now);
    const first = gateway.parseWebhook(d.body, d.headers);
    const later = JSON.parse(d.body) as Row;
    later.created = new Date(now.getTime() + 24 * 3_600_000).toISOString();
    expect(gateway.parseWebhook(JSON.stringify(later), d.headers)).toEqual(first);
  });

  it('refuses webhooks it cannot read, and ignores other kinds', async () => {
    const { xendit, gateway } = setup();
    const r = checkout();
    await gateway.createCheckout(r);
    const good = JSON.parse(xendit.webhookFor(r.reference, 'paid', now).body) as { data: Row };
    const parse = (body: string) => {
      try {
        return gateway.parseWebhook(body, { 'x-callback-token': TOKEN });
      } catch (error) {
        return (error as WebhookRejected).reason;
      }
    };
    const withData = (over: Row) => JSON.stringify({ ...good, data: { ...good.data, ...over } });
    for (const over of [
      { currency: 'PHP' },
      { amount: 1.5 },
      { amount: '150000' },
      { reference_id: null },
      { status: 'ACTIVE' },
      { payment_session_id: null },
      { updated: 'soon' },
    ]) {
      expect(parse(withData(over)), JSON.stringify(over)).toBe('malformed');
    }
    expect(parse('not json')).toBe('malformed');
    expect(parse('[]')).toBe('malformed');
    expect(parse(withData({ session_type: 'SAVE' }))).toBeNull();
    expect(parse(JSON.stringify({ event: 'payment.capture', data: {} }))).toBeNull();
  });

  it('reads a failed fee split, and ignores a completed one (ADR-0097)', async () => {
    const { xendit, gateway } = setup();
    const r = checkout();
    await gateway.createCheckout(r);
    xendit.webhookFor(r.reference, 'paid', now);
    const read = (over: Row = {}) => {
      const d = JSON.parse(xendit.splitFor(r.reference, 'FAILED', now).body) as { data: Row };
      const body = JSON.stringify({ ...d, data: { ...d.data, id: 'split-1', ...over } });
      try {
        return gateway.parseWebhook(body, { 'x-callback-token': TOKEN });
      } catch (error) {
        return (error as WebhookRejected).reason;
      }
    };
    expect(read({ status: 'COMPLETED' })).toBeNull();
    // The route's own reference is never taken for the order's.
    expect(read({ payment_reference_id: null })).toEqual({
      eventId: 'split.payment.failed:split-1',
      outcome: 'fee_split_failed',
      reference: null,
      providerPaymentId: xendit.session(r.reference).payment_id,
      amount: 7_500,
      occurredAt: now,
    });
    expect(read({ payment_id: 'a b', payment_reference_id: r.reference })).toMatchObject({
      reference: r.reference,
      providerPaymentId: null,
    });
    for (const over of [
      { status: 'PENDING' },
      { id: null },
      { payment_id: null, payment_reference_id: null },
      { payment_id: null, payment_reference_id: 'r'.repeat(129) },
      { amount: 150.45 },
      { currency: 'PHP' },
    ]) {
      expect(read(over), JSON.stringify(over)).toBe('malformed');
    }
  });
});
