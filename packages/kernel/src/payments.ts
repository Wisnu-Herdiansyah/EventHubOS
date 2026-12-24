import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebhookRejected } from './ports.ts';

/**
 * Paid ticketing (ADR-0070). Each organizer is the seller of their own tickets and has an
 * account with the payment provider; EventHub is a platform that opens checkouts on the
 * organizer's account and takes a platform fee. Launch market: Indonesia, rupiah only.
 *
 * Domain code depends only on this port. The provider adapter (Xendit xenPlatform, ADR-0070)
 * maps its API and webhooks to these shapes, and passes the shared contract in
 * `testing/payment-gateway.contract.ts` against the provider's test mode before it is used.
 * No provider format, credential or secret reaches domain code, logs or error messages.
 */

/** A whole number of rupiah. IDR has no minor unit in practice, so amounts are integers. */
export type Rupiah = number;

/** The most one checkout may charge, as a guard against unit mistakes (amount in sen, etc.). */
export const MAX_CHECKOUT_RUPIAH = 1_000_000_000;

/** Our own order reference, sent to the provider and echoed in its webhooks. */
export const PAYMENT_REFERENCE = /^[a-z0-9][a-z0-9-]{7,63}$/;

/** A request the gateway refuses before calling the provider: a bug in the caller, not input. */
export class InvalidPaymentRequest extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(`invalid payment request: ${field}: ${message}`);
    this.name = 'InvalidPaymentRequest';
    this.field = field;
  }
}

/** The organizer's account with the provider, created when they turn on paid tickets. */
export interface SellerAccountRequest {
  /** The organization the account belongs to; one account per organization. */
  organizationId: string;
  /** The organization's name, shown to the provider. */
  businessName: string;
  /** Where the provider sends onboarding and verification email. */
  email: string;
}

export interface SellerAccount {
  providerAccountId: string;
  /** pending: the provider still needs the organizer's details or verification. */
  status: 'pending' | 'active';
}

export interface CheckoutRequest {
  /** One per order. */
  reference: string;
  /** The seller: the organizer's provider account. */
  sellerAccountId: string;
  /** What the buyer pays, in whole rupiah. */
  amount: Rupiah;
  /** EventHub's platform fee out of `amount`, in whole rupiah; the rest goes to the seller. */
  platformFee: Rupiah;
  /** Shown to the buyer on the provider's payment page. */
  description: string;
  payerEmail: string;
  /** Where the provider sends the buyer after paying, or after giving up. */
  successUrl: string;
  failureUrl: string;
  /** After this the checkout can no longer be paid. */
  expiresAt: Date;
}

export interface Checkout {
  providerCheckoutId: string;
  /** The provider's payment page for the buyer. */
  paymentUrl: string;
  expiresAt: Date;
}

/** paid: the money was taken; expired: never paid in time; failed: the payment was refused. */
export type PaymentOutcome = 'paid' | 'expired' | 'failed';

export interface PaymentEvent {
  /** The provider's event ID: retried deliveries of one event share it. */
  eventId: string;
  outcome: PaymentOutcome;
  /** Our reference from the checkout. */
  reference: string;
  providerCheckoutId: string;
  /**
   * The provider's ID of the payment itself, for `paid`: a repeated report names the same one, a
   * second payment another (ADR-0093). Null when the provider did not name it.
   */
  providerPaymentId: string | null;
  /** What was paid (for `paid`), in whole rupiah; checked against the order by the caller. */
  amount: Rupiah;
  occurredAt: Date;
}

/** Sends the buyer's money back (ADR-0083). */
export interface RefundRequest {
  /** Ours, one per attempt. Asking twice with the same reference refunds once. */
  reference: string;
  sellerAccountId: string;
  /** The checkout the buyer paid. */
  providerCheckoutId: string;
  /** The payment to refund, when known: a checkout may have been paid twice (ADR-0093). */
  providerPaymentId?: string | null;
  /** What the buyer gets back, in whole rupiah. */
  amount: Rupiah;
  /** The part of `amount` taken from EventHub's platform fee; the seller pays the rest. */
  platformFeeReturned: Rupiah;
}

