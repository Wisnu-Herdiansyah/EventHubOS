# ADR-0092: Organizers mark an order as repaid directly

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0083 (refunds), ADR-0085 (guests), ADR-0086 (retention), ADR-0091 (refund notice)
- Threat model: T106

## Context

When the payment provider can never refund an order, the organizer repays the buyer outside EventHub
(ADR-0091). EventHub did not know: the tickets still worked and the seats stayed sold.

## Decision

**Mark as repaid** records it: `POST …/orders/{orderId}/repaid` with a note, for Owners and billing
admins (`billing.manage`).

- **Only for "Repay directly" orders:** the latest refund failed as `not_refundable` and none is under
  way or done. Any other order gets a `409`, so this cannot replace a refund the provider can make.
- **It is a refund of its own kind** (`ticket_refund.direct`), made and settled in one transaction. The
  same steps follow as for a confirmed refund: tickets stop, seats go back on sale, attendees are
  released, guests are told, and a wrong-amount alert closes. The unique index still allows one.
- **The buyer is emailed** that the organizer says they repaid them, and to contact the organizer if
  the money has not come. That is the check on a mistake or a false claim: EventHub cannot see the
  repayment.
- **It cannot be undone,** because the seats may be sold again at once. The dialog says so.
- **The note** is required, shown with the order, and removed with the buyer's name and email after 5
  years. The audit log records who, when and how much, and only the refund's ID, not the note.
- **If the provider reports later that it did refund the order,** nothing changes and EventHub staff
  get a `refund_conflict` alert (ADR-0089): the buyer may have been paid twice.

It moves no money, and works even where refunds are switched off.

## Limits

- EventHub's platform fee on such an order is not returned.
- One order at a time, also for a cancelled event: each needs its own repayment and note.
- An event's refund totals count these orders as refunded.
- During a deployment, an old worker may send the ordinary refund email for a direct repayment.

## Tests

Integration: the whole path with a replay and a second click, other orders refused, roles and other
organizations, a late provider report, and the note's removal. Telling guests is shared with ordinary
refunds and tested there. Browser: the dialog, the missing note, and the result.
