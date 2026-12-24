import { timingSafeEqual, createHash } from 'node:crypto';
import {
  assertCheckoutRequest,
  assertRefundRequest,
  InvalidPaymentRequest,
  RefundRefused,
  WebhookRejected,
  type Checkout,
  type CheckoutRequest,
  type FeeSplitEvent,
  type PaymentEvent,
  type PaymentGateway,
  type Refund,
  type RefundEvent,
  type RefundRefusal,
  type RefundRequest,
  type SellerAccount,
  type SellerAccountRequest,
} from '@eventhub/kernel';

export const XENDIT_BASE_URL = 'https://api.xendit.co';
export const XENDIT_TIMEOUT_MS = 10_000;
/** Test mode secret keys only (ADR-0090): a live key is refused until the adapter is verified. */
const TEST_KEY = /^xnd_development_\S+$/;
const PAYMENTS_API_VERSION = '2024-11-11';
const SESSION_ID = /^ps-[0-9a-zA-Z]{24}$/;
const PAYMENT_ID = /^\w[\w-]{0,127}$/;
const MAX_CACHED_RULES = 500;

/** Xendit's answers that mean it will not make this refund, so no money moves. */
const REFUND_REFUSALS: ReadonlyMap<string, RefundRefusal> = new Map([
  ['INSUFFICIENT_BALANCE', 'insufficient_balance'],
  // The payment method has no refunds, or this payment is not eligible: asking again is no use.
  ['REFUND_NOT_SUPPORTED', 'not_refundable'],
  ['INELIGIBLE_TRANSACTION', 'not_refundable'],
  ['PARTIAL_REFUND_NOT_SUPPORTED', 'refused'],
  ['INELIGIBLE_TRANSACTION_STATUS', 'refused'],
]);

/** Xendit answered with an error, or did not answer usefully. Carries its code, never a body. */
export class XenditError extends Error {
  readonly status: number | null;
  readonly code: string;
  constructor(operation: string, status: number | null, code: string) {
    super(`xendit ${operation}: ${status ?? 'no answer'} ${code}`);
    this.name = 'XenditError';
    this.status = status;
    this.code = code;
  }
}

export interface XenditOptions {
  /** Secret: the platform account's test mode secret key. */
  secretKey: string;
  /** Secret: what Xendit sends in `x-callback-token`. */
  webhookToken: string;
  /** The platform (master) account's business ID, where the platform fee goes. */
  platformAccountId: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Injected for tests; the global fetch otherwise. */
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const digest = (v: string) => createHash('sha256').update(v, 'utf8').digest();

/**
 * Xendit xenPlatform in test mode (ADR-0070, ADR-0090): a sub-account per organizer, a hosted
 * Payment Session per order, the platform fee as a split rule, and refunds by the Payments API.
 * Built from Xendit's documentation; not yet run against Xendit itself, so configuration
 * refuses it in staging and production.
 */
export class XenditPaymentGateway implements PaymentGateway {
  readonly name = 'xendit';
  readonly #authorization: string;
  readonly #webhookToken: Buffer;
  readonly #platformAccountId: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  /** Split rules are reusable: one per distinct fee. */
  readonly #splitRules = new Map<number, string>();

  constructor(options: XenditOptions) {
    if (!TEST_KEY.test(options.secretKey)) throw new Error('xendit: a test mode key is required');
    if (options.webhookToken.length < 16) throw new Error('xendit: webhook token too short');
    if (!options.platformAccountId) throw new Error('xendit: platform account ID required');
    this.#authorization = `Basic ${Buffer.from(`${options.secretKey}:`).toString('base64')}`;
    this.#webhookToken = digest(options.webhookToken);
    this.#platformAccountId = options.platformAccountId;
    this.#baseUrl = (options.baseUrl ?? XENDIT_BASE_URL).replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs ?? XENDIT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? fetch;
  }

