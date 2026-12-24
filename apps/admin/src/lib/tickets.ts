/**
 * Paid tickets in the admin app (ADR-0081). Pure; unit-tested.
 */

/** "Rp 150.000": whole rupiah, as organizers in Indonesia read amounts. */
export function rupiah(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
  })
    .format(amount)
    .replace(/\u00a0/g, ' ');
}

/**
 * A price typed by an organizer: "150000", "150.000", "150,000" or "Rp 150.000". Returns whole
 * rupiah, or null when it is not a whole positive amount (the API checks the range).
 */
export function parseRupiah(raw: string): number | null {
  const cleaned = raw.trim().replace(/^rp\.?\s*/i, '');
  // Thousands grouped by dots or commas, or plain digits; never decimals (rupiah are whole).
  if (!/^(\d{1,3}([.,]\d{3})+|\d{1,13})$/.test(cleaned)) return null;
  const n = Number(cleaned.replace(/[.,]/g, ''));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export type OrderStatus =
  | 'awaiting_payment'
  | 'paid'
  | 'expired'
  | 'failed'
  | 'needs_review'
  | 'refund_pending'
  | 'refunded';

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  awaiting_payment: 'Awaiting payment',
  paid: 'Paid',
  expired: 'Expired',
  failed: 'Payment failed',
  needs_review: 'Check the amount',
  refund_pending: 'Refund under way',
  refunded: 'Refunded',
};

export const ORDER_STATUS_TONES: Record<
  OrderStatus,
  'neutral' | 'accent' | 'success' | 'warning' | 'danger'
> = {
  awaiting_payment: 'accent',
  paid: 'success',
  expired: 'neutral',
  failed: 'neutral',
  needs_review: 'warning',
  refund_pending: 'warning',
  refunded: 'neutral',
};

export type RefundFailure =
  'insufficient_balance' | 'refused' | 'provider_failed' | 'not_refundable';

/** Why a refund did not go through (ADR-0083), and that the buyer keeps their tickets. */
export function refundFailureText(reason: RefundFailure | null): string {
  if (reason === 'not_refundable') {
    return 'This payment cannot be refunded through the payment provider: the way the buyer paid does not allow it, or the time limit has passed. No money was sent back. Repay the buyer directly, for example by bank transfer, then an Owner or billing admin marks the order as repaid. Until then its tickets still work.';
  }
  const why =
    reason === 'insufficient_balance'
      ? 'your account with the payment provider does not have enough balance'
      : reason === 'refused'
        ? 'the payment provider refused it'
        : 'the payment provider could not send the money';
  return `The refund did not go through: ${why}. The buyer still has their tickets.`;
}

const orderCount = (n: number) => (n === 1 ? '1 order' : `${n} orders`);

/** What a run of refunds for a cancelled event came to (ADR-0084). */
export function eventRefundResult(run: {
  remaining: number;
  stopped: 'insufficient_balance' | 'payment_provider_unavailable' | null;
  refunds: {
    toRefund: { orders: number };
    failed: number;
    repayDirectly: { orders: number };
  };
}): { tone: 'success' | 'warning'; message: string } {
  const left = orderCount(run.refunds.toRefund.orders);
  if (run.stopped === 'insufficient_balance') {
    return {
      tone: 'warning',
      message: `Stopped: your account with the payment provider does not have enough balance. Add money there, then carry on. Still to refund: ${left}.`,
    };
  }
  if (run.stopped === 'payment_provider_unavailable') {
    return {
      tone: 'warning',
      message: `Stopped: the payment provider is not answering. Try again in a few minutes; no buyer is refunded twice. Still to refund: ${left}.`,
    };
  }
  if (run.remaining > 0) {
    return { tone: 'warning', message: `Stopped early. Still to refund: ${left}.` };
  }
  const repay = run.refunds.repayDirectly.orders;
  if (run.refunds.failed > 0 || repay > 0) {
    const stuck = orderCount(run.refunds.failed + repay);
    const direct = repay > 0 ? ` Repay ${orderCount(repay)} directly.` : '';
    return {
      tone: 'warning',
      message: `${stuck} could not be refunded. The Orders table says why.${direct} The rest were sent to the payment provider.`,
    };
  }
  return {
    tone: 'success',
    message: 'All refunds were sent. Each buyer gets an email when the payment provider confirms.',
  };
}

const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;

/** The orders page cursor from the address; anything else starts from the first page. */
export function parseOrderCursor(raw: string | string[] | undefined): string | undefined {
  const c = Array.isArray(raw) ? raw[0] : raw;
  return c && CURSOR.test(c) ? c : undefined;
}
