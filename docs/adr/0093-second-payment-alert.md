# ADR-0093: A second payment for a paid order alerts staff

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0070 (gateway port), ADR-0089 (payment alerts), ADR-0090 (Xendit adapter)
- Threat model: T107

## Context

A buyer can pay one checkout twice, for example by scanning a QR code on two phones. The second
payment looked like a repeated report of the first, so EventHub ignored it and nobody was told.

## Decision

- **The payment's own ID tells them apart.** `PaymentEvent.providerPaymentId` is part of the port and
  its contract tests. The order stores the ID of the payment that paid it.
- **A paid order paid by another payment** raises a `second_payment` alert (ADR-0089). It shows the
  payment ID, because both payments share the order's reference. Also after a refund, or while a wrong
  amount waits for review.
- **The order does not change:** no extra tickets, no second email to the buyer. It never closes
  itself; staff return the money at the provider and mark it as handled.
- **One alert per payment,** by unique index, however many events report it. The organization's audit
  log gets `ticket_order.second_payment` with the amount.
- **Without both IDs, nothing is raised,** because a repeat would look the same.
- **Refunds name the stored payment.** Before, the Xendit adapter asked the session, which after a
  second payment may name the wrong one. It still asks when no ID is stored.
- **Xendit:** the ID is `payment_id` of the completed session, and is now part of the event ID. With
  the session alone, a second payment would have been dropped as a repeated delivery.

## Limits

- Xendit's documentation does not say whether a session can be paid twice, or how that is reported.
  It also sends `payment.capture` for each payment, which the adapter ignores. If a second payment
  comes only that way, no alert is raised. To verify in test mode (ADR-0090) before staging.
- The organizer and the buyer are not told by EventHub. Staff see it and contact them.
- The money is returned at the provider, by hand.

## Tests

Contract: a second payment against a repeat, for both gateways. Integration: repeats, two different
second payments, after a refund and with a wrong amount, missing IDs, no buyer details, the previous
API version's call, and that a refund returns the first payment. Browser: what staff see.