/** The provider took the request; whether the money moved comes later, by webhook. */
export interface Refund {
  providerRefundId: string;
}

/**
 * The provider answered that it will not make this refund, so nothing was or will be sent back.
 * Any other error means the outcome is unknown: ask again with the same reference.
 *
 * `not_refundable`: this payment can never be refunded through the provider, because of how the
 * buyer paid or because its time limit has passed (ADR-0091). `refused`: any other no.
 */
export type RefundRefusal = 'insufficient_balance' | 'refused' | 'not_refundable';
export class RefundRefused extends Error {
  readonly reason: RefundRefusal;
  constructor(reason: RefundRefusal) {
    super(`refund refused: ${reason}`);
    this.name = 'RefundRefused';
    this.reason = reason;
  }
}

export type RefundOutcome = 'refund_succeeded' | 'refund_failed';

export interface RefundEvent {
  /** The provider's event ID: retried deliveries of one event share it. */
  eventId: string;
  outcome: RefundOutcome;
  /** Our reference from the refund request. */
  reference: string;
  providerRefundId: string;
  amount: Rupiah;
  occurredAt: Date;
}

/** The buyer paid, but the platform fee stayed in the seller's account (ADR-0097). */
export interface FeeSplitEvent {
  /** The provider's event ID: retried deliveries of one event share it. */
  eventId: string;
  outcome: 'fee_split_failed';
  /** The reference of the payment, which may not be ours. At least one of the two is set. */
  reference: string | null;
  providerPaymentId: string | null;
  /** The fee that was not moved. */
  amount: Rupiah;
  occurredAt: Date;
}

export interface PaymentGateway {
  readonly name: string;
  /** Call only when no account is recorded: a provider may open a second one (ADR-0090). */
  createSellerAccount(request: SellerAccountRequest): Promise<SellerAccount>;
  /**
   * A provider may open a second checkout for a used `reference` (ADR-0090). Callers store the
   * first, reuse it, and never show a buyer one they did not store.
   */
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /**
   * Idempotent per `reference`; a different request under a used reference is refused. Throws
   * RefundRefused when the provider says no.
   */
  createRefund(request: RefundRequest): Promise<Refund>;
  /**
   * Verifies and parses one webhook delivery. Returns null for event types that carry no
   * payment, refund or failed-split outcome (acknowledged and ignored). Throws WebhookRejected otherwise.
   */
  parseWebhook(
    rawBody: string,
    headers: Readonly<Record<string, string | undefined>>,
    now: Date,
  ): PaymentEvent | RefundEvent | FeeSplitEvent | null;
}

const isRupiah = (n: number) => Number.isSafeInteger(n);
// The buyer is sent there by the provider, so HTTPS only. The one exception is plain HTTP on this
// machine (localhost, *.localhost, 127.0.0.1, ::1), where local and CI sites run; nothing there is
// reachable from outside, and remote environments require an https site address (ADR-0081).
const LOOPBACK_HOST = /^(localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\])$/i;
const isHttpsUrl = (u: string) => {
  try {
    const url = new URL(u);
    return (
      url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOST.test(url.hostname))
    );
  } catch {
    return false;
  }
};

