# ADR-0089: Payment alerts for EventHub staff

- Status: accepted; built
- Date: 2026-12-23
- Builds on: ADR-0045 (platform staff), ADR-0081 (orders), ADR-0083 (refunds), ADR-0086 (order
  retention)
- Threat model: T104
- Runbook: `docs/operations/platform-staff-runbook.md`

## Context

Some payment webhooks cannot be applied safely, so the order is left alone and an audit entry is
written. Nobody was told. A refund whose provider never answers was not recorded anywhere. Someone's
money could sit unnoticed.

## Decision

Each of these becomes a **payment alert**. Staff see it on the Platform page and get an email. It
stays open until one of them says what was done.

| Alert                   | Raised when                                                                                           | Closes itself when    |
| ----------------------- | ----------------------------------------------------------------------------------------------------- | --------------------- |
| `payment_without_order` | money arrives for an order that is not here (such as one deleted unpaid)                              | never                 |
| `amount_mismatch`       | the buyer paid a different amount                                                                     | the order is refunded |
| `checkout_mismatch`     | money arrives through another checkout than the order's                                               | never                 |
| `refund_without_order`  | the provider reports a refund EventHub did not ask for                                                | never                 |
| `refund_mismatch`       | a refund report names another refund ID or amount                                                     | never                 |
| `refund_conflict`       | money went back for an attempt reported failed, while another is under way or done                    | never                 |
| `refund_unanswered`     | the provider has not taken the request for 1 day, or took it and has not said how it ended for 7 days | the refund is settled |

- **Webhook alerts** are written in the transaction that applies the webhook, so a redelivery
  raises nothing new. The database looks up the order, organization and expected amount itself; a
  report that contradicts the order raises nothing.
- **Silent refunds** are found by a worker pass at every sweep. Each refund is raised once, ever.
- **Email** goes through the outbox to staff who are current and use two-step verification. A
  worker pass sends one email however many refunds it finds. No email goes out for an alert that
  has already been dealt with.
- **Handling** an alert needs a note (up to 500 characters) and is audited at platform level,
  without the note. It changes no order and moves no money: that happens at the provider, or
  through the organizer's refund button.

### What staff see

The kind, organization and event names, provider, reference and amounts. **Never the buyer.**
ADR-0045 kept staff to names and counts unless the organization grants support access. This adds
the amounts of the orders that went wrong, and no others, because EventHub answers for that money.

### Storage

`payment_alert` has forced RLS and no grants: the runtime roles use definer functions, and those for
staff check staff status and two-step verification again. It has no foreign key to the order, so
order retention still works and the alert outlives it. Alerts dealt with are deleted after 10
years, like the amounts of paid orders. Open alerts are kept.

## Alternatives

- **Tell the organizer instead.** They can fix a wrong amount, and already see it on their Tickets
  page. The other kinds need the platform's account at the provider, or have no organization.
- **Alert from logs.** No observability stack is chosen yet, and a log line cannot be marked as
  handled.

## Consequences

- With no staff set up (`pnpm platform:staff grant`), alerts are recorded but nobody is emailed.
- The 1-day and 7-day limits are fixed. Check them against Xendit's refund times when its adapter
  is built (D2).
- A second payment for an order that is already paid was ignored without an alert. ADR-0093 adds
  `second_payment`.
- A fee split that fails after a payment is a kind of its own, `fee_split_failed` (ADR-0097).
- Entries from before this change are not turned into alerts. No real payments have been taken.

## Tests

- Integration: every kind raised, and the neighbouring harmless reports not; redelivery; who is
  emailed; no buyer details; self-closing; handling, idempotency and audit; access refused in the
  API and in the database; the 1-day, 7-day and 10-year limits.
- Browser: staff get the email, see the alert, and mark it as handled.