  /**
   * Not idempotent at Xendit: the caller asks only when it has no account recorded. Test mode
   * accepts only CORPORATION and sends no invitation; live onboarding is not decided (ADR-0090).
   */
  async createSellerAccount(request: SellerAccountRequest): Promise<SellerAccount> {
    const account = await this.#call('create account', 'POST', '/v3/accounts', {
      body: {
        name: request.businessName,
        email: request.email,
        identity: { country_of_incorporation: 'ID', entity_type: 'CORPORATION' },
      },
    });
    const id = isObject(account) ? text(account.id) : null;
    if (!id) throw new XenditError('create account', 200, 'UNEXPECTED_RESPONSE');
    return {
      providerAccountId: id,
      status: (account as Json).status === 'LIVE' ? 'active' : 'pending',
    };
  }

  /**
   * Xendit does not promise one session per reference, so asking twice may open two. The caller
   * keeps the first one it stored and shows the buyer no other.
   */
  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    assertCheckoutRequest(request);
    const splitRule = request.platformFee > 0 ? await this.#splitRule(request.platformFee) : null;
    const session = await this.#call('create session', 'POST', '/sessions', {
      headers: {
        'for-user-id': request.sellerAccountId,
        ...(splitRule ? { 'with-split-rule': splitRule } : {}),
      },
      // The buyer's name and address are not sent: a one-time payment does not need them.
      body: {
        reference_id: request.reference,
        session_type: 'PAY',
        mode: 'PAYMENT_LINK',
        capture_method: 'AUTOMATIC',
        currency: 'IDR',
        country: 'ID',
        amount: request.amount,
        description: request.description,
        expires_at: request.expiresAt.toISOString(),
        success_return_url: request.successUrl,
        cancel_return_url: request.failureUrl,
      },
    });
    const s = isObject(session) ? session : {};
    const id = text(s.payment_session_id);
    const url = text(s.payment_link_url);
    const expiresAt = new Date(text(s.expires_at) ?? '');
    if (
      !id ||
      !SESSION_ID.test(id) ||
      !url ||
      !url.startsWith('https://') ||
      s.reference_id !== request.reference ||
      s.amount !== request.amount ||
      s.currency !== 'IDR' ||
      Number.isNaN(expiresAt.getTime())
    ) {
      throw new XenditError('create session', 201, 'UNEXPECTED_RESPONSE');
    }
    return { providerCheckoutId: id, paymentUrl: url, expiresAt };
  }

  async createRefund(request: RefundRequest): Promise<Refund> {
    assertRefundRequest(request);
    if (request.platformFeeReturned > 0) {
      // Xendit leaves the split where it is, and pauses the transfers that could return it.
      throw new InvalidPaymentRequest('platformFeeReturned', 'xendit cannot return the fee');
    }
    const paymentId = await this.#paymentOf(request);
    const known = await this.#findRefund(request, paymentId);
    if (known) return known;
    let made: unknown;
    try {
      made = await this.#call('create refund', 'POST', '/v3/refunds', {
        headers: this.#paymentsHeaders(request),
        body: {
          reference_id: request.reference,
          payment_id: paymentId,
          amount: request.amount,
          reason: 'REQUESTED_BY_CUSTOMER',
        },
      });
    } catch (error) {
      if (!(error instanceof XenditError)) throw error;
      const refusal = REFUND_REFUSALS.get(error.code);
      if (refusal) throw new RefundRefused(refusal);
      if (error.code === 'DUPLICATE_ERROR') {
        // Another request with this reference got there first.
        const first = await this.#findRefund(request, paymentId);
        if (first) return first;
      }
      // Anything else, "already refunded" included, leaves the outcome unknown.
      throw error;
    }
    return this.#readRefund(made, request);
  }

  parseWebhook(
    rawBody: string,
    headers: Readonly<Record<string, string | undefined>>,
  ): PaymentEvent | RefundEvent | FeeSplitEvent | null {
    // A fixed token, not a signature, and no signed time: retries come for 24 hours, so age
    // cannot be a rule. A repeat is stopped by its event ID, recorded once by the caller.
    const token = headers['x-callback-token'];
    if (!token || !timingSafeEqual(digest(token), this.#webhookToken)) {
      throw new WebhookRejected('signature');
    }
    let p: unknown;
    try {
      p = JSON.parse(rawBody);
    } catch {
      throw new WebhookRejected('malformed');
    }
    if (!isObject(p)) throw new WebhookRejected('malformed');
    const data = isObject(p.data) ? p.data : {};
    switch (p.event) {
      case 'payment_session.completed':
      case 'payment_session.expired': {
        if (data.session_type !== 'PAY') return null;
        const paid = p.event === 'payment_session.completed';
        const id = text(data.payment_session_id);
        if (!id || data.status !== (paid ? 'COMPLETED' : 'EXPIRED')) {
          throw new WebhookRejected('malformed');
        }
        // An ID we could not store is left out: the order is still paid (ADR-0093).
        const payment = paid ? text(data.payment_id) : null;
        const providerPaymentId = payment && PAYMENT_ID.test(payment) ? payment : null;
        return {
          ...this.#common(p, data),
          // Two payments of one session are two events.
          eventId: [p.event, id, providerPaymentId].filter(Boolean).join(':'),
          outcome: paid ? 'paid' : 'expired',
          providerCheckoutId: id,
          providerPaymentId,
        };
      }
      case 'refund.succeeded':
      case 'refund.failed': {
        const id = text(data.refund_id);
        if (!id) throw new WebhookRejected('malformed');
        return {
          ...this.#common(p, data),
          eventId: `${p.event}:${id}`,
          outcome: p.event === 'refund.succeeded' ? 'refund_succeeded' : 'refund_failed',
          providerRefundId: id,
        };
      }
      case 'split.payment':
        return this.#feeSplit(p, data);
      default:
        // `payment.failure` included: the buyer may try again in the same session.
        return null;
    }
  }

  /** Our only split is the platform fee (ADR-0097). `reference_id` is the route's, not the order's. */
  #feeSplit(p: Json, data: Json): FeeSplitEvent | null {
    if (data.status === 'COMPLETED') return null;
    const id = text(data.id);
    const payment = text(data.payment_id);
    const providerPaymentId = payment && PAYMENT_ID.test(payment) ? payment : null;
    const given = text(data.payment_reference_id);
    const reference = given && given.length <= 128 ? given : null;
    const occurredAt = new Date(text(p.created) ?? '');
    if (
      data.status !== 'FAILED' ||
      !id ||
      (!providerPaymentId && !reference) ||
      typeof data.amount !== 'number' ||
      !Number.isSafeInteger(data.amount) ||
      data.currency !== 'IDR' ||
      Number.isNaN(occurredAt.getTime())
    ) {
      throw new WebhookRejected('malformed');
    }
    return {
      eventId: `split.payment.failed:${id}`,
      outcome: 'fee_split_failed',
      reference,
      providerPaymentId,
      amount: data.amount,
      occurredAt,
    };
  }

  #common(p: Json, data: Json) {
    const reference = text(data.reference_id);
    const amount = data.amount;
    const occurredAt = new Date(text(data.updated) ?? text(p.created) ?? '');
    if (
      !reference ||
      typeof amount !== 'number' ||
      !Number.isSafeInteger(amount) ||
      data.currency !== 'IDR' ||
      Number.isNaN(occurredAt.getTime())
    ) {
      throw new WebhookRejected('malformed');
    }
    return { reference, amount, occurredAt };
  }

  #paymentsHeaders(request: RefundRequest) {
    return { 'api-version': PAYMENTS_API_VERSION, 'for-user-id': request.sellerAccountId };
  }

  async #splitRule(fee: number): Promise<string> {
    const known = this.#splitRules.get(fee);
    if (known) return known;
    const rule = await this.#call('create split rule', 'POST', '/split_rules', {
      body: {
        name: `EventHub platform fee ${fee}`,
        routes: [
          {
            flat_amount: fee,
            currency: 'IDR',
            destination_account_id: this.#platformAccountId,
            reference_id: 'platform-fee',
          },
        ],
      },
    });
    const id = isObject(rule) ? text(rule.id) : null;
    if (!id) throw new XenditError('create split rule', 200, 'UNEXPECTED_RESPONSE');
    if (this.#splitRules.size >= MAX_CACHED_RULES) this.#splitRules.clear();
    this.#splitRules.set(fee, id);
    return id;
  }

  /** Refunds name the payment. Without ours, ask the session, which knows one of them. */
  async #paymentOf(request: RefundRequest): Promise<string> {
    if (request.providerPaymentId) return request.providerPaymentId;
    if (!SESSION_ID.test(request.providerCheckoutId)) throw new RefundRefused('refused');
    let session: unknown;
    try {
      session = await this.#call('get session', 'GET', `/sessions/${request.providerCheckoutId}`, {
        headers: { 'for-user-id': request.sellerAccountId },
      });
    } catch (error) {
      if (error instanceof XenditError && error.code === 'DATA_NOT_FOUND') {
        throw new RefundRefused('refused');
      }
      throw error;
    }
    const paymentId = isObject(session) ? text(session.payment_id) : null;
    if (!paymentId) throw new XenditError('get session', 200, 'NO_PAYMENT');
    return paymentId;
  }

  async #findRefund(request: RefundRequest, paymentId: string): Promise<Refund | null> {
    const list = await this.#call(
      'list refunds',
      'GET',
      `/v3/refunds?payment_id=${encodeURIComponent(paymentId)}`,
      { headers: this.#paymentsHeaders(request) },
    ).catch((error: unknown) => {
      if (error instanceof XenditError && error.code === 'REFUND_NOT_SUPPORTED') {
        throw new RefundRefused('not_refundable');
      }
      throw error;
    });
    if (!Array.isArray(list)) throw new XenditError('list refunds', 200, 'UNEXPECTED_RESPONSE');
    const mine = list.find((r) => isObject(r) && r.reference_id === request.reference) as unknown;
    return mine === undefined ? null : this.#readRefund(mine, request);
  }

  #readRefund(value: unknown, request: RefundRequest): Refund {
    const r = isObject(value) ? value : {};
    const id = text(r.refund_id);
    if (!id || r.reference_id !== request.reference) {
      throw new XenditError('refund', 200, 'UNEXPECTED_RESPONSE');
    }
    if (r.amount !== request.amount) {
      throw new InvalidPaymentRequest('reference', 'already used for a different refund');
    }
    if (r.status === 'FAILED') throw new RefundRefused('refused');
    return { providerRefundId: id };
  }

  async #call(
    operation: string,
    method: 'GET' | 'POST',
    path: string,
    request: { headers?: Record<string, string>; body?: Json },
  ): Promise<unknown> {
    let res: Response;
    let body: unknown;
    try {
      res = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...request.headers,
          ...(request.body ? { 'content-type': 'application/json' } : {}),
          authorization: this.#authorization,
        },
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      body = await res.json().catch(() => null);
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new XenditError(operation, null, timedOut ? 'TIMEOUT' : 'UNREACHABLE');
    }
    if (!res.ok) {
      const code = isObject(body) ? text(body.error_code) : null;
      throw new XenditError(
        operation,
        res.status,
        code && /^[A-Z_]{1,64}$/.test(code) ? code : 'UNKNOWN',
      );
    }
    return body;
  }
}
