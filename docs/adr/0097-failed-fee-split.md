# ADR-0097: A fee that stayed with the organizer alerts staff

- Status: accepted; built. How Xendit really behaves is not yet verified (ADR-0090)
- Date: 2026-12-24
- Builds on: ADR-0070 (gateway port), ADR-0089 (payment alerts), ADR-0090 (Xendit adapter)
- Threat model: T104

## Context

The buyer pays into the organizer's account, and the provider then moves EventHub's fee out of it.
Xendit documents that this can fail after a successful payment: the payment method's own fee leaves too
little, or the platform account cannot receive it. The whole amount then stays with the organizer.
The report was ignored, so nobody would have known.

## Decision

- **A failed split raises a `fee_split_failed` alert** (ADR-0089): staff see it on the Platform page
  and get an email. It shows the order's own fee, the amount the provider reports and the payment ID.
- **The order does not change.** The buyer has paid and the tickets work. The buyer is not told.
- **The order is found by our reference, or else by its payment's ID.** Xendit does not document
  whether `payment_reference_id` is the session's reference, so both are used. The split's own
  `reference_id` names the route and is never used.
- **Without an order, the alert is still raised,** with no organization. A lost report is worse than an
  alert that needs looking up.
- **Once per split:** the provider's split ID is recorded with the other webhook events. A completed
  split is ignored.
- **It never closes itself,** also not after a refund: staff settle the fee and say what was done.
- The organization's audit log gets `ticket_order.fee_split_failed` with the fee.

## Limits

- **Collecting the fee is manual.** Xendit suggests a transfer, but its migration guide says transfers
  between accounts pause from 1 February 2027.
- The provider's failure code is not kept; staff see it in the provider's dashboard.
- The `split.payment` webhook must be switched on in Xendit's webhook settings, to the same address.
  Without it nothing is raised.
- Deploy the worker before the API: an older worker does not know the new kind of alert.