/** Checks a checkout request the same way for every adapter, before any provider call. */
export function assertCheckoutRequest(r: CheckoutRequest): void {
  if (!PAYMENT_REFERENCE.test(r.reference)) {
    throw new InvalidPaymentRequest('reference', 'lowercase letters, digits and dashes, 8-64');
  }
  if (!r.sellerAccountId) throw new InvalidPaymentRequest('sellerAccountId', 'required');
  if (!isRupiah(r.amount) || r.amount < 1 || r.amount > MAX_CHECKOUT_RUPIAH) {
    throw new InvalidPaymentRequest('amount', `whole rupiah from 1 to ${MAX_CHECKOUT_RUPIAH}`);
  }
  if (!isRupiah(r.platformFee) || r.platformFee < 0 || r.platformFee >= r.amount) {
    throw new InvalidPaymentRequest('platformFee', 'whole rupiah, at least 0, below the amount');
  }
  if (!r.description.trim() || r.description.length > 255) {
    throw new InvalidPaymentRequest('description', '1 to 255 characters');
  }
  if (!r.payerEmail.includes('@')) throw new InvalidPaymentRequest('payerEmail', 'an address');
  if (!isHttpsUrl(r.successUrl)) throw new InvalidPaymentRequest('successUrl', 'an https URL');
  if (!isHttpsUrl(r.failureUrl)) throw new InvalidPaymentRequest('failureUrl', 'an https URL');
  if (Number.isNaN(r.expiresAt.getTime())) {
    throw new InvalidPaymentRequest('expiresAt', 'a date');
  }
}

/** Checks a refund request the same way for every adapter, before any provider call. */
export function assertRefundRequest(r: RefundRequest): void {
  if (!PAYMENT_REFERENCE.test(r.reference)) {
    throw new InvalidPaymentRequest('reference', 'lowercase letters, digits and dashes, 8-64');
  }
  if (!r.sellerAccountId) throw new InvalidPaymentRequest('sellerAccountId', 'required');
  if (!r.providerCheckoutId) throw new InvalidPaymentRequest('providerCheckoutId', 'required');
  if (!isRupiah(r.amount) || r.amount < 1 || r.amount > MAX_CHECKOUT_RUPIAH) {
    throw new InvalidPaymentRequest('amount', `whole rupiah from 1 to ${MAX_CHECKOUT_RUPIAH}`);
  }
  if (
    !isRupiah(r.platformFeeReturned) ||
    r.platformFeeReturned < 0 ||
    r.platformFeeReturned > r.amount
  ) {
    throw new InvalidPaymentRequest(
      'platformFeeReturned',
      'whole rupiah, at least 0, at most the amount',
    );
  }
}

/** How old a signed webhook may be before it is refused as a replay. */
export const PAYMENT_WEBHOOK_TOLERANCE_MS = 5 * 60_000;

/** A payment of exactly this amount cannot be refunded by the in-memory gateway (ADR-0091). */
export const IN_MEMORY_NOT_REFUNDABLE_RUPIAH = 13_000;

const SIGNATURE_HEADER = 'x-in-memory-signature';
const TIMESTAMP_HEADER = 'x-in-memory-timestamp';

/**
 * In-memory gateway: a local/test fake only, never a provider. It keeps checkouts in memory and
 * signs its own webhooks with a test key, so the domain flow and the contract can be exercised
 * without network or credentials. Configuration must refuse it outside local and test.
 */
export class InMemoryPaymentGateway implements PaymentGateway {
  readonly name = 'in_memory';
  readonly #key: string;
  readonly #checkouts = new Map<string, { request: CheckoutRequest; checkout: Checkout }>();
  readonly #refunds = new Map<string, { request: RefundRequest; refund: Refund }>();
  readonly #payments = new Map<string, string>();
  readonly #accounts = new Map<string, SellerAccount>();

  constructor(signingKey: string) {
    if (signingKey.length < 32) throw new Error('in-memory gateway: signing key too short');
    this.#key = signingKey;
  }

  createSellerAccount(request: SellerAccountRequest): Promise<SellerAccount> {
    const existing = this.#accounts.get(request.organizationId);
    if (existing) return Promise.resolve({ ...existing });
    const account: SellerAccount = { providerAccountId: `acct_${randomUUID()}`, status: 'active' };
    this.#accounts.set(request.organizationId, account);
    return Promise.resolve({ ...account });
  }

