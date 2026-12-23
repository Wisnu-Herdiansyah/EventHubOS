# ADR-0083: Organizers refund paid orders

- Status: accepted; built (with the in-memory payment gateway only)
- Date: 2026-12-22
- Builds on: ADR-0070 (payment port), ADR-0081 (ticket types and paid orders), ADR-0082 (paid
  attendees), ADR-0009 (outbox)

## Context

A paid order could not be undone. An organizer who agreed to give money back had to do it with the
payment provider directly, while EventHub still counted the seats as sold and let the tickets in.

Owner decisions (2026-12-22):

- **Platform fee:** whether a refund returns EventHub's fee is **configuration with no default**;
  refunds stay off until it is set.
- **Scope:** the **whole order only**.
- **Who:** **Owners and billing admins** (`billing.manage`).

## Decision

### The rule for the fee

- `REFUND_PLATFORM_FEE` is `return` or `keep`. The buyer always gets back everything they paid.
  With `return`, the order's platform fee is part of that; with `keep`, the organizer pays all of
  it. Unset: `409 refunds_unavailable`, and the Tickets page shows no refund button.

### Three steps

1. **Asked for.** `POST …/events/{eventId}/orders/{orderId}/refund` (idempotency key) records a
   `pending` refund and stops the order's tickets in one transaction, then calls the provider
   outside it. The seats stay taken, because the money has not moved yet.
2. **Confirmed.** The provider's signed webhook says `refund_succeeded`: the order shows as
   refunded, the seats go back on sale, the buyer is emailed (`order_refunded`), and they stop
   being an attendee.
3. **Or failed.** By webhook, or at once when the provider refuses (for example, not enough
   balance): the tickets work again, the reason is shown, and the organizer can ask again. Each
   attempt has its own reference.

An order has at most one refund that is under way or done (a unique index), so two people clicking
at once make one refund. Asking again returns that one.

### When the provider does not answer

The outcome is then unknown, so the refund stays pending, the tickets stay on hold and the answer
is `503`. Asking again sends **the same reference**, which the port requires to be idempotent: the
buyer is never refunded twice. The Tickets page offers "Send refund again".

### Who stays an attendee

- The buyer's registration is cancelled when their last order for the event is refunded.
- Someone who was already a confirmed attendee before buying stays one, as a free registration
  (`ticket_order.registration_kept`). Someone who was waiting or requested, and was confirmed only
  because they paid, does not.
- No one is promoted from a waitlist: seats at an event with tickets are decided by quantities.

### At the door

- A stopped ticket is refused with `409 ticket_refunded`, and the scan says so before anything
  else. Counts leave it out. A holder with no working tickets shows 0, never "free registration",
  so they cannot be let in by name.
- A ticket already used can still be refunded: that is the organizer's decision.

### Webhooks that do not fit

- Each provider event ID is applied once. A different amount or refund ID changes nothing and is
  audited as `refund_mismatch`; success reported for an attempt that had failed, while another is
  under way or done, is audited as `refund_conflict`. Both need a person.
- A failure reported after success is ignored: provider-specific reversals are for the adapter.

### An amount under review

An order with the wrong amount (`needs_review`) can be refunded: the buyer gets back what they
really paid. The fee returned is never more than that.

### Migration 0046 (expand-only)

- `ticket_refund` with forced RLS and SELECT only for the app role; `ticket_order.refunded_at` and
  `registration_kept` (filled in for existing orders); `admission_ticket.voided_at`.
- Refunds change only through definer functions. Those called for staff also check the current
  organization; `settle_order_refund` is internal and granted to no role.
- The order's own status stays `paid`: it was paid. The API shows `refund_pending` and `refunded`.

## Out of scope

- Refunding some tickets of an order, buyers asking for refunds online, and chargebacks.
- Refunding every order at once when an event is cancelled (built in ADR-0084).
- The Xendit adapter (D2). It must pass the refund contract in the provider's test mode.
- The billing admin role cannot open events in the admin app, so billing admins can refund through
  the API but do not see the Orders table. Owners can do both. (Changed by ADR-0087: billing
  admins now can too.)

## Tests

- **Contract (3 new):** one refund per reference, a changed request refused; wrong requests and a
  provider's refusal; both outcomes parsed, forged ones rejected.
- **Integration (8):** the whole journey with a replayed key, a second click and repeated webhooks;
  failure, retry and a late success; no answer and a refusal; other orders and earlier free
  sign-ups kept; wrong amount; the fee rule and no rule; mismatched webhooks; roles, other
  organizations and events, unpaid orders, and the database functions on their own.
- **Browser:** the paid-tickets journey continues: refund in a dialog, the door refuses the ticket,
  the provider confirms, seats and order page updated, the email arrives (axe at each screen).
- **Mutation checks (6), all caught:** tickets not stopped, no organization scope, zero tickets read
  as free, earlier attendee cancelled, wrong amount accepted, tickets not restored after a failure.
