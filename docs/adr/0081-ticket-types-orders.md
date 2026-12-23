# ADR-0081: Ticket types and paid orders

- Status: accepted; built (with the in-memory payment gateway only)
- Date: 2026-12-22
- Builds on: ADR-0070 (payments: organizers sell, platform fee, rupiah), ADR-0023 (registration),
  ADR-0074 (data retention), ADR-0080 (keyset paging)

## Context

ADR-0070 settled who sells (the organizer, on their own provider account), the currency (whole
rupiah) and the `PaymentGateway` port with an in-memory fake. Nothing could be sold yet: there
were no ticket types, no orders and no way for a webhook to mark an order paid. The Xendit
adapter still waits for test-mode credentials, so this slice stops at the port.

Two choices were made with the product owner:

- **Platform fee:** configurable, **no default**. Without a configured fee, paid checkout is off.
- **Holds and refunds:** tickets are **held for 15 minutes** while the buyer pays; **no refunds
  yet** (the buyer page says so before they pay).

## Decision

### Seller account and ticket types

- **Turning sales on** creates the organization's seller account with the provider
  (`billing.manage`). With the in-memory gateway it is active at once; a real provider may leave
  it `pending` until the organizer finishes onboarding.
- **Ticket types** belong to an event (`event.update` to change, `event.read` to list): a name
  (1–80 characters), a price in whole rupiah (1 to 1,000,000,000) and a quantity (1 to 100,000).
  At most 20 on sale per event. Edits carry `expectedVersion`; a quantity below what is already
  paid or held is refused (`quantity_below_taken`). A new price applies to new orders only.
  "Stop selling" archives a type; orders already made are kept.

### Orders

- **Availability** is worked out when asked, never stored: quantity minus tickets that are paid,
  in review, or in an unexpired order awaiting payment. Expiry is lazy: no sweeper job.
- **Creating an order** (public, rate-limited to 10 a minute per client, honeypot field) runs in
  one transaction in `public_create_ticket_order`: it locks the event, then the ticket types in
  id order (no deadlocks between buyers), checks the event is published, selling and not
  cancelled or ended, checks every line, and inserts the order and its lines. 1 to 10 tickets per
  order.
- **Idempotent per checkout:** the page gives each form a random `checkoutKey`; the order
  reference is `ord-` plus that key without dashes. The same key returns the same order; an
  expired one is `409 order_expired`.
- **Fee:** `floor(amount × basis points / 10,000) + flat fee × tickets`, from configuration only
  (`PLATFORM_FEE_BASIS_POINTS`, `PLATFORM_FEE_FLAT_RUPIAH`). A fee that is not below the amount is
  refused (`fee_exceeds_price`). Paid checkout is available only when a gateway, the fee and
  `PUBLIC_SITE_URL` are all set; otherwise the admin says sales are not available.
- **Hold:** the checkout expires after **15 minutes**. The order keeps the seats for 5 minutes
  more (`hold_until`), so a buyer who pays at the last moment does not lose a seat to the next
  buyer while the provider's webhook is on its way.
- **The provider call happens outside the database transaction.** The order is created first,
  then the checkout is opened and attached (`public_attach_checkout`). If the provider fails, the
  buyer gets `503 payment_provider_unavailable` and can retry with the same key, which gets the
  same order and, from the provider, the same checkout.
- **Return address:** the buyer comes back to `/orders/{reference}` on the event's site. The
  reference is unguessable (122 random bits) and is the buyer's only key to the status page,
  which shows no name or email and is not indexed.

### Webhooks

`POST /v1/webhooks/payments` reads the raw body, and the gateway verifies the signature and its
age (5 minutes). A bad or stale signature is `401`, a malformed body `400`, and without a
gateway the route is `404`. `apply_payment_event` records each provider event once
(`payment_event`, keyed by provider and event id) and gives one of these outcomes, each audited
without buyer personal data:

| Outcome             | When                                                                     |
| ------------------- | ------------------------------------------------------------------------ |
| `duplicate`         | the event was seen before                                                |
| `unknown_order`     | no order has that reference                                              |
| `checkout_mismatch` | the checkout id is not the order's                                       |
| `ignored`           | the order is already closed                                              |
| `paid`              | paid in full within the hold                                             |
| `paid_late`         | paid in full after the hold ended; the admin flags it to check the count |
| `amount_mismatch`   | paid a different amount: the order goes to `needs_review`, seats kept    |
| `expired`/`failed`  | the provider says the checkout ended without payment                     |

### Admin and site

- **Admin:** a Tickets page per event: sales status, ticket types (add, edit, stop selling,
  "paid or held" counts), and orders for `registration.manage` (buyer, tickets, amount, status,
  50 per page with keyset paging). Prices are typed as organizers write them: `150000`,
  `150.000`, `1,250,000` or `Rp 75.000`; anything else (such as `12,5`) is explained next to the
  field. Adding a type refreshes the page in place with a message, so several can be added in a
  row.
- **Site:** when an event is selling, its page shows the ticket types with prices and a quantity
  for each, name, email and consent, "Refunds cannot be requested online yet." and "Continue to
  payment". The buyer then sees how long the tickets are held, "Pay now" and "Check your order".

### Payment port

Return addresses must be https, as before, **except plain http on this machine**
(`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`), where local and CI sites run. Remote
environments already require an https `PUBLIC_SITE_URL`, and the in-memory gateway is refused
there.

### Migration 0044 (expand-only)

New tables `seller_account`, `ticket_type`, `ticket_order`, `ticket_order_line` and
`payment_event`, all with forced RLS (tenant tables by organization; `payment_event` with no
grants at all). Orders and lines are read-only to the application role: they change only through
the `SECURITY DEFINER` functions above, which are revoked from `PUBLIC` and granted to the
application role only.

## Out of scope

- The Xendit adapter (open decision D2: test-mode credentials).
- Ticket emails and QR codes for paid orders; paid orders do not create registrations yet
  (built in ADR-0082).
- Refunds (built for organizers in ADR-0083), cancellations by the buyer, and partial payments.
- How long order data is kept: closed by ADR-0086. When this was written (open decision D15): Until then orders are kept, and they are not
  touched by attendee-data erasure (ADR-0074).

## Tests

- **Integration (13):** seller account by role and across organizations; checkout off without
  configuration; ticket type create, edit, version check, archive and another organization's
  access; the offer; orders, the fee (Regular 150,000 × 2 + VIP 500,039 = 800,039, fee 23,000)
  and a repeated key; bad orders; 8 buyers racing for the last 3 seats; hold expiry and
  `paid_late`; forged, stale, unsigned and duplicate webhooks; audit and status page without
  personal data; amount mismatch to review; checkout mismatch; order paging with an RLS leak
  check; cancelled and ended events; a provider failure then a retry.
- **Unit:** configuration rules (4), rupiah formatting and parsing, order status labels, cursor
  parsing, site host routing for `/orders/…`, and return addresses in the payment port.
- **Browser:** an organizer turns sales on and adds two types (one with a price typed as
  `Rp 500.000`, one refused as `12,5`); a buyer orders two tickets and sees Rp 300.000 held; the
  signed webhook marks it paid; the buyer's page says "Payment received" without their name; the
  organizer sees the paid order and "2 of 3". Checked with axe throughout.
- **Mutation checks:** no row locks, `expires_at` in place of `hold_until`, and the fee rounded
  up: all caught.

## Consequences

- Organizers can sell tickets end to end against the in-memory gateway; switching on real sales
  needs only the provider adapter and its configuration.
- Seats are never oversold: availability is decided under row locks, and a late payment is
  flagged rather than silently overbooking.
- Paid buyers are not yet attendees: registration, tickets by email and check-in for paid
  orders come next.
