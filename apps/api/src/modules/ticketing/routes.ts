import { z } from 'zod';
import {
  AppError,
  InvalidPaymentRequest,
  RefundRefused,
  WebhookRejected,
  createDomainEvent,
  notFound,
  type Actor,
  type FeeSplitEvent,
  type PaymentAlertKind,
  type PaymentEvent,
  type PaymentGateway,
  type RefundEvent,
} from '@eventhub/kernel';
import {
  enqueueEvent,
  setTenantContext,
  withTransaction,
  writeAudit,
  type Pool,
  type PoolClient,
} from '@eventhub/db';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { definePublicRoute, defineRoute, type AnyRoute } from '../../http/route.ts';
import { uuid } from '../../http/schemas.ts';
import { decodeCursor, encodeCursor, slugSchema } from '../event/routes.ts';
import { emailSchema } from '../identity/password.ts';
import type { Principal } from '../identity/authenticator.ts';
import { withOrganization, type OrganizationAccess } from '../tenancy/access.ts';

/**
 * Paid tickets (ADR-0081, building on ADR-0070). Organizers define ticket types; buyers order on
 * the public page and pay on the provider's page; the provider's signed webhook settles the
 * order. Every provider call goes through the PaymentGateway port.
 *
 * Paid checkout is on only when a gateway, the platform fee and the public site address are all
 * configured. The fee rate comes from configuration only: there is no number for it in code.
 * Buyer names and addresses are personal data: never in audit records, outbox payloads or logs.
 */
export interface TicketingSettings {
  gateway: PaymentGateway | null;
  platformFee: { basisPoints: number; flatRupiahPerTicket: number } | null;
  /** Whether a refund returns the platform fee (ADR-0083); null: refunds are off. */
  refundPlatformFee: 'return' | 'keep' | null;
  /** Public event site address with a {handle} placeholder. */
  publicSiteUrl: string | null;
}

/** ADR-0081: an unpaid order holds its seats this long, plus the grace below. */
export const HOLD_MINUTES = 15;
/** Seats stay held this long past the checkout's expiry, for a payment already on its way. */
export const HOLD_GRACE_MINUTES = 5;
export const MAX_TICKETS_PER_ORDER = 10;
export const MAX_TICKET_TYPES = 20;
const ORDER_PAGE_DEFAULT = 50;
const ORDER_PAGE_MAX = 200;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,200}$/;
const PUBLIC_ORDER_LIMIT = { max: 10, timeWindow: '1 minute' };
const MAX_WEBHOOK_BODY = 64 * 1024;
const SYSTEM: Actor = { type: 'system', id: null };

/** Outbox: a paid order's tickets were issued; the worker emails them to the buyer (ADR-0082). */
export const TICKETS_ISSUED = 'ticket_order.tickets_issued';
/** Outbox: the buyer's money went back; the worker tells them (ADR-0083). */
export const ORDER_REFUNDED = 'ticket_order.refunded';
/** Outbox: a paid order was paid again; the worker tells the buyer (ADR-0094). */
export const SECOND_PAYMENT_RECEIVED = 'ticket_order.second_payment_received';
/** Outbox: a ticket went to a new holder (ADR-0085); the worker emails it to them. */
export const TICKET_GUEST_NAMED = 'ticket_order.guest_named';
/** Outbox: a guest's ticket no longer works (ADR-0085); the worker tells them. */
export const TICKET_GUEST_WITHDRAWN = 'ticket_order.guest_withdrawn';

const handle = z.string().regex(/^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/);
const personName = z
  .string()
  .trim()
  .min(1, 'Enter your name.')
  .max(120)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Use plain text.');
const ticketName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'Use plain text.');
const rupiah = z.number().int().min(1).max(1_000_000_000);
const quantity = z.number().int().min(1).max(100_000);
const orderReference = z.string().regex(/^ord-[0-9a-f]{32}$/);

const eventParams = z.object({ organizationId: uuid, eventId: uuid }).strict();
const orderParams = z.object({ organizationId: uuid, eventId: uuid, orderId: uuid }).strict();
const typeParams = z.object({ organizationId: uuid, eventId: uuid, ticketTypeId: uuid }).strict();

const sellerAccountSchema = z
  .object({
    /** Whether this deployment can take payments at all (gateway, fee and site configured). */
    paidCheckoutAvailable: z.boolean(),
    /** Whether orders can be refunded here (ADR-0083): a gateway and the fee rule are set. */
    refundsAvailable: z.boolean(),
    account: z
      .object({
        provider: z.string(),
        status: z.enum(['pending', 'active']),
        createdAt: z.string(),
      })
      .nullable(),
  })
  .meta({ id: 'SellerAccountState' });

const ticketTypeSchema = z
  .object({
    id: z.string(),
    eventId: z.string(),
    name: z.string(),
    priceRupiah: z.number().int(),
    quantity: z.number().int(),
    /** Paid, or held by an order awaiting payment. */
    taken: z.number().int(),
    position: z.number().int(),
    archived: z.boolean(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TicketType' });

const ORDER_STATUSES = [
  'awaiting_payment',
  'paid',
  'expired',
  'failed',
  'needs_review',
  'refund_pending',
  'refunded',
] as const;
const refundSchema = z
  .object({
    status: z.enum(['pending', 'succeeded', 'failed']),
    amountRupiah: z.number().int(),
    /** The part of the amount returned out of EventHub's platform fee. */
    platformFeeReturnedRupiah: z.number().int(),
    /** False while the provider has not taken the request: asking again sends it. */
    sent: z.boolean(),
    /** not_refundable: never through the provider; the organizer repays the buyer (ADR-0091). */
    failureReason: z
      .enum(['insufficient_balance', 'refused', 'provider_failed', 'not_refundable'])
      .nullable(),
    requestedAt: z.string(),
    /** The organizer repaid the buyer outside EventHub and says so here (ADR-0092). */
    direct: z.boolean(),
    /** What they wrote about it; null for other refunds, and once the buyer is removed. */
    note: z.string().nullable(),
  })
  .meta({ id: 'TicketOrderRefund' });
type RefundDto = z.infer<typeof refundSchema>;

/** Orders of a cancelled event refunded per call (ADR-0084): each is a call to the provider. */
export const REFUND_BATCH = 10;
const eventRefundsSchema = z
  .object({
    /** Paid orders a run would refund now, including those whose last refund failed. */
    toRefund: z.object({ orders: z.number().int(), amountRupiah: z.number().int() }),
    /** Taken by the provider, not confirmed yet. */
    underWay: z.number().int(),
    refunded: z.number().int(),
    /** Of toRefund: the last refund did not go through. */
    failed: z.number().int(),
    /** The provider can never refund these: the organizer repays the buyers (ADR-0091). */
    repayDirectly: z.object({ orders: z.number().int(), amountRupiah: z.number().int() }),
    /** Paid through another payment provider: refunded there, not here. */
    elsewhere: z.number().int(),
  })
  .meta({ id: 'EventRefunds' });
const refundRunSchema = z
  .object({
    runStartedAt: z.iso.datetime(),
    /** Orders this run has not tried yet. */
    remaining: z.number().int(),
    /** Why the run cannot go on for now, or null. */
    stopped: z.enum(['insufficient_balance', 'payment_provider_unavailable']).nullable(),
    refunds: eventRefundsSchema,
  })
  .meta({ id: 'EventRefundRun' });
const orderSchema = z
  .object({
    id: z.string(),
    reference: z.string(),
    /** Both null once removed, five years after the payment (ADR-0086). */
    buyerName: z.string().nullable(),
    buyerEmail: z.string().nullable(),
    /**
     * awaiting_payment past its checkout's expiry reads as expired. refund_pending: a refund is
     * under way and its tickets admit nobody (ADR-0083).
     */
    status: z.enum(ORDER_STATUSES),
    amountRupiah: z.number().int(),
    platformFeeRupiah: z.number().int(),
    paidAmountRupiah: z.number().int().nullable(),
    paidLate: z.boolean(),
    lines: z.array(
      z.object({
        ticketTypeId: z.string(),
        name: z.string(),
        quantity: z.number().int(),
        unitPriceRupiah: z.number().int(),
      }),
    ),
    createdAt: z.string(),
    paidAt: z.string().nullable(),
    /** The latest refund asked for, if any (ADR-0083). */
    refund: refundSchema.nullable(),
    /**
     * Payments received after the order was already paid (ADR-0093), oldest first. EventHub staff
     * deal with them. returned is null while open, and when they were handled before ADR-0098.
     */
    secondPayments: z.array(
      z.object({
        amountRupiah: z.number().int(),
        receivedAt: z.iso.datetime(),
        handled: z.boolean(),
        returned: z.boolean().nullable(),
      }),
    ),
  })
  .meta({ id: 'TicketOrder' });

const offerSchema = z
  .object({
    selling: z.boolean(),
    ticketTypes: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        priceRupiah: z.number().int(),
        available: z.number().int(),
      }),
    ),
  })
  .meta({ id: 'PublicTicketOffer' });