  createCheckout(request: CheckoutRequest): Promise<Checkout> {
    try {
      assertCheckoutRequest(request);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const known = this.#checkouts.get(request.reference);
    if (known) {
      const same =
        known.request.sellerAccountId === request.sellerAccountId &&
        known.request.amount === request.amount &&
        known.request.platformFee === request.platformFee;
      if (!same) {
        return Promise.reject(
          new InvalidPaymentRequest('reference', 'already used for a different checkout'),
        );
      }
      return Promise.resolve({ ...known.checkout });
    }
    const id = `chk_${randomUUID()}`;
    const checkout: Checkout = {
      providerCheckoutId: id,
      paymentUrl: `https://payments.example.test/checkout/${id}`,
      expiresAt: request.expiresAt,
    };
    this.#checkouts.set(request.reference, { request: structuredClone(request), checkout });
    return Promise.resolve({ ...checkout });
  }

  createRefund(request: RefundRequest): Promise<Refund> {
    try {
      assertRefundRequest(request);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const known = this.#refunds.get(request.reference);
    if (known) {
      const same =
        known.request.sellerAccountId === request.sellerAccountId &&
        known.request.providerCheckoutId === request.providerCheckoutId &&
        known.request.amount === request.amount &&
        known.request.platformFeeReturned === request.platformFeeReturned;
      if (!same) {
        return Promise.reject(
          new InvalidPaymentRequest('reference', 'already used for a different refund'),
        );
      }
      return Promise.resolve({ ...known.refund });
    }
    const paid = [...this.#checkouts.values()].some(
      (c) =>
        c.checkout.providerCheckoutId === request.providerCheckoutId &&
        c.request.sellerAccountId === request.sellerAccountId,
    );
    if (!paid) return Promise.reject(new RefundRefused('refused'));
    if (request.amount === IN_MEMORY_NOT_REFUNDABLE_RUPIAH) {
      return Promise.reject(new RefundRefused('not_refundable'));
    }
    const refund: Refund = { providerRefundId: `rfd_${randomUUID()}` };
    this.#refunds.set(request.reference, { request: structuredClone(request), refund });
    return Promise.resolve({ ...refund });
  }

  /** Test helper: the signed webhook the provider would send for this refund's outcome. */
  refundWebhookFor(
    reference: string,
    outcome: RefundOutcome,
    sentAt: Date,
  ): { body: string; headers: Record<string, string> } {
    const known = this.#refunds.get(reference);
    if (!known) throw new Error(`in-memory gateway: no refund ${reference}`);
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: outcome,
      reference,
      refund_id: known.refund.providerRefundId,
      amount: known.request.amount,
      occurred_at: sentAt.toISOString(),
    });
    return { body, headers: this.#sign(body, sentAt, this.#key) };
  }

  /** Test helper: the signed webhook the provider would send for this checkout's outcome. */
  webhookFor(
    reference: string,
    outcome: PaymentOutcome | 'other',
    sentAt: Date,
  ): { body: string; headers: Record<string, string> } {
    const paymentId = this.#payments.get(reference) ?? `pay_${randomUUID()}`;
    if (outcome === 'paid') this.#payments.set(reference, paymentId);
    return this.#paymentWebhook(reference, outcome, paymentId, sentAt);
  }

  /** Test helper: as webhookFor `paid`, for a buyer who pays the same checkout again. */
  secondPaymentFor(
    reference: string,
    sentAt: Date,
  ): { body: string; headers: Record<string, string> } {
    return this.#paymentWebhook(reference, 'paid', `pay_${randomUUID()}`, sentAt);
  }

  /** Test helper: the signed webhook for a paid checkout whose platform fee could not be moved. */
  feeSplitWebhookFor(
    reference: string,
    sentAt: Date,
  ): { body: string; headers: Record<string, string> } {
    const known = this.#checkouts.get(reference);
    const paymentId = this.#payments.get(reference);
    if (!known || !paymentId) throw new Error(`in-memory gateway: ${reference} is not paid`);
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'fee_split_failed',
      reference,
      payment_id: paymentId,
      amount: known.request.platformFee,
      occurred_at: sentAt.toISOString(),
    });
    return { body, headers: this.#sign(body, sentAt, this.#key) };
  }

