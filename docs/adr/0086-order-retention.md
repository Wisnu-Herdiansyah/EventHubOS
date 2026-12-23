# ADR-0086: How long ticket orders are kept

- Status: accepted; built (periods to be confirmed by a lawyer before real sales)
- Date: 2026-12-23
- Closes: D15 (order data retention)

## Context

Attendee data is erased 3 to 24 months after an event (ADR-0074). Ticket orders (ADR-0081) were
left out: the buyer's name and email stayed for good, even on orders nobody paid. Sales records
also have legal minimums of their own.

What was found, **from summaries only** (the official texts could not be opened):

- Government Regulation 80/2019 on e-commerce, Article 25: data on financial transactions at least
  10 years, other data (which the summaries say includes customer data) at least 5 years, counted
  from when it was obtained
  ([DDTC](https://news.ddtc.co.id/marketplace-diwajibkan-simpan-data-transaksi-keuangan--18031),
  [pasal.id](https://pasal.id/peraturan/pp/pp-no-80-tahun-2019/pasal-25)).
- Bookkeeping records and their supporting documents: 10 years
  ([DDTC](https://news.ddtc.co.id/berita/nasional/1805429/alasan-dokumen-dasar-pembukuan-wajib-disimpan-selama-10-tahun)).
- The personal data law asks for data to be deleted once its period ends
  ([SSEK](https://ssek.com/blog/quick-look-at-data-retention-requirements-in-indonesia/)).

This is a product decision, **not legal advice**. Decided with the product owner on 2026-12-23.

## Decision

| Data                                                            | Kept                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------- |
| Buyer's name and email on a paid order                          | 5 years after payment, then erased                   |
| The rest of a paid order: amounts, fee, lines, tickets, refunds | 10 years after payment, or after its refund if later |
| An order that was never paid                                    | 30 days after it closed or its hold ended, then gone |

The periods are the same for every organization. The attendee setting of ADR-0074 does not change
them: the buyer's registration, and guests, still follow that setting.

## Built

- **Migration `0048`.** `ticket_order.personal_data_erased_at`, with a check that the name and
  email are both set or both erased. `retention_ticket_orders(limit)` runs in the worker's
  retention pass, in batches, in its own transaction.
- **It waits** while a refund is under way, and until the event has ended. Orders are locked before
  refunds are checked, so a refund asked for at the same moment is seen.
- **Audit.** One entry per event with counts only: `retention.unpaid_orders_deleted`,
  `retention.paid_orders_deleted`, `retention.order_buyers_erased`.
- **A payment for an order that is gone** (paid more than 30 days after it closed) is recorded as
  `ticket_order.payment_without_order`, with the provider, reference and amount. The API may not
  write platform audit entries, so a narrow definer function does, and only when no such order
  exists. Someone has to refund it with the provider by hand.
- **Refunds after erasure** still work, but no email can be sent. Refunds between the attendee
  period and 5 years now do reach the buyer: the address on the order is used even when the
  registration was already erased.
- **Admin.** The order list shows "Buyer removed"; organization settings and the ticket form state
  the periods. The API returns `buyerName` and `buyerEmail` as null.
- **Tests.** `tests/e2e/order-retention.int.test.ts` and a browser test in `paid-tickets.spec.ts`.

## Still open

- A lawyer confirms the periods, and whether a named buyer is part of the 10-year record.
- `payment_without_order` entries also raise an alert for EventHub staff (ADR-0089).
- `payment_event` rows (provider event IDs, no personal data) are kept.
- Backups keep erased data for up to 7 days (ADR-0073).

## Consequences

- After 5 years an organizer cannot match a payment to a named buyer in EventHub; the provider
  reference stays.
- Organizers who need longer must export what they are required to keep themselves.