const orderBody = z
  .object({
    /** Made once per checkout form: sending it again finds the same order (no second hold). */
    checkoutKey: uuid,
    name: personName,
    email: emailSchema,
    privacyConsent: z.literal(true, 'Agree to the privacy policy to buy tickets.'),
    /** Honeypot: hidden from people, filled in by naive bots. Must be empty. */
    website: z.string().max(200).optional(),
    lines: z
      .array(z.object({ ticketTypeId: uuid, quantity: z.number().int().min(1).max(10) }).strict())
      .min(1)
      .max(MAX_TICKETS_PER_ORDER)
      .refine((l) => new Set(l.map((x) => x.ticketTypeId)).size === l.length, {
        message: 'List each ticket type once.',
      })
      .refine((l) => l.reduce((n, x) => n + x.quantity, 0) <= MAX_TICKETS_PER_ORDER, {
        message: `At most ${MAX_TICKETS_PER_ORDER} tickets in one order.`,
      }),
  })
  .strict()
  .meta({ id: 'PublicTicketOrderRequest' });

const createdOrderSchema = z
  .object({
    reference: z.string(),
    paymentUrl: z.string(),
    amountRupiah: z.number().int(),
    expiresAt: z.string(),
  })
  .meta({ id: 'PublicTicketOrderCreated' });

/** One ticket on the buyer's order page (ADR-0085): never the holder's name. */
const orderTicketSchema = z
  .object({
    number: z.number().int(),
    ticketType: z.string(),
    /** Held by a guest the buyer named, not by the buyer. */
    guest: z.boolean(),
    used: z.boolean(),
    canChangeGuest: z.boolean(),
  })
  .meta({ id: 'PublicOrderTicket' });

/** ADR-0085: the buyer says who one ticket is for. Their own address takes it back. */
const guestBody = z
  .object({
    ticketNumber: z.number().int().min(1).max(10),
    name: personName,
    email: emailSchema,
    guestConsent: z.literal(true, 'Confirm that your guest agreed to this.'),
    /** Honeypot: hidden from people, filled in by naive bots. Must be empty. */
    website: z.string().max(200).optional(),
  })
  .strict();

const orderStatusSchema = z
  .object({
    status: z.enum(['awaiting_payment', 'paid', 'expired', 'failed', 'refunded']),
    amountRupiah: z.number().int(),
    ticketCount: z.number().int(),
    eventName: z.string(),
    /** Only while it can still be paid. */
    paymentUrl: z.string().nullable(),
    expiresAt: z.string(),
    /** Once issued, and until a refund is asked for (ADR-0085). */
    tickets: z.array(orderTicketSchema),
  })
  .meta({ id: 'PublicTicketOrderStatus' });