  #paymentWebhook(
    reference: string,
    outcome: PaymentOutcome | 'other',
    paymentId: string,
    sentAt: Date,
  ): { body: string; headers: Record<string, string> } {
    const known = this.#checkouts.get(reference);
    if (!known) throw new Error(`in-memory gateway: no checkout ${reference}`);
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: outcome,
      reference,
      checkout_id: known.checkout.providerCheckoutId,
      ...(outcome === 'paid' ? { payment_id: paymentId } : {}),
      amount: known.request.amount,
      occurred_at: sentAt.toISOString(),
    });
    return { body, headers: this.#sign(body, sentAt, this.#key) };
  }

  /** Test helper: the same body signed with another key. */
  forge(body: string, sentAt: Date): Record<string, string> {
    return this.#sign(body, sentAt, `forged-${this.#key}`);
  }

  #sign(body: string, sentAt: Date, key: string): Record<string, string> {
    const ts = String(Math.floor(sentAt.getTime() / 1000));
    const sig = createHmac('sha256', key).update(`${ts}.${body}`).digest('hex');
    return { [SIGNATURE_HEADER]: sig, [TIMESTAMP_HEADER]: ts };
  }

  parseWebhook(
    rawBody: string,
    headers: Readonly<Record<string, string | undefined>>,
    now: Date,
  ): PaymentEvent | RefundEvent | FeeSplitEvent | null {
    const sig = headers[SIGNATURE_HEADER];
    const ts = headers[TIMESTAMP_HEADER];
    if (!sig || !ts || !/^\d{1,12}$/.test(ts)) throw new WebhookRejected('signature');
    const expected = createHmac('sha256', this.#key).update(`${ts}.${rawBody}`).digest();
    const given = Buffer.from(sig, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new WebhookRejected('signature');
    }
    if (Math.abs(now.getTime() - Number(ts) * 1000) > PAYMENT_WEBHOOK_TOLERANCE_MS) {
      throw new WebhookRejected('timestamp');
    }
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new WebhookRejected('malformed');
    }
    const isRefund = p.type === 'refund_succeeded' || p.type === 'refund_failed';
    const isSplit = p.type === 'fee_split_failed';
    if (!isRefund && !isSplit && p.type !== 'paid' && p.type !== 'expired' && p.type !== 'failed') {
      return null;
    }
    const subjectId = isRefund ? p.refund_id : isSplit ? p.payment_id : p.checkout_id;
    const occurredAt = new Date(String(p.occurred_at));
    if (
      typeof p.id !== 'string' ||
      typeof p.reference !== 'string' ||
      typeof subjectId !== 'string' ||
      (p.payment_id !== undefined &&
        (typeof p.payment_id !== 'string' || !/^\w[\w-]{0,127}$/.test(p.payment_id))) ||
      typeof p.amount !== 'number' ||
      !isRupiah(p.amount) ||
      Number.isNaN(occurredAt.getTime())
    ) {
      throw new WebhookRejected('malformed');
    }
    const common = { eventId: p.id, reference: p.reference, amount: p.amount, occurredAt };
    if (isSplit) return { ...common, outcome: 'fee_split_failed', providerPaymentId: subjectId };
    return isRefund
      ? { ...common, outcome: p.type as RefundOutcome, providerRefundId: subjectId }
      : {
          ...common,
          outcome: p.type as PaymentOutcome,
          providerCheckoutId: subjectId,
          providerPaymentId: p.type === 'paid' ? (p.payment_id ?? null) : null,
        };
  }
}
