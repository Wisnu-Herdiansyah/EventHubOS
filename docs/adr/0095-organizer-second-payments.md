# ADR-0095: Organizers see an order's second payments

- Status: accepted; built
- Date: 2026-12-24
- Builds on: ADR-0089 (payment alerts), ADR-0093 (second-payment alert), ADR-0094 (buyer's email)
- Threat model: T107

## Context

A buyer who paid twice is emailed and told to contact the organizer with questions (ADR-0094). The
organizer saw nothing. They could deny it, repay the buyer themselves while EventHub returns the same
money, or refund the order, which cancels the tickets and returns the first payment instead.

## Decision

- **The order shows "Paid twice"** on the event's Tickets page, with the amount and time of each extra
  payment, and whether EventHub is still looking into it or has dealt with it.
- **While one is open, it says** not to repay the buyer or refund the order because of it.
- **"Dealt with" is not "returned".** Staff close an alert with a note, whatever the outcome, so the
  page does not claim that the money went back.
- **Same access as the order** (`order.read`). `TicketOrder.secondPayments` holds amounts, times and
  the state. Staff's note, their names and the provider's payment ID stay with EventHub staff.
- **`payment_alert` stays closed to the API's role.** One function reads it, for the organization in
  the tenant context only.

## Limits

- No email to the organizer: they see it when they open the page.
- The Refund button stays available, because an organizer may have another reason to refund.
- An order that ADR-0093 raises no alert for shows nothing here either.

## Tests

Integration: open, handled and several payments, nothing internal in the answer, and other
organizations, also at the function itself. Browser: what the organizer sees, with an accessibility
check.
