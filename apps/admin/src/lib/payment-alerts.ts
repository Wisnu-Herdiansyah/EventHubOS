import { PAYMENT_ALERT_TITLES, type PaymentAlertKind } from '@eventhub/kernel';

/** Payment alerts on the staff page (ADR-0089). Pure; unit-tested. */
export const alertTitle = (kind: PaymentAlertKind): string => PAYMENT_ALERT_TITLES[kind];

const NEXT_STEPS: Record<PaymentAlertKind, string> = {
  payment_without_order:
    'Find the payment at the provider by its reference and return the money there. The order was probably deleted after it expired.',
  amount_mismatch:
    'The buyer has no tickets yet. Ask the organizer to refund the order from its Tickets page; this alert then closes itself.',
  checkout_mismatch:
    'The order was not marked as paid. Check at the provider which payment is real, and return any other there.',
  second_payment:
    'The order is paid and its tickets are not affected. Return the second payment at the provider, using its payment ID. The organizer’s Refund button returns the first payment, not this one.',
  fee_split_failed:
    'The buyer has paid and any tickets still work. The organizer’s account at the provider kept EventHub’s fee. Look up the reason there by the payment ID, and settle the fee with the organizer.',
  refund_without_order:
    'Check at the provider who made this refund and which payment it belongs to.',
  refund_mismatch:
    'The order is unchanged. Compare the refund at the provider with the amount expected here.',
  refund_conflict:
    'Check at the provider whether the buyer got their money twice, and tell the organizer.',
  refund_unanswered:
    'Check at the provider whether the money went back. If it never got the request, the organizer can send the refund again. This alert closes itself once the refund is settled.',
};

/** What staff should do about it. */
export const alertNextStep = (kind: PaymentAlertKind): string => NEXT_STEPS[kind];
