# ADR-0098: The buyer hears that their second payment was returned

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0089 (payment alerts), ADR-0093 to ADR-0095 (second payments)
- Threat model: T107

## Context

A buyer who paid twice is told that EventHub is looking into it (ADR-0094), and then heard nothing.
Staff closed the alert with a free note, so nothing recorded whether the money went back.

## Decision

- **Staff answer "Was the second payment returned?"** when they mark such an alert as handled. The
  answer is required for a second payment, and refused for every other kind of alert.
- **Yes emails the buyer once,** queued in the transaction that closes the alert. It gives the amount,
  the event and the order reference. It says that the tickets are not affected only when they work.
- **No sends nothing.** Staff may have a reason that needs a personal answer.
- **No arrival date, links, payment ID or staff note** in the email. The time depends on the buyer's
  bank.
- **The organizer's page says "EventHub returned it to the buyer"** instead of "has dealt with it",
  and the organization's audit log gets `ticket_order.second_payment_returned` with the amount.
- Transactional (ADR-0043), and nothing is sent once the buyer's name and email are removed.

## Limits

- **EventHub takes staff at their word.** It does not ask the provider, and moves no money.
- An answer cannot be changed afterwards.
- Alerts handled before this change, or by an older API during a deployment, have no answer. Their
  buyers get no email.
- Deploy order: migrations, worker, API, admin. An older admin app cannot close a second-payment alert
  with the new API, because it does not ask the question.

## Tests

Integration: the answer is required, one email, no email for "No", tickets, removed buyers, other
organizations and roles, and the previous API version. Browser: the question, its error, the email
through the real worker, and what the organizer sees.
