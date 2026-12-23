# ADR-0082: Paid buyers become attendees

- Status: accepted; built (with the in-memory payment gateway only)
- Date: 2026-12-22
- Builds on: ADR-0081 (ticket types and paid orders), ADR-0023 (registration), ADR-0028 (check-in
  desk), ADR-0029 (QR tickets), ADR-0009 (outbox)

## Context

ADR-0081 let a buyer pay for up to 10 tickets in one order, but a paid order made no attendee: it
was not on the attendee list, got no email and could not be checked in. Free registration gives
one person one QR code (the registration ID). A paid order covers several people who may arrive
separately, and the free sign-up form still showed next to the tickets when they were not on sale.

## Decision

### One QR code per ticket

- When a payment is applied as `paid` or `paid_late`, the same transaction calls
  `issue_order_tickets(order)`: the buyer becomes (or stays) an attendee, and the order gets one
  `admission_ticket` per seat, numbered 1 to n in the organizer's ticket-type order.
- The buyer is the one attendee on the list. Their live registration for the event is joined (a
  waiting or requested one is confirmed: they paid for a seat); otherwise a confirmed one is made
  with the name, email and consent given when ordering. Event capacity and approval do not apply:
  the ticket quantities already decided the seats.
- An order needing review (wrong amount) gets no tickets. Issuing is idempotent: a repeated or
  second `paid` event for the same order issues nothing more (`ticket_order.registration_id`
  marks it done).
- Each ticket's ID is a random UUID; it is what its QR code holds, as ADR-0029 for registrations.

### Email

- The same transaction writes an audit record (`ticket_order.tickets_issued`, counts only, no
  buyer data) and an outbox event. The worker emails the buyer once: one link per ticket to the
  existing ticket page (`/{event}/ticket#id=…`), which draws that ticket's QR code in the browser,
  so the buyer can forward a ticket to each guest. No cancel link: refunds are not built, and the
  email says so.
- Template `tickets_issued` is "requested" mail (ADR-0043): the buyer has just paid.
- The email is not sent if the registration was cancelled or erased before the worker ran.

### At the door

- A scan names a registration or a ticket. `GET …/check-in?ticket=` tries the registration first,
  then a ticket of this organization's event, and returns the holder with
  `ticket: { number, of, checkedInAt }`.
- `POST …/tickets/{ticketId}/check-in` and `undo-check-in` (attendee.checkin, idempotency key)
  admit or un-admit one person. A used ticket is refused with "already used at HH:MM"; a
  cancelled, waiting, pending or declined holder is refused as before.
- Checking a ticket holder in by name uses their next unused ticket; undo reverses the last one
  used. The registration counts as checked in from the first ticket until the last undo, so the
  list, export and reports keep working.
- Door counts treat each ticket as one person: a confirmed registration without tickets counts 1,
  one with tickets counts its tickets.
- Locks: registration, then ticket, in that order on every path, so two doors scanning tickets of
  the same holder cannot deadlock.

### Tickets replace free sign-up

- Once an event has a ticket type that is not stopped, free sign-up is refused with
  `409 tickets_only`, whether or not tickets are on sale. The site shows the ticket form while on
  sale, otherwise "Tickets are not on sale right now." Registrations made before stay valid.
  Stopping every ticket type opens free sign-up again.

### Staff screens

- The attendee list shows "2 paid tickets, 1 used"; the export has Tickets and Tickets used
  columns; the door desk shows "1 of 2 tickets used", Check in one and Undo.

### Migration 0045 (expand-only)

- `admission_ticket` with forced RLS (tenant policy), SELECT and UPDATE of the check-in columns
  only for the app role; tickets are inserted only by `issue_order_tickets` (security definer).
- `ticket_order.registration_id`; `registration_ticket_counts` (invoker rights, under RLS);
  `event_sells_tickets`; `order_ticket_details` for the worker; `public_register_with_answers`
  replaced (CREATE OR REPLACE) to refuse sign-up when tickets replace it.

## Out of scope

- Naming each guest (built later in ADR-0085).
- Refunds (whole orders built in ADR-0083) and cancelling a single ticket; cancelling the holder's registration refuses all of
  their tickets at the door.
- The Xendit adapter (D2) and order data retention (D15, since closed by ADR-0086). Ticket rows hold no personal data; once
  the holder's registration data is erased (ADR-0074), the door no longer shows or admits them.

## Tests

- **Integration (6, plus the ADR-0081 suite updated):** a paid order of 2 Regular + 1 VIP makes
  one confirmed attendee with tickets 1–3, once despite a retried and a second `paid` event, with
  audit and one email holding a link per ticket; a buyer already registered is joined and one on
  the waitlist confirmed; review issues nothing, a late payment issues tickets; free sign-up
  refused with ticket types even off sale, open again when they are stopped; the door: scan, use,
  refuse a reuse, check in by name ticket by ticket, undo, counts, audit, cancelled holder
  refused; another organization's or event's ticket neither shown nor admitted, RLS alone hiding
  it, and a viewer refused.
- **Unit:** email class of `tickets_issued`; export columns.
- **Browser:** the ADR-0081 journey continues: the tickets email has two distinct links, a ticket
  page shows its QR code (axe), the buyer is on the attendee list with "2 paid tickets", the door
  admits ticket 2 of 2, says it was already used, then checks in the other ticket by name.
- **Mutation checks:** ticket check-in without the event scope, without the holder's status
  check, free sign-up not refused, and tickets issued again on a second payment: all caught.

## Consequences

- The paid journey is complete on the in-memory gateway: pay, receive tickets, get in.
- Real sales still need the Xendit adapter (D2), and order retention (D15, since closed by ADR-0086) before launch.
