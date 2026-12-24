/**
 * Payments and refunds that need a person at EventHub (ADR-0089). The database keeps the same
 * list (migration 0052).
 */
export const PAYMENT_ALERT_KINDS = [
  /** Money arrived for an order that is not here, such as one deleted unpaid. */
  'payment_without_order',
  /** The buyer paid a different amount than the order's total. */
  'amount_mismatch',
  /** Money arrived through another checkout than the order's. */
  'checkout_mismatch',
  /** An order that was already paid was paid again (ADR-0093). */
  'second_payment',
  /** The buyer paid, but EventHub's fee stayed in the organizer's account (ADR-0097). */
  'fee_split_failed',
  /** The provider reports a refund EventHub did not ask for. */
  'refund_without_order',
  /** The provider's report of a refund names another refund ID or amount. */
  'refund_mismatch',
  /** Money went back for an attempt reported failed, while another is under way or done. */
  'refund_conflict',
  /** The provider has not said what became of a refund. */
  'refund_unanswered',
] as const;
export type PaymentAlertKind = (typeof PAYMENT_ALERT_KINDS)[number];

/** Short headline, used by the staff page and the email. */
export const PAYMENT_ALERT_TITLES: Readonly<Record<PaymentAlertKind, string>> = {
  payment_without_order: 'Payment for an order that is not here',
  amount_mismatch: 'Wrong amount paid',
  checkout_mismatch: 'Payment through another checkout',
  second_payment: 'Order paid twice',
  fee_split_failed: 'EventHub fee not received',
  refund_without_order: 'Refund EventHub did not ask for',
  refund_mismatch: 'Refund does not match',
  refund_conflict: 'Order may have been refunded twice',
  refund_unanswered: 'Refund without an answer',
};