interface TicketTypeRow {
  id: string;
  event_id: string;
  name: string;
  price_rupiah: string;
  quantity: number;
  taken: string;
  position: number;
  archived_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const TYPE_COLUMNS = `t.id, t.event_id, t.name, t.price_rupiah, t.quantity, t.position,
  t.archived_at, t.version, t.created_at, t.updated_at,
  (SELECT coalesce(sum(l.quantity), 0) FROM eventhub.ticket_order_line l
     JOIN eventhub.ticket_order o ON o.id = l.order_id AND o.organization_id = l.organization_id
    WHERE l.ticket_type_id = t.id
      AND ((o.status IN ('paid', 'needs_review') AND o.refunded_at IS NULL)
           OR (o.status = 'awaiting_payment' AND o.hold_until > now()))) AS taken`;

const typeDto = (r: TicketTypeRow) => ({
  id: r.id,
  eventId: r.event_id,
  name: r.name,
  priceRupiah: Number(r.price_rupiah),
  quantity: r.quantity,
  taken: Number(r.taken),
  position: r.position,
  archived: r.archived_at !== null,
  version: r.version,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

/** Whether this deployment can take payments: gateway, fee and site address all configured. */
export function paidCheckoutAvailable(s: TicketingSettings): boolean {
  return s.gateway !== null && s.platformFee !== null && s.publicSiteUrl !== null;
}

/** Whether this deployment can refund orders: a gateway and the platform-fee rule are set. */
export function refundsAvailable(s: TicketingSettings): boolean {
  return s.gateway !== null && s.refundPlatformFee !== null;
}

/** The latest refund of order `o`, as RefundDto's JSON, or null. */
const REFUND_JSON = `(SELECT jsonb_build_object('status', f.status, 'amountRupiah', f.amount_rupiah,
          'platformFeeReturnedRupiah', f.platform_fee_returned_rupiah,
          'sent', f.provider_refund_id IS NOT NULL, 'failureReason', f.failure_reason,
          'direct', f.direct, 'note', f.note,
          'requestedAt', to_char(f.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
     FROM eventhub.ticket_refund f
    WHERE f.order_id = o.id AND f.organization_id = o.organization_id
    ORDER BY f.requested_at DESC, f.id LIMIT 1)`;

/** The buyer's way back from the payment page: the order's status page on the public site. */
export function orderReturnUrl(
  siteTemplate: string,
  siteHandle: string,
  reference: string,
): string {
  return `${siteTemplate.replace('{handle}', siteHandle)}/orders/${reference}`;
}

async function audit(
  client: PoolClient,
  organizationId: string,
  actor: Actor,
  action: string,
  targetType: string,
  targetId: string,
  correlationId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await writeAudit(client, {
    organizationId,
    actor,
    action,
    targetType,
    targetId,
    correlationId,
    metadata,
  });
}

interface RefundRules {
  gateway: PaymentGateway;
  feeRule: 'return' | 'keep';
}
interface RefundScope {
  pool: Pool;
  principal: Principal;
  organizationId: string;
}

/** What refunds need from configuration (ADR-0083), or a 409: they are off without it. */
function refundRules(s: TicketingSettings): RefundRules {
  if (!s.gateway || !s.refundPlatformFee) {
    throw new AppError('conflict', 'Refunds are not available on this EventHub yet.', {
      details: { reason: 'refunds_unavailable' },
    });
  }
  return { gateway: s.gateway, feeRule: s.refundPlatformFee };
}

const forRefunds = <T>(
  s: RefundScope,
  fn: (client: PoolClient, access: OrganizationAccess) => Promise<T>,
) => withOrganization(s.pool, s.principal, s.organizationId, 'billing.manage', fn);

/** Decides an order's refund and stops its tickets; finds the one under way or done, if any. */
async function requestRefund(
  client: PoolClient,
  access: OrganizationAccess,
  rules: RefundRules,
  at: { eventId: string; orderId: string },
  correlationId: string,
  metadata: Record<string, unknown> = {},
): Promise<{ outcome: string; refundId: string | null }> {
  const { rows } = await client.query<{ out_outcome: string; out_refund_id: string | null }>(
    'SELECT * FROM eventhub.request_order_refund($1, $2, $3, $4, $5)',
    [at.eventId, at.orderId, access.userId, rules.gateway.name, rules.feeRule === 'return'],
  );
  const r = rows[0]!;
  if (r.out_outcome === 'requested') {
    await audit(
      client,
      access.organizationId,
      { type: 'user', id: access.userId },
      'ticket_order.refund_requested',
      'ticket_order',
      at.orderId,
      correlationId,
      { eventId: at.eventId, refundId: r.out_refund_id, platformFee: rules.feeRule, ...metadata },
    );
  }
  return { outcome: r.out_outcome, refundId: r.out_refund_id };
}

/**
 * Sends a refund the provider has not taken yet; does nothing for any other. The provider is
 * called outside any transaction, and the reference makes it safe to send again after an unknown
 * outcome: the provider refunds once.
 */
async function sendRefund(
  scope: RefundScope,
  rules: RefundRules,
  at: { eventId: string; orderId: string; refundId: string },
  correlationId: string,
): Promise<'ok' | 'no_answer' | RefundRefused['reason']> {
  const { gateway } = rules;
  const unsent = await forRefunds(scope, async (client, access) => {
    const { rows } = await client.query<{
      reference: string;
      amount_rupiah: string;
      platform_fee_returned_rupiah: string;
      provider_checkout_id: string;
      provider_payment_id: string | null;
      provider_account_id: string;
    }>(
      `SELECT f.reference, f.amount_rupiah, f.platform_fee_returned_rupiah,
              o.provider_checkout_id, o.provider_payment_id, s.provider_account_id
         FROM eventhub.ticket_refund f
         JOIN eventhub.ticket_order o ON o.id = f.order_id AND o.organization_id = f.organization_id
         JOIN eventhub.seller_account s ON s.organization_id = f.organization_id
        WHERE f.organization_id = $1 AND f.id = $2
          AND f.status = 'pending' AND f.provider_refund_id IS NULL`,
      [access.organizationId, at.refundId],
    );
    return rows[0] ?? null;
  });
  if (!unsent) return 'ok';
  let sent: { providerRefundId: string } | RefundRefused;
  try {
    sent = await gateway.createRefund({
      reference: unsent.reference,
      sellerAccountId: unsent.provider_account_id,
      providerCheckoutId: unsent.provider_checkout_id,
      providerPaymentId: unsent.provider_payment_id,
      amount: Number(unsent.amount_rupiah),
      platformFeeReturned: Number(unsent.platform_fee_returned_rupiah),
    });
  } catch (error) {
    if (error instanceof InvalidPaymentRequest) throw error; // a bug: surfaces as 500
    if (!(error instanceof RefundRefused)) return 'no_answer';
    sent = error;
  }
  await forRefunds(scope, async (client, access) => {
    if (!(sent instanceof RefundRefused)) {
      await client.query('SELECT eventhub.record_refund_sent($1, $2)', [
        at.refundId,
        sent.providerRefundId,
      ]);
      return;
    }
    const { rows } = await client.query<{ result: string }>(
      'SELECT eventhub.refuse_order_refund($1, $2) AS result',
      [at.refundId, sent.reason],
    );
    if (rows[0]!.result !== 'refund_failed') return;
    await audit(
      client,
      access.organizationId,
      SYSTEM,
      'ticket_order.refund_failed',
      'ticket_order',
      at.orderId,
      correlationId,
      {
        eventId: at.eventId,
        refundId: at.refundId,
        provider: gateway.name,
        reason: sent.reason,
      },
    );
  });
  return sent instanceof RefundRefused ? sent.reason : 'ok';
}

/** Paid orders of event $2 with their latest refund, `f`. */
const PAID_ORDERS = `
  FROM eventhub.ticket_order o
  LEFT JOIN LATERAL (SELECT f.status, f.failure_reason, f.provider_refund_id,
                            f.requested_at
                       FROM eventhub.ticket_refund f
                      WHERE f.order_id = o.id AND f.organization_id = o.organization_id
                      ORDER BY f.requested_at DESC, f.id LIMIT 1) f ON true
 WHERE o.organization_id = $1 AND o.event_id = $2 AND o.status IN ('paid', 'needs_review')`;
/** The provider can never refund it (ADR-0091): asking again is no use. */
const REPAY_DIRECTLY = `(o.refunded_at IS NULL AND o.provider = $3 AND f.status = 'failed'
  AND f.failure_reason = 'not_refundable')`;
/** Needs a refund now: never asked for, failed, or never taken by the provider. */
const NEEDS_REFUND = `(o.refunded_at IS NULL AND o.provider = $3
  AND (f.status IS NULL OR (f.status = 'failed' AND f.failure_reason <> 'not_refundable')
       OR (f.status = 'pending' AND f.provider_refund_id IS NULL)))`;
const UNREFUNDED_ORDERS = `${PAID_ORDERS} AND ${NEEDS_REFUND}`;
/** Leaves out what already failed since the run started, $4, so a run always ends. */
const LEFT_IN_RUN = `AND (f.status IS DISTINCT FROM 'failed' OR f.requested_at < $4::timestamptz)`;

async function eventRefunds(
  client: PoolClient,
  organizationId: string,
  eventId: string,
  rules: RefundRules,
): Promise<z.infer<typeof eventRefundsSchema>> {
  const ev = await client.query(
    'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2',
    [organizationId, eventId],
  );
  if (ev.rowCount === 0) throw notFound('Event');
  const { rows } = await client.query<{
    orders: number;
    amount: string;
    under_way: number;
    refunded: number;
    failed: number;
    repay: number;
    repay_amount: string;
    elsewhere: number;
  }>(
    `SELECT count(*) FILTER (WHERE ${NEEDS_REFUND})::int AS orders,
            coalesce(sum(o.paid_amount_rupiah) FILTER (WHERE ${NEEDS_REFUND}), 0) AS amount,
            count(*) FILTER (WHERE f.status = 'pending' AND f.provider_refund_id IS NOT NULL)::int
              AS under_way,
            count(*) FILTER (WHERE o.refunded_at IS NOT NULL)::int AS refunded,
            count(*) FILTER (WHERE f.status = 'failed' AND ${NEEDS_REFUND})::int AS failed,
            count(*) FILTER (WHERE ${REPAY_DIRECTLY})::int AS repay,
            coalesce(sum(o.paid_amount_rupiah) FILTER (WHERE ${REPAY_DIRECTLY}), 0)
              AS repay_amount,
            count(*) FILTER (WHERE o.refunded_at IS NULL AND o.provider IS DISTINCT FROM $3)::int
              AS elsewhere
     ${PAID_ORDERS}`,
    [organizationId, eventId, rules.gateway.name],
  );
  const r = rows[0]!;
  return {
    toRefund: { orders: r.orders, amountRupiah: Number(r.amount) },
    underWay: r.under_way,
    refunded: r.refunded,
    failed: r.failed,
    repayDirectly: { orders: r.repay, amountRupiah: Number(r.repay_amount) },
    elsewhere: r.elsewhere,
  };
}

/** Records what the provider said about a refund, and tells the buyer when it was made. */
/** Why a ticket's guest cannot be changed (ADR-0085), by name_ticket_guest's outcome. */
const GUEST_REFUSALS: Readonly<Record<string, string>> = {
  refunded: 'This order was refunded, so its tickets no longer work.',
  closed: 'Guests can no longer be changed for this event.',
  used: 'This ticket has already been used.',
  blocked: 'This ticket cannot be changed online. Ask the organizer.',
  too_many: 'This ticket has changed hands too many times. Ask the organizer.',
};

/** Outbox: tell a guest that a ticket they were given no longer works (ADR-0085). */
async function tellGuestWithdrawn(
  client: PoolClient,
  organizationId: string,
  orderId: string,
  registrationId: string,
  correlationId: string,
): Promise<void> {
  await enqueueEvent(
    client,
    createDomainEvent({
      eventType: TICKET_GUEST_WITHDRAWN,
      schemaVersion: 1,
      actor: SYSTEM,
      organizationId,
      aggregateType: 'ticket_order',
      aggregateId: orderId,
      correlationId,
      payload: { registrationId },
    }),
  );
}

/** Tells EventHub staff that a payment or refund needs a person (ADR-0089). */
async function raisePaymentAlert(
  client: PoolClient,
  kind: PaymentAlertKind,
  provider: string,
  e: { reference: string; amount: number },
  correlationId: string,
): Promise<void> {
  await client.query('SELECT eventhub.raise_payment_alert($1, $2, $3, $4, $5)', [
    kind,
    provider,
    e.reference,
    e.amount,
    correlationId,
  ]);
}

/** Outbox: tell the buyer, and any guest, that the order is refunded or repaid. */
async function tellRefunded(
  client: PoolClient,
  actor: Actor,
  organizationId: string,
  refunded: { orderId: string; refundId: string; direct: boolean },
  correlationId: string,
): Promise<void> {
  await enqueueEvent(
    client,
    createDomainEvent({
      eventType: ORDER_REFUNDED,
      schemaVersion: 1,
      actor,
      organizationId,
      aggregateType: 'ticket_order',
      aggregateId: refunded.orderId,
      correlationId,
      payload: refunded,
    }),
  );
  const guests = await client.query<{ out_registration_id: string }>(
    'SELECT * FROM eventhub.order_guests($1, $2)',
    [refunded.orderId, organizationId],
  );
  for (const g of guests.rows) {
    await tellGuestWithdrawn(
      client,
      organizationId,
      refunded.orderId,
      g.out_registration_id,
      correlationId,
    );
  }
}

/** The order is paid and stays so; EventHub's fee is still with the organizer (ADR-0097). */
async function applyFeeSplitEvent(
  pool: Pool,
  provider: string,
  e: FeeSplitEvent,
  correlationId: string,
): Promise<void> {
  await withTransaction(pool, {}, async (client) => {
    const { rows } = await client.query<{
      out_order_id: string | null;
      out_organization_id: string | null;
      out_event_id: string | null;
    }>('SELECT * FROM eventhub.raise_fee_split_alert($1, $2, $3, $4, $5, $6)', [
      provider,
      e.eventId,
      e.reference,
      e.providerPaymentId,
      e.amount,
      correlationId,
    ]);
    const r = rows[0];
    if (!r?.out_order_id || !r.out_organization_id) return;
    await setTenantContext(client, r.out_organization_id);
    await audit(
      client,
      r.out_organization_id,
      SYSTEM,
      'ticket_order.fee_split_failed',
      'ticket_order',
      r.out_order_id,
      correlationId,
      { eventId: r.out_event_id, provider, feeRupiah: e.amount },
    );
  });
}

async function applyRefundEvent(
  pool: Pool,
  provider: string,
  e: RefundEvent,
  correlationId: string,
): Promise<void> {
  await withTransaction(pool, {}, async (client) => {
    const { rows } = await client.query<{
      out_result: string;
      out_refund_id: string | null;
      out_order_id: string | null;
      out_organization_id: string | null;
      out_event_id: string | null;
    }>('SELECT * FROM eventhub.apply_refund_event($1, $2, $3, $4, $5, $6, $7)', [
      provider,
      e.eventId,
      e.outcome,
      e.reference,
      e.providerRefundId,
      e.amount,
      e.occurredAt,
    ]);
    const r = rows[0]!;
    // ADR-0089: money moved, or may have, in a way only a person can sort out.
    const alert =
      r.out_result === 'unknown_refund' && e.outcome === 'refund_succeeded'
        ? 'refund_without_order'
        : r.out_result === 'refund_mismatch' || r.out_result === 'refund_conflict'
          ? r.out_result
          : null;
    if (alert) await raisePaymentAlert(client, alert, provider, e, correlationId);
    if (!r.out_order_id || !r.out_organization_id || r.out_result === 'ignored') return;
    await setTenantContext(client, r.out_organization_id);
    await audit(
      client,
      r.out_organization_id,
      SYSTEM,
      `ticket_order.${r.out_result}`,
      'ticket_order',
      r.out_order_id,
      correlationId,
      {
        eventId: r.out_event_id,
        refundId: r.out_refund_id,
        provider,
        reported: e.outcome,
        amountRupiah: e.amount,
      },
    );
    if (r.out_result !== 'refund_succeeded') return;
    await tellRefunded(
      client,
      SYSTEM,
      r.out_organization_id,
      { orderId: r.out_order_id, refundId: r.out_refund_id!, direct: false },
      correlationId,
    );
  });
}

async function lockType(
  client: PoolClient,
  organizationId: string,
  eventId: string,
  ticketTypeId: string,
): Promise<TicketTypeRow> {
  // Event first, then the type: the lock order of every path that changes seats.
  const ev = await client.query(
    'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2 FOR UPDATE',
    [organizationId, eventId],
  );
  if (ev.rowCount === 0) throw notFound('Event');
  const { rows } = await client.query<TicketTypeRow>(
    `SELECT ${TYPE_COLUMNS} FROM eventhub.ticket_type t
      WHERE t.organization_id = $1 AND t.event_id = $2 AND t.id = $3 FOR UPDATE OF t`,
    [organizationId, eventId, ticketTypeId],
  );
  if (!rows[0]) throw notFound('Ticket type');
  return rows[0];
}

export function ticketingRoutes(pool: Pool, settings: TicketingSettings): AnyRoute[] {
  return [
    // ── Seller account ────────────────────────────────────────────────────────────────────────
    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/payments/seller-account',
      operationId: 'getSellerAccount',
      summary:
        'Whether this organization can sell tickets: its seller account with the payment provider, if any, and whether this deployment takes payments at all (ADR-0081).',
      tags: ['ticketing'],
      requires: 'event.read',
      idempotent: false,
      schemas: {
        params: z.object({ organizationId: uuid }).strict(),
        response: { status: 200, schema: sellerAccountSchema },
      },
      async handler({ principal, params }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.read',
          async (client, access) => {
            const { rows } = await client.query<{
              provider: string;
              status: 'pending' | 'active';
              created_at: Date;
            }>(
              'SELECT provider, status, created_at FROM eventhub.seller_account WHERE organization_id = $1',
              [access.organizationId],
            );
            const a = rows[0];
            return {
              status: 200,
              body: {
                paidCheckoutAvailable: paidCheckoutAvailable(settings),
                refundsAvailable: refundsAvailable(settings),
                account: a
                  ? {
                      provider: a.provider,
                      status: a.status,
                      createdAt: a.created_at.toISOString(),
                    }
                  : null,
              },
            };
          },
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/payments/seller-account',
      operationId: 'createSellerAccount',
      summary:
        'Turn on ticket sales: creates the organization’s seller account with the payment provider (ADR-0081). Owners and billing admins only (billing.manage). 409 when paid checkout is not configured here; an existing account is returned as it is.',
      tags: ['ticketing'],
      requires: 'billing.manage',
      idempotent: true,
      schemas: {
        params: z.object({ organizationId: uuid }).strict(),
        response: { status: 200, schema: sellerAccountSchema },
      },
      async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
        const gateway = settings.gateway;
        if (!gateway || !paidCheckoutAvailable(settings)) {
          throw new AppError('conflict', 'Ticket sales are not available on this EventHub yet.', {
            details: { reason: 'paid_checkout_unavailable' },
          });
        }
        // Who asks, and for which organization, is checked before the provider is called.
        const request = await withOrganization(
          pool,
          principal,
          params.organizationId,
          'billing.manage',
          async (client, access) => {
            const { rows } = await client.query<{
              display_name: string;
              email: string;
              provider_account_id: string | null;
              status: 'pending' | 'active' | null;
            }>(
              `SELECT o.display_name, u.email, s.provider_account_id, s.status
                 FROM eventhub.organization o
                 LEFT JOIN eventhub.seller_account s ON s.organization_id = o.id,
                      eventhub.app_user u
                WHERE o.id = $1 AND u.id = $2`,
              [access.organizationId, access.userId],
            );
            return { organizationId: access.organizationId, ...rows[0]! };
          },
        );
        // The provider call is outside any transaction, and only made when no account is recorded:
        // a provider may open a second one (ADR-0090). If two requests race, the first is kept.
        const account =
          request.provider_account_id && request.status
            ? { providerAccountId: request.provider_account_id, status: request.status }
            : await gateway.createSellerAccount({
                organizationId: request.organizationId,
                businessName: request.display_name,
                email: request.email,
              });
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'billing.manage',
          (client, access) =>
            runIdempotentCommand(
              client,
              {
                actorId: principal.userId,
                scope: idempotencyScope,
                key: idempotencyKey!,
                body: {},
              },
              async () => {
                const { rows } = await client.query<{
                  provider: string;
                  status: 'pending' | 'active';
                  created_at: Date;
                  inserted: boolean;
                }>(
                  `INSERT INTO eventhub.seller_account (organization_id, provider, provider_account_id, status)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (organization_id) DO UPDATE SET status = EXCLUDED.status, updated_at = now()
                   WHERE eventhub.seller_account.provider_account_id = EXCLUDED.provider_account_id
                 RETURNING provider, status, created_at, (xmax = 0) AS inserted`,
                  [access.organizationId, gateway.name, account.providerAccountId, account.status],
                );
                let row = rows[0];
                if (!row) {
                  // A different account is already recorded: keep it, as it is.
                  const existing = await client.query<{
                    provider: string;
                    status: 'pending' | 'active';
                    created_at: Date;
                  }>(
                    'SELECT provider, status, created_at FROM eventhub.seller_account WHERE organization_id = $1',
                    [access.organizationId],
                  );
                  row = { ...existing.rows[0]!, inserted: false };
                }
                if (row.inserted) {
                  await audit(
                    client,
                    access.organizationId,
                    { type: 'user', id: access.userId },
                    'seller_account.created',
                    'organization',
                    access.organizationId,
                    correlationId,
                    { provider: row.provider, status: row.status },
                  );
                }
                return {
                  status: 200,
                  body: {
                    paidCheckoutAvailable: true,
                    refundsAvailable: refundsAvailable(settings),
                    account: {
                      provider: row.provider,
                      status: row.status,
                      createdAt: row.created_at.toISOString(),
                    },
                  },
                };
              },
            ),
        );
      },
    }),

    // ── Ticket types ──────────────────────────────────────────────────────────────────────────
    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/ticket-types',
      operationId: 'listTicketTypes',
      summary: 'An event’s ticket types, archived ones last, with how many are paid or held.',
      tags: ['ticketing'],
      requires: 'event.read',
      idempotent: false,
      schemas: {
        params: eventParams,
        response: {
          status: 200,
          schema: z.object({ data: z.array(ticketTypeSchema) }).meta({ id: 'TicketTypeList' }),
        },
      },
      async handler({ principal, params }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.read',
          async (client, access) => {
            const ev = await client.query(
              'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2',
              [access.organizationId, params.eventId],
            );
            if (ev.rowCount === 0) throw notFound('Event');
            const { rows } = await client.query<TicketTypeRow>(
              `SELECT ${TYPE_COLUMNS} FROM eventhub.ticket_type t
              WHERE t.organization_id = $1 AND t.event_id = $2
              ORDER BY t.archived_at IS NOT NULL, t.position, t.created_at, t.id`,
              [access.organizationId, params.eventId],
            );
            return { status: 200, body: { data: rows.map(typeDto) } };
          },
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/ticket-types',
      operationId: 'createTicketType',
      summary: `Add a ticket type: a name, a price in whole rupiah and how many there are. At most ${MAX_TICKET_TYPES} per event.`,
      tags: ['ticketing'],
      requires: 'event.update',
      idempotent: true,
      schemas: {
        params: eventParams,
        body: z
          .object({
            name: ticketName,
            priceRupiah: rupiah,
            quantity,
            position: z.number().int().min(0).max(999).optional(),
          })
          .strict()
          .meta({ id: 'CreateTicketTypeRequest' }),
        response: { status: 201, schema: ticketTypeSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.update',
          (client, access) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const ev = await client.query(
                  'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2 FOR UPDATE',
                  [access.organizationId, params.eventId],
                );
                if (ev.rowCount === 0) throw notFound('Event');
                const count = await client.query<{ n: string }>(
                  'SELECT count(*) AS n FROM eventhub.ticket_type WHERE organization_id = $1 AND event_id = $2 AND archived_at IS NULL',
                  [access.organizationId, params.eventId],
                );
                if (Number(count.rows[0]!.n) >= MAX_TICKET_TYPES) {
                  throw new AppError(
                    'conflict',
                    `An event can have at most ${MAX_TICKET_TYPES} ticket types on sale.`,
                    {
                      details: { reason: 'too_many_ticket_types' },
                    },
                  );
                }
                const ins = await client.query<{ id: string }>(
                  `INSERT INTO eventhub.ticket_type (organization_id, event_id, name, price_rupiah, quantity, position)
                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
                  [
                    access.organizationId,
                    params.eventId,
                    body.name,
                    body.priceRupiah,
                    body.quantity,
                    body.position ?? 0,
                  ],
                );
                const id = ins.rows[0]!.id;
                const { rows } = await client.query<TicketTypeRow>(
                  `SELECT ${TYPE_COLUMNS} FROM eventhub.ticket_type t WHERE t.id = $1`,
                  [id],
                );
                await audit(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'ticket_type.created',
                  'ticket_type',
                  id,
                  correlationId,
                  {
                    eventId: params.eventId,
                    priceRupiah: body.priceRupiah,
                    quantity: body.quantity,
                  },
                );
                return { status: 201, body: typeDto(rows[0]!) };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'PATCH',
      path: '/v1/organizations/:organizationId/events/:eventId/ticket-types/:ticketTypeId',
      operationId: 'updateTicketType',
      summary:
        'Change a ticket type’s name, price, quantity or position. A new price applies to new orders only; the quantity cannot go below what is paid or held. 409 version_conflict when it changed since it was loaded.',
      tags: ['ticketing'],
      requires: 'event.update',
      idempotent: true,
      schemas: {
        params: typeParams,
        body: z
          .object({
            expectedVersion: z.number().int().min(1),
            name: ticketName.optional(),
            priceRupiah: rupiah.optional(),
            quantity: quantity.optional(),
            position: z.number().int().min(0).max(999).optional(),
          })
          .strict()
          .refine((b) => Object.keys(b).some((k) => k !== 'expectedVersion'), {
            message: 'Nothing to change.',
          })
          .meta({ id: 'UpdateTicketTypeRequest' }),
        response: { status: 200, schema: ticketTypeSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.update',
          (client, access) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const current = await lockType(
                  client,
                  access.organizationId,
                  params.eventId,
                  params.ticketTypeId,
                );
                if (current.version !== body.expectedVersion) {
                  throw new AppError(
                    'conflict',
                    `The ticket type changed since you loaded it (now version ${current.version}). Reload and retry.`,
                    {
                      details: { reason: 'version_conflict' },
                    },
                  );
                }
                if (current.archived_at) {
                  throw new AppError('conflict', 'This ticket type is archived.', {
                    details: { reason: 'ticket_type_archived' },
                  });
                }
                if (body.quantity !== undefined && body.quantity < Number(current.taken)) {
                  throw new AppError(
                    'conflict',
                    `${current.taken} of these are paid or held: the quantity cannot be lower.`,
                    {
                      details: { reason: 'quantity_below_taken' },
                    },
                  );
                }
                await client.query(
                  `UPDATE eventhub.ticket_type
                    SET name = coalesce($2, name), price_rupiah = coalesce($3, price_rupiah),
                        quantity = coalesce($4, quantity), position = coalesce($5, position),
                        version = version + 1, updated_at = now()
                  WHERE id = $1`,
                  [
                    params.ticketTypeId,
                    body.name ?? null,
                    body.priceRupiah ?? null,
                    body.quantity ?? null,
                    body.position ?? null,
                  ],
                );
                const { rows } = await client.query<TicketTypeRow>(
                  `SELECT ${TYPE_COLUMNS} FROM eventhub.ticket_type t WHERE t.id = $1`,
                  [params.ticketTypeId],
                );
                const changed = Object.keys(body)
                  .filter((k) => k !== 'expectedVersion')
                  .sort();
                await audit(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'ticket_type.updated',
                  'ticket_type',
                  params.ticketTypeId,
                  correlationId,
                  {
                    eventId: params.eventId,
                    changed,
                    ...(body.priceRupiah !== undefined ? { priceRupiah: body.priceRupiah } : {}),
                    ...(body.quantity !== undefined ? { quantity: body.quantity } : {}),
                  },
                );
                return { status: 200, body: typeDto(rows[0]!) };
              },
            ),
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/ticket-types/:ticketTypeId/archive',
      operationId: 'archiveTicketType',
      summary: 'Stop selling a ticket type. Orders already made are kept; it is no longer offered.',
      tags: ['ticketing'],
      requires: 'event.update',
      idempotent: true,
      schemas: { params: typeParams, response: { status: 200, schema: ticketTypeSchema } },
      async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'event.update',
          (client, access) =>
            runIdempotentCommand(
              client,
              {
                actorId: principal.userId,
                scope: idempotencyScope,
                key: idempotencyKey!,
                body: {},
              },
              async () => {
                const current = await lockType(
                  client,
                  access.organizationId,
                  params.eventId,
                  params.ticketTypeId,
                );
                if (current.archived_at) {
                  throw new AppError('conflict', 'This ticket type is already archived.', {
                    details: { reason: 'ticket_type_archived' },
                  });
                }
                await client.query(
                  'UPDATE eventhub.ticket_type SET archived_at = now(), version = version + 1, updated_at = now() WHERE id = $1',
                  [params.ticketTypeId],
                );
                const { rows } = await client.query<TicketTypeRow>(
                  `SELECT ${TYPE_COLUMNS} FROM eventhub.ticket_type t WHERE t.id = $1`,
                  [params.ticketTypeId],
                );
                await audit(
                  client,
                  access.organizationId,
                  { type: 'user', id: access.userId },
                  'ticket_type.archived',
                  'ticket_type',
                  params.ticketTypeId,
                  correlationId,
                  { eventId: params.eventId },
                );
                return { status: 200, body: typeDto(rows[0]!) };
              },
            ),
        );
      },
    }),

    // ── Orders (organizer) ────────────────────────────────────────────────────────────────────
    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/orders',
      operationId: 'listTicketOrders',
      summary:
        'An event’s ticket orders, newest first, one page at a time (as ADR-0080). Buyer names and addresses are personal data: order.read.',
      tags: ['ticketing'],
      requires: 'order.read',
      idempotent: false,
      schemas: {
        params: eventParams,
        query: z
          .object({
            status: z.enum(ORDER_STATUSES).optional(),
            limit: z.coerce.number().int().min(1).max(ORDER_PAGE_MAX).default(ORDER_PAGE_DEFAULT),
            cursor: z.string().regex(CURSOR_RE).optional(),
          })
          .strict(),
        response: {
          status: 200,
          schema: z
            .object({ data: z.array(orderSchema), nextCursor: z.string().nullable() })
            .meta({ id: 'TicketOrderList' }),
        },
      },
      async handler({ principal, params, query }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'order.read',
          async (client, access) => {
            const ev = await client.query(
              'SELECT 1 FROM eventhub.event WHERE organization_id = $1 AND id = $2',
              [access.organizationId, params.eventId],
            );
            if (ev.rowCount === 0) throw notFound('Event');
            const cursor = query.cursor ? decodeCursor(query.cursor) : null;
            // The status shown: an unpaid order whose checkout has expired reads as expired.
            const { rows: found } = await client.query<{
              id: string;
              reference: string;
              buyer_name: string | null;
              buyer_email: string | null;
              status: (typeof ORDER_STATUSES)[number];
              amount_rupiah: string;
              platform_fee_rupiah: string;
              paid_amount_rupiah: string | null;
              paid_late: boolean;
              created_at: Date;
              paid_at: Date | null;
              created_us: string;
              refund: RefundDto | null;
              second_payments: Array<{
                amountRupiah: number;
                receivedAt: string;
                handled: boolean;
                returned: boolean | null;
              }>;
              lines: Array<{
                ticketTypeId: string;
                name: string;
                quantity: number;
                unitPriceRupiah: number;
              }>;
            }>(
              `SELECT x.*, eventhub.order_second_payments_v2(x.id) AS second_payments FROM (
               SELECT o.id, o.reference, o.buyer_name, o.buyer_email,
                      CASE WHEN o.refunded_at IS NOT NULL THEN 'refunded'
                           WHEN EXISTS (SELECT 1 FROM eventhub.ticket_refund p
                                         WHERE p.order_id = o.id AND p.organization_id = o.organization_id
                                           AND p.status = 'pending') THEN 'refund_pending'
                           WHEN o.status = 'awaiting_payment' AND o.expires_at <= now() THEN 'expired'
                           ELSE o.status END AS status,
                      ${REFUND_JSON} AS refund,
                      o.amount_rupiah, o.platform_fee_rupiah, o.paid_amount_rupiah, o.paid_late, o.created_at, o.paid_at,
                      (extract(epoch from o.created_at) * 1000000)::bigint::text AS created_us,
                      (SELECT coalesce(jsonb_agg(jsonb_build_object('ticketTypeId', l.ticket_type_id, 'name', t.name,
                                'quantity', l.quantity, 'unitPriceRupiah', l.unit_price_rupiah) ORDER BY t.position, t.name), '[]'::jsonb)
                         FROM eventhub.ticket_order_line l
                         JOIN eventhub.ticket_type t ON t.id = l.ticket_type_id AND t.organization_id = l.organization_id
                        WHERE l.order_id = o.id AND l.organization_id = o.organization_id) AS lines
                 FROM eventhub.ticket_order o
                WHERE o.organization_id = $1 AND o.event_id = $2
                  AND ($4::bigint IS NULL
                       OR (o.created_at, o.id) < (timestamptz 'epoch' + $4::bigint * interval '1 microsecond', $5::uuid))
             ) x
             WHERE ($3::text IS NULL OR x.status = $3)
             ORDER BY x.created_at DESC, x.id DESC
             LIMIT $6`,
              [
                access.organizationId,
                params.eventId,
                query.status ?? null,
                cursor?.createdUs ?? null,
                cursor?.id ?? null,
                query.limit + 1,
              ],
            );
            const rows = found.slice(0, query.limit);
            const last = rows.at(-1);
            return {
              status: 200,
              body: {
                data: rows.map((r) => ({
                  id: r.id,
                  reference: r.reference,
                  buyerName: r.buyer_name,
                  buyerEmail: r.buyer_email,
                  status: r.status,
                  amountRupiah: Number(r.amount_rupiah),
                  platformFeeRupiah: Number(r.platform_fee_rupiah),
                  paidAmountRupiah:
                    r.paid_amount_rupiah === null ? null : Number(r.paid_amount_rupiah),
                  paidLate: r.paid_late,
                  lines: r.lines.map((l) => ({ ...l, unitPriceRupiah: Number(l.unitPriceRupiah) })),
                  createdAt: r.created_at.toISOString(),
                  paidAt: r.paid_at?.toISOString() ?? null,
                  refund: r.refund,
                  secondPayments: r.second_payments,
                })),
                nextCursor:
                  found.length > query.limit && last
                    ? encodeCursor(last.created_us, last.id)
                    : null,
              },
            };
          },
        );
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/orders/:orderId/refund',
      operationId: 'refundTicketOrder',
      summary:
        'Refund a whole paid order (ADR-0083). Owners and billing admins only (billing.manage). Its tickets stop working at once; the seats go back on sale when the provider confirms. Asking again while a refund is under way or done returns that refund, and sends it if the provider never got it.',
      tags: ['ticketing'],
      requires: 'billing.manage',
      idempotent: true,
      schemas: { params: orderParams, response: { status: 200, schema: refundSchema } },
      async handler({ principal, params, correlationId, idempotencyKey, idempotencyScope }) {
        const rules = refundRules(settings);
        const scope = { pool, principal, organizationId: params.organizationId };
        // First the decision, on its own: from here the tickets admit nobody, whatever happens to
        // the provider call. Its key makes a repeated request find the same refund.
        const decided = await forRefunds(scope, (client, access) =>
          runIdempotentCommand(
            client,
            { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body: {} },
            async () => {
              const r = await requestRefund(client, access, rules, params, correlationId);
              if (r.outcome === 'not_found') throw notFound('Order');
              if (r.outcome === 'not_paid') {
                throw new AppError('conflict', 'Only a paid order can be refunded.', {
                  details: { reason: 'order_not_paid' },
                });
              }
              if (!r.refundId) {
                throw new AppError(
                  'conflict',
                  'This order was paid through another payment provider. Refund it there.',
                  { details: { reason: 'other_provider' } },
                );
              }
              return { status: 200, body: { refundId: r.refundId } };
            },
          ),
        );
        const { refundId } = decided.body as { refundId: string };
        const sent = await sendRefund(scope, rules, { ...params, refundId }, correlationId);
        if (sent === 'no_answer') {
          throw new AppError(
            'service_unavailable',
            'The payment provider did not answer, so the refund is not confirmed yet. The tickets are on hold. Try again in a moment; the buyer is never refunded twice.',
            { details: { reason: 'payment_provider_unavailable' } },
          );
        }
        return forRefunds(scope, async (client, access) => {
          const { rows } = await client.query<{ refund: RefundDto }>(
            `SELECT ${REFUND_JSON} AS refund FROM eventhub.ticket_order o
              WHERE o.organization_id = $1 AND o.id = $2`,
            [access.organizationId, params.orderId],
          );
          return { status: 200, body: rows[0]!.refund };
        });
      },
    }),

    // ADR-0092: for an order the provider can never refund.
    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/orders/:orderId/repaid',
      operationId: 'markTicketOrderRepaid',
      summary:
        'Record that the organizer repaid the buyer of an order the payment provider can never refund (ADR-0092). Owners and billing admins only (billing.manage). Moves no money. The order’s tickets stop working, its seats go back on sale and the buyer is emailed. Cannot be undone. 409 for any other order.',
      tags: ['ticketing'],
      requires: 'billing.manage',
      idempotent: true,
      schemas: {
        params: orderParams,
        body: z
          .object({
            note: z
              .string()
              .trim()
              .min(1, 'Say how and when you repaid the buyer.')
              .max(500, 'Use at most 500 characters.'),
          })
          .strict()
          .meta({ id: 'MarkOrderRepaidRequest' }),
        response: { status: 200, schema: refundSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'billing.manage',
          (client, access) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const marked = await client.query<{
                  out_outcome: string;
                  out_refund_id: string | null;
                }>('SELECT * FROM eventhub.mark_order_repaid($1, $2, $3, $4)', [
                  params.eventId,
                  params.orderId,
                  access.userId,
                  body.note,
                ]);
                const { out_outcome: outcome, out_refund_id: refundId } = marked.rows[0]!;
                if (outcome === 'not_found') throw notFound('Order');
                if (outcome === 'already_refunded') {
                  throw new AppError(
                    'conflict',
                    'This order is already refunded, or a refund is under way.',
                    { details: { reason: 'already_refunded' } },
                  );
                }
                if (!refundId) {
                  throw new AppError(
                    'conflict',
                    'Only an order the payment provider cannot refund can be marked as repaid. Refund this one instead.',
                    { details: { reason: 'not_repayable' } },
                  );
                }
                const { rows } = await client.query<{ refund: RefundDto }>(
                  `SELECT ${REFUND_JSON} AS refund FROM eventhub.ticket_order o
                    WHERE o.organization_id = $1 AND o.id = $2`,
                  [access.organizationId, params.orderId],
                );
                const actor: Actor = { type: 'user', id: access.userId };
                // The note stays with the order, where it can be erased; the audit log keeps none.
                await audit(
                  client,
                  access.organizationId,
                  actor,
                  'ticket_order.repaid_directly',
                  'ticket_order',
                  params.orderId,
                  correlationId,
                  { eventId: params.eventId, refundId, amountRupiah: rows[0]!.refund.amountRupiah },
                );
                await tellRefunded(
                  client,
                  actor,
                  access.organizationId,
                  { orderId: params.orderId, refundId, direct: true },
                  correlationId,
                );
                return { status: 200, body: rows[0]!.refund };
              },
            ),
        );
      },
    }),

    // ADR-0084: a cancelled event's orders, all together.
    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId/events/:eventId/refunds',
      operationId: 'getEventRefunds',
      summary:
        'How far refunding an event’s paid orders is: counts and amounts, no buyer data (ADR-0084). billing.manage.',
      tags: ['ticketing'],
      requires: 'billing.manage',
      idempotent: false,
      schemas: { params: eventParams, response: { status: 200, schema: eventRefundsSchema } },
      async handler({ principal, params }) {
        const rules = refundRules(settings);
        return forRefunds(
          { pool, principal, organizationId: params.organizationId },
          async (client, access) => ({
            status: 200,
            body: await eventRefunds(client, access.organizationId, params.eventId, rules),
          }),
        );
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/v1/organizations/:organizationId/events/:eventId/refunds',
      operationId: 'refundCancelledEvent',
      summary:
        'Refund the paid orders of a cancelled event, a few per call (ADR-0084). Owners and billing admins only (billing.manage). Send back runStartedAt and repeat until remaining is 0 or stopped says why; orders that fail are not tried again in the same run. 409 when the event is not cancelled.',
      tags: ['ticketing'],
      requires: 'billing.manage',
      idempotent: false,
      idempotencyExempt:
        'Each order has at most one refund under way or done, and a refund is sent again under its own reference: a repeat carries on, and no buyer is refunded twice.',
      schemas: {
        params: eventParams,
        body: z
          .object({
            /** From the first answer of this run; left out to start one. */
            runStartedAt: z.iso.datetime().optional(),
          })
          .strict(),
        response: { status: 200, schema: refundRunSchema },
      },
      async handler({ principal, params, body, correlationId }) {
        const rules = refundRules(settings);
        const scope = { pool, principal, organizationId: params.organizationId };
        const run = await forRefunds(scope, async (client, access) => {
          const ev = await client.query<{ cancelled: boolean; now: Date }>(
            `SELECT cancelled_at IS NOT NULL AS cancelled, now() AS now FROM eventhub.event
              WHERE organization_id = $1 AND id = $2`,
            [access.organizationId, params.eventId],
          );
          if (!ev.rows[0]) throw notFound('Event');
          if (!ev.rows[0].cancelled) {
            throw new AppError(
              'conflict',
              'Only a cancelled event’s orders can be refunded together.',
              {
                details: { reason: 'event_not_cancelled' },
              },
            );
          }
          const startedAt = body.runStartedAt ?? ev.rows[0].now.toISOString();
          const { rows } = await client.query<{ id: string }>(
            `SELECT o.id ${UNREFUNDED_ORDERS} ${LEFT_IN_RUN}
              ORDER BY o.paid_at, o.id LIMIT ${REFUND_BATCH}`,
            [access.organizationId, params.eventId, rules.gateway.name, startedAt],
          );
          return { startedAt, orderIds: rows.map((r) => r.id) };
        });
        // One order at a time, each decided and sent on its own: whatever stops this, every order
        // is either refunded, under way, or still to do.
        let stopped: 'insufficient_balance' | 'payment_provider_unavailable' | null = null;
        for (const orderId of run.orderIds) {
          const at = { eventId: params.eventId, orderId };
          const r = await forRefunds(scope, (client, access) =>
            requestRefund(client, access, rules, at, correlationId, { eventCancelled: true }),
          );
          if (!r.refundId) continue;
          const sent = await sendRefund(
            scope,
            rules,
            { ...at, refundId: r.refundId },
            correlationId,
          );
          // The next orders would meet the same answer.
          if (sent === 'no_answer') stopped = 'payment_provider_unavailable';
          if (sent === 'insufficient_balance') stopped = 'insufficient_balance';
          if (stopped) break;
        }
        return forRefunds(scope, async (client, access) => {
          const left = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n ${UNREFUNDED_ORDERS} ${LEFT_IN_RUN}`,
            [access.organizationId, params.eventId, rules.gateway.name, run.startedAt],
          );
          return {
            status: 200,
            body: {
              runStartedAt: run.startedAt,
              remaining: left.rows[0]!.n,
              stopped,
              refunds: await eventRefunds(client, access.organizationId, params.eventId, rules),
            },
          };
        });
      },
    }),

    // ── Public: offer, order, status ──────────────────────────────────────────────────────────
    definePublicRoute({
      method: 'GET',
      path: '/v1/public/sites/:handle/events/:eventSlug/tickets',
      operationId: 'getPublicTicketOffer',
      summary:
        'The ticket types on sale for a public event and how many are left. selling is false when the organizer does not sell (yet), the event is over or cancelled, or this EventHub takes no payments.',
      tags: ['public'],
      idempotent: false,
      rateLimit: { max: 120, timeWindow: '1 minute' },
      schemas: {
        params: z.object({ handle, eventSlug: slugSchema }).strict(),
        response: { status: 200, schema: offerSchema },
      },
      async handler({ params }) {
        const { rows } = await withTransaction(pool, {}, (client) =>
          client.query<{
            out_selling: boolean;
            out_ticket_type_id: string | null;
            out_name: string | null;
            out_price_rupiah: string | null;
            out_available: string | null;
          }>('SELECT * FROM eventhub.public_ticket_offer($1, $2)', [
            params.handle,
            params.eventSlug,
          ]),
        );
        if (rows.length === 0) throw notFound('Page');
        return {
          status: 200,
          body: {
            selling: rows[0]!.out_selling && paidCheckoutAvailable(settings),
            ticketTypes: rows
              .filter((r) => r.out_ticket_type_id !== null)
              .map((r) => ({
                id: r.out_ticket_type_id!,
                name: r.out_name!,
                priceRupiah: Number(r.out_price_rupiah),
                available: Number(r.out_available),
              })),
          },
        };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/public/sites/:handle/events/:eventSlug/orders',
      operationId: 'createPublicTicketOrder',
      summary: `Order tickets: holds them for ${HOLD_MINUTES} minutes and answers with the provider’s payment page. The same checkoutKey again returns the same order. 409 when sold out, not on sale or closed; 503 when the payment provider cannot be reached (retry with the same checkoutKey).`,
      tags: ['public'],
      idempotent: false,
      idempotencyExempt:
        'Keyed by checkoutKey: repeating it finds the same order and the same checkout.',
      rateLimit: PUBLIC_ORDER_LIMIT,
      schemas: {
        params: z.object({ handle, eventSlug: slugSchema }).strict(),
        body: orderBody,
        response: { status: 201, schema: createdOrderSchema },
      },
      async handler({ params, body, correlationId }) {
        const gateway = settings.gateway;
        const fee = settings.platformFee;
        const site = settings.publicSiteUrl;
        if (!gateway || !fee || !site) {
          throw new AppError('conflict', 'Tickets are not on sale.', {
            details: { reason: 'not_selling' },
          });
        }
        // A filled honeypot is refused like a closed sale: nothing is held.
        if (body.website) {
          throw new AppError('conflict', 'Tickets are not on sale.', {
            details: { reason: 'not_selling' },
          });
        }
        const reference = `ord-${body.checkoutKey.replaceAll('-', '')}`;
        const order = await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_outcome: string;
            out_order_id: string | null;
            out_organization_id: string | null;
            out_event_id: string | null;
            out_amount: string | null;
            out_fee: string | null;
            out_expires_at: Date | null;
            out_seller_account_id: string | null;
          }>(
            'SELECT * FROM eventhub.public_create_ticket_order($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
            [
              params.handle,
              params.eventSlug,
              body.email,
              body.name,
              JSON.stringify(body.lines),
              reference,
              fee.basisPoints,
              fee.flatRupiahPerTicket,
              HOLD_MINUTES,
              HOLD_GRACE_MINUTES,
            ],
          );
          const r = rows[0]!;
          if (r.out_outcome === 'created' && r.out_organization_id && r.out_order_id) {
            await setTenantContext(client, r.out_organization_id);
            await audit(
              client,
              r.out_organization_id,
              SYSTEM,
              'ticket_order.created',
              'ticket_order',
              r.out_order_id,
              correlationId,
              {
                eventId: r.out_event_id,
                amountRupiah: Number(r.out_amount),
                platformFeeRupiah: Number(r.out_fee),
                source: 'public_site',
              },
            );
          }
          return r;
        });
        switch (order.out_outcome) {
          case 'created':
            break;
          case 'existing':
            // A repeat after the hold ended: the order cannot be paid any more.
            if (order.out_expires_at! <= new Date()) {
              throw new AppError('conflict', 'This order has expired. Start again.', {
                details: { reason: 'order_expired' },
              });
            }
            break;
          case 'sold_out':
            throw new AppError('conflict', 'Not enough tickets are left.', {
              details: { reason: 'sold_out' },
            });
          case 'invalid_lines':
            throw new AppError('validation_failed', 'Choose tickets that are on sale.', {
              details: {
                fields: [{ path: 'body.lines', message: 'Choose tickets that are on sale.' }],
              },
            });
          case 'not_selling':
          case 'fee_exceeds_price':
            throw new AppError('conflict', 'Tickets are not on sale.', {
              details: { reason: 'not_selling' },
            });
          case 'closed':
            throw new AppError('conflict', 'Ticket sales are closed.', {
              details: { reason: 'sales_closed' },
            });
          case 'cancelled':
            throw new AppError('conflict', 'This event is cancelled.', {
              details: { reason: 'event_cancelled' },
            });
          case 'reference_taken':
            throw new AppError('conflict', 'Start the order again.', {
              details: { reason: 'checkout_key_used' },
            });
          default:
            throw notFound('Page');
        }
        if (order.out_outcome === 'existing') {
          // The checkout already stored for this order: a provider may open a second one for the
          // same reference (ADR-0090), which must not replace it.
          const stored = await withTransaction(pool, {}, async (client) => {
            const res = await client.query<{ out_payment_url: string | null }>(
              'SELECT out_payment_url FROM eventhub.public_ticket_order_status($1)',
              [reference],
            );
            return res.rows[0]?.out_payment_url ?? null;
          });
          if (stored) {
            return {
              status: 201,
              body: {
                reference,
                paymentUrl: stored,
                amountRupiah: Number(order.out_amount),
                expiresAt: order.out_expires_at!.toISOString(),
              },
            };
          }
        }
        const returnUrl = orderReturnUrl(site, params.handle, reference);
        let checkout;
        try {
          checkout = await gateway.createCheckout({
            reference,
            sellerAccountId: order.out_seller_account_id!,
            amount: Number(order.out_amount),
            platformFee: Number(order.out_fee),
            description: `Tickets (${reference})`,
            payerEmail: body.email,
            successUrl: returnUrl,
            failureUrl: returnUrl,
            expiresAt: order.out_expires_at!,
          });
        } catch (error) {
          if (error instanceof InvalidPaymentRequest) throw error; // a bug: surfaces as 500
          throw new AppError(
            'service_unavailable',
            'Payments are unavailable right now. Try again in a moment.',
            {
              details: { reason: 'payment_provider_unavailable' },
            },
          );
        }
        const attached = await withTransaction(pool, {}, async (client) => {
          const res = await client.query<{ ok: boolean }>(
            'SELECT eventhub.public_attach_checkout($1, $2, $3, $4) AS ok',
            [reference, gateway.name, checkout.providerCheckoutId, checkout.paymentUrl],
          );
          return res.rows[0]!.ok;
        });
        if (!attached) {
          throw new AppError('conflict', 'Start the order again.', {
            details: { reason: 'checkout_key_used' },
          });
        }
        return {
          status: 201,
          body: {
            reference,
            paymentUrl: checkout.paymentUrl,
            amountRupiah: Number(order.out_amount),
            expiresAt: order.out_expires_at!.toISOString(),
          },
        };
      },
    }),

    definePublicRoute({
      method: 'GET',
      path: '/v1/public/orders/:reference',
      operationId: 'getPublicTicketOrderStatus',
      summary: 'Where a buyer’s order stands, by its reference: no name or address.',
      tags: ['public'],
      idempotent: false,
      rateLimit: { max: 60, timeWindow: '1 minute' },
      schemas: {
        params: z.object({ reference: orderReference }).strict(),
        response: { status: 200, schema: orderStatusSchema },
      },
      async handler({ params }) {
        const { rows, tickets } = await withTransaction(pool, {}, async (client) => {
          const order = await client.query<{
            out_status: 'awaiting_payment' | 'paid' | 'expired' | 'failed' | 'refunded';
            out_amount: string;
            out_ticket_count: number;
            out_event_name: string;
            out_payment_url: string | null;
            out_expires_at: Date;
          }>('SELECT * FROM eventhub.public_ticket_order_status($1)', [params.reference]);
          const held = await client.query<{
            out_number: number;
            out_ticket_type: string;
            out_guest: boolean;
            out_used: boolean;
            out_can_change: boolean;
          }>('SELECT * FROM eventhub.public_order_tickets($1)', [params.reference]);
          return { rows: order.rows, tickets: held.rows };
        });
        const r = rows[0];
        if (!r) throw notFound('Order');
        return {
          status: 200,
          body: {
            status: r.out_status,
            amountRupiah: Number(r.out_amount),
            ticketCount: r.out_ticket_count,
            eventName: r.out_event_name,
            paymentUrl: r.out_payment_url,
            expiresAt: r.out_expires_at.toISOString(),
            tickets: tickets.map((t) => ({
              number: t.out_number,
              ticketType: t.out_ticket_type,
              guest: t.out_guest,
              used: t.out_used,
              canChangeGuest: t.out_can_change,
            })),
          },
        };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/public/orders/:reference/guests',
      operationId: 'nameTicketGuest',
      summary:
        'Give one ticket of a paid order to a guest, by the order’s reference (ADR-0085). The guest becomes an attendee and is emailed the ticket with a new QR code; the old code stops working. The buyer’s own address takes the ticket back. 409 once used, refunded, or closed.',
      tags: ['public'],
      idempotent: false,
      idempotencyExempt:
        'Naming the person who already holds the ticket changes nothing and sends nothing.',
      rateLimit: PUBLIC_ORDER_LIMIT,
      schemas: {
        params: z.object({ reference: orderReference }).strict(),
        body: guestBody,
        response: {
          status: 200,
          schema: z
            .object({ outcome: z.enum(['named', 'renamed', 'unchanged']) })
            .meta({ id: 'TicketGuestResult' }),
        },
      },
      async handler({ params, body, correlationId }) {
        if (body.website) throw notFound('Order');
        const outcome = await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_outcome: string;
            out_organization_id: string | null;
            out_event_id: string | null;
            out_order_id: string | null;
            out_registration_id: string | null;
            out_ticket_id: string | null;
            out_withdrawn_registration_id: string | null;
          }>('SELECT * FROM eventhub.name_ticket_guest($1, $2, $3, $4)', [
            params.reference,
            body.ticketNumber,
            body.name,
            body.email,
          ]);
          const r = rows[0]!;
          if (r.out_outcome !== 'named' && r.out_outcome !== 'renamed') return r.out_outcome;
          const organizationId = r.out_organization_id!;
          await setTenantContext(client, organizationId);
          await audit(
            client,
            organizationId,
            SYSTEM,
            `ticket_order.guest_${r.out_outcome}`,
            'ticket_order',
            r.out_order_id!,
            correlationId,
            {
              eventId: r.out_event_id,
              ticketNumber: body.ticketNumber,
              registrationId: r.out_registration_id,
              ...(r.out_withdrawn_registration_id
                ? { previousRegistrationId: r.out_withdrawn_registration_id }
                : {}),
              source: 'public_site',
            },
          );
          if (r.out_outcome === 'renamed') return r.out_outcome;
          await enqueueEvent(
            client,
            createDomainEvent({
              eventType: TICKET_GUEST_NAMED,
              schemaVersion: 1,
              actor: SYSTEM,
              organizationId,
              aggregateType: 'ticket_order',
              aggregateId: r.out_order_id!,
              correlationId,
              payload: { ticketId: r.out_ticket_id },
            }),
          );
          if (r.out_withdrawn_registration_id) {
            await tellGuestWithdrawn(
              client,
              organizationId,
              r.out_order_id!,
              r.out_withdrawn_registration_id,
              correlationId,
            );
          }
          return r.out_outcome;
        });
        if (outcome === 'named' || outcome === 'renamed' || outcome === 'unchanged') {
          return { status: 200, body: { outcome } };
        }
        const refusal = GUEST_REFUSALS[outcome];
        if (!refusal) throw notFound('Ticket');
        throw new AppError('conflict', refusal, { details: { reason: `ticket_${outcome}` } });
      },
    }),

    // ── Webhook ───────────────────────────────────────────────────────────────────────────────
    definePublicRoute({
      method: 'POST',
      path: '/v1/webhooks/payments',
      operationId: 'receivePaymentWebhook',
      summary:
        "The payment provider's signed webhook: a payment paid, expired or failed, a refund made or failed (ADR-0083), or a platform fee that could not be moved (ADR-0097). 204 when applied or ignored; 401 for a bad or stale signature. Off (404) without a gateway.",
      tags: ['webhooks'],
      idempotent: false,
      idempotencyExempt:
        "The provider's event ID is recorded once; a retried delivery of the same event is a no-op.",
      rateLimit: { max: 600, timeWindow: '1 minute' },
      bodyLimit: MAX_WEBHOOK_BODY,
      rawBody: true,
      schemas: { body: z.string().max(MAX_WEBHOOK_BODY), response: { status: 204 } },
      async handler({ body, headers, correlationId }) {
        const gateway = settings.gateway;
        if (!gateway) throw new AppError('not_found', 'Route not found.');
        let event;
        try {
          event = gateway.parseWebhook(body, headers, new Date());
        } catch (error) {
          if (error instanceof WebhookRejected) {
            throw error.reason === 'malformed'
              ? new AppError('validation_failed', 'Unrecognised webhook payload.')
              : new AppError('unauthenticated', 'Invalid or expired webhook signature.', {
                  details: { reason: `webhook_${error.reason}` },
                });
          }
          throw error;
        }
        if (!event) return { status: 204, body: null };
        if (event.outcome === 'refund_succeeded' || event.outcome === 'refund_failed') {
          await applyRefundEvent(pool, gateway.name, event, correlationId);
          return { status: 204, body: null };
        }
        if (event.outcome === 'fee_split_failed') {
          await applyFeeSplitEvent(pool, gateway.name, event, correlationId);
          return { status: 204, body: null };
        }
        const e = event as PaymentEvent;
        await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_result: string;
            out_order_id: string | null;
            out_organization_id: string | null;
            out_event_id: string | null;
          }>('SELECT * FROM eventhub.apply_payment_event($1, $2, $3, $4, $5, $6, $7, $8)', [
            gateway.name,
            e.eventId,
            e.outcome,
            e.reference,
            e.providerCheckoutId,
            e.amount,
            e.occurredAt,
            e.providerPaymentId,
          ]);
          const r = rows[0]!;
          if (r.out_result === 'unknown_order' && e.outcome === 'paid') {
            // Money for an order that is not here, such as one deleted unpaid (ADR-0086): a
            // person must look, so leave a trace.
            await client.query('SELECT eventhub.record_payment_without_order($1, $2, $3, $4)', [
              gateway.name,
              e.reference,
              e.amount,
              correlationId,
            ]);
            await raisePaymentAlert(
              client,
              'payment_without_order',
              gateway.name,
              e,
              correlationId,
            );
            return;
          }
          if (
            e.outcome === 'paid' &&
            (r.out_result === 'amount_mismatch' || r.out_result === 'checkout_mismatch')
          ) {
            await raisePaymentAlert(client, r.out_result, gateway.name, e, correlationId);
          }
          let secondPaymentAlert: string | null = null;
          if (r.out_result === 'second_payment') {
            // The order keeps its first payment; staff return this one (ADR-0093).
            const raised = await client.query<{ id: string | null }>(
              'SELECT eventhub.raise_second_payment_alert($1, $2, $3, $4, $5) AS id',
              [gateway.name, e.reference, e.providerPaymentId, e.amount, correlationId],
            );
            secondPaymentAlert = raised.rows[0]!.id;
            if (!secondPaymentAlert) return; // this payment is already known
          }
          if (!r.out_order_id || !r.out_organization_id || r.out_result === 'ignored') return;
          await setTenantContext(client, r.out_organization_id);
          // Amounts and states only; never the buyer.
          await audit(
            client,
            r.out_organization_id,
            SYSTEM,
            `ticket_order.${r.out_result}`,
            'ticket_order',
            r.out_order_id,
            correlationId,
            {
              eventId: r.out_event_id,
              provider: gateway.name,
              ...(e.outcome === 'paid' ? { paidAmountRupiah: e.amount } : {}),
            },
          );
          if (secondPaymentAlert) {
            await enqueueEvent(
              client,
              createDomainEvent({
                eventType: SECOND_PAYMENT_RECEIVED,
                schemaVersion: 1,
                actor: SYSTEM,
                organizationId: r.out_organization_id,
                aggregateType: 'ticket_order',
                aggregateId: r.out_order_id,
                correlationId,
                payload: { alertId: secondPaymentAlert },
              }),
            );
          }
          if (r.out_result !== 'paid' && r.out_result !== 'paid_late') return;
          // ADR-0082: the buyer becomes an attendee and gets one ticket per seat, in the same
          // transaction as the payment, so a paid order never lacks its tickets.
          const issued = await client.query<{
            out_outcome: string;
            out_registration_id: string | null;
            out_tickets: number;
            out_registration_created: boolean;
          }>('SELECT * FROM eventhub.issue_order_tickets($1)', [r.out_order_id]);
          const t = issued.rows[0]!;
          if (t.out_outcome !== 'issued' || !t.out_registration_id) return;
          await audit(
            client,
            r.out_organization_id,
            SYSTEM,
            'ticket_order.tickets_issued',
            'ticket_order',
            r.out_order_id,
            correlationId,
            {
              eventId: r.out_event_id,
              registrationId: t.out_registration_id,
              tickets: t.out_tickets,
              registrationCreated: t.out_registration_created,
            },
          );
          await enqueueEvent(
            client,
            createDomainEvent({
              eventType: TICKETS_ISSUED,
              schemaVersion: 1,
              actor: SYSTEM,
              organizationId: r.out_organization_id,
              aggregateType: 'ticket_order',
              aggregateId: r.out_order_id,
              correlationId,
              payload: { orderId: r.out_order_id, registrationId: t.out_registration_id },
            }),
          );
        });
        return { status: 204, body: null };
      },
    }),
  ];
}
