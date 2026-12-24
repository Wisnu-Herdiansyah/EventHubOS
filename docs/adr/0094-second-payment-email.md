# ADR-0094: The buyer is told about their second payment

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0086 (order retention), ADR-0093 (second-payment alert)
- Threat model: T107

## Context

Staff are alerted when a paid order is paid again (ADR-0093), but the buyer heard nothing. They could
think the first payment failed, pay a third time, or worry about their money.

## Decision

- **One email per second payment,** queued in the transaction that raises the staff alert. A payment
  reported again raises no alert, so it sends no email either.
- **It says** how much arrived, that the order was already paid, that EventHub's team has been told,
  not to pay again, and that no more tickets were bought. It says the tickets still work only when
  they do: not after a refund, during one, or while a wrong amount waits for review.
- **It promises no refund and no date.** Staff check the payment at the provider first.
- **No links and no payment details.** It asks for nothing, so it is hard to copy for phishing. The
  order reference lets the organizer find the order.
- **Transactional** (ADR-0043): sent after a complaint, not to a bouncing address. Nothing is sent
  once the buyer's name and email are removed.

## Limits

- A later email says that the money was returned, once staff say so (ADR-0098). There is none when the
  alert is handled in another way.
- The organizer is not emailed. They see it on the order (ADR-0095).
- Only sent when the alert is raised, so ADR-0093's limits apply here too.

## Tests

Integration: once per payment, each state of the tickets, the removed buyer, other organizations, and
that staff's email is unchanged. Browser suite: the email arrives through the real worker.
