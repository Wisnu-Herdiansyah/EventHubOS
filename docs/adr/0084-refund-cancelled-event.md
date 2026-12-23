# ADR-0084: Refund every order of a cancelled event

- Status: accepted; built (with the in-memory payment gateway only)
- Date: 2026-12-22
- Builds on: ADR-0083 (order refunds), ADR-0050 (cancelling an event)

## Context

ADR-0083 refunds one order at a time. When an event with paid orders is cancelled, everyone is owed
their money back, and doing that order by order is slow and easy to leave half done. Cancelling and
refunding are also different people's decisions: cancelling needs `event.publish`, money going back
needs `billing.manage`.

## Decision

- **Cancelling refunds nobody by itself.** The cancelled event says so and links to the Tickets
  page, where Owners see "Refund everyone": how many orders and how much, how many are under way,
  refunded, or did not go through.
- **Only a cancelled event** can be refunded this way (`409 event_not_cancelled`), so one click
  cannot refund an event that is going ahead. Everything else follows ADR-0083: the fee rule,
  `billing.manage`, whole orders, amounts under review refunded for what was really paid.
- **A few orders per call.** `POST …/events/{eventId}/refunds` handles up to 10 orders, one at a
  time, each decided and sent in its own steps exactly as a single refund is. It returns
  `remaining`, and the page calls again until nothing is left, showing progress.
- **Stopping is safe at any point.** There is no job record: what is left is always worked out from
  the orders themselves. Closing the page pauses the run; the button carries on later.
- **It stops early** when the provider has not enough balance or does not answer, because the next
  orders would meet the same. An order the provider refuses for its own reason is passed over.
- **Each run tries an order once.** The first answer carries `runStartedAt`; orders that failed
  since then are left for a new run, so a run always ends.
- **Nobody is refunded twice**, even with two people running it at once: an order has one refund
  under way or done (unique index), and sending again reuses its reference. The route therefore
  needs no idempotency key.
- A payment that arrives after the cancellation shows up under "To refund".
- `GET …/events/{eventId}/refunds` gives the counts and amounts, without buyer data.
- Each refund is audited as in ADR-0083, marked `eventCancelled`.

No migration.

## Alternatives

- **Refund automatically on cancelling.** Moves money without the person responsible for money
  deciding, and an event can be cancelled by someone who may not refund.
- **A background job in the worker.** Survives a closed page, but needs a job table, the provider's
  keys in the worker, and a way to report and resume. Worth it if events with thousands of orders
  appear.

## Out of scope

- Refunding only some tickets or some orders together, chargebacks, and the Xendit adapter (D2).
- Billing admins can do this through the API but cannot open events in the admin app (ADR-0083). Changed
  by ADR-0087: now they can.

## Tests

- **Integration (5):** 12 orders in two calls, once each, then confirmed; two runs at once; stopped
  by balance and by silence, then carried on; a refused order passed over until a new run; roles,
  other organizations, and refunds switched off.
- **Unit:** the result message for each way a run ends.
- **Browser:** an Owner cancels an event with 11 paid orders, follows the link, refunds all of them
  and sees the result (axe before and after).
- **Mutation checks (4), all caught:** not requiring a cancelled event, going on after the balance
  ran out, trying failed orders again in the same run, forgetting unanswered refunds. A fifth,
  dropping the organization from the event lookup, changes nothing: row security alone still hides
  the event.
