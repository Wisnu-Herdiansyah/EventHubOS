# ADR-0085: Name the guest on a ticket

- Status: accepted; built (with the in-memory payment gateway only)
- Date: 2026-12-23
- Builds on: ADR-0082 (paid buyers become attendees), ADR-0083 (order refunds)

## Context

A buyer can pay for up to 10 tickets, and ADR-0082 puts all of them under the buyer's name. The
organizer cannot see who is coming or write to them, and a forwarded QR code cannot be taken back.

## Decision

- **The buyer names guests after paying**, on the order page (`/orders/{reference}`), one ticket at
  a time. The tickets email links there. Naming is optional.
- **A guest is an attendee of their own**: a registration with that ticket. They appear on the
  attendee list and at the door by name, receive reminders and announcements, and are covered by
  attendee-data erasure (ADR-0074). Someone already registered is joined, under the name they gave.
- **A ticket gets a new ID each time it changes hands**, so a new QR code. The earlier link finds
  nobody at the door.
- **The guest can be changed until the ticket is used**, up to 5 times per ticket, because each
  change sends an email. The buyer takes a ticket back by entering their own address. Correcting the
  spelling of a name keeps the code and sends nothing.
- **`registration.ticket_only`** marks someone who is an attendee only because of a ticket. Without
  a working ticket they are not let in; when their last ticket goes to someone else or is refunded,
  their place ends and they are told. The buyer stays an attendee while they have an order that is
  not refunded, but holds no place at the door once every ticket is given away. This replaces
  reading `ticket_order.registration_kept`, which only described buyers and is still written.
- **Not possible** once the order is being refunded, the event is over or cancelled, or the
  organizer cancelled the buyer or the current guest (so a blocked place cannot be handed on).
- **The order reference is the key.** It is 128 random bits, but the payment provider also has it
  and it is in an address. The page therefore says only "yours" or "a guest", never a name, address
  or QR code, and the guest's email does not contain it. Whoever has the link can still redirect
  unused tickets; the email says to keep it private.
- **Consent.** The buyer confirms that the guest agreed. The guest's email says who gave their
  details, links the organizer's privacy policy, and says how to object. Whether this is enough
  under Indonesian law (UU PDP) needs a lawyer's confirmation before real sales.
- Audited as `ticket_order.guest_named` and `ticket_order.guest_renamed`, with IDs only.

Migration `0047` (expand-only).

## Alternatives

- **Only a name on the ticket.** No second attendee, but guest data in another place with its own
  deletion rule, and no way for the organizer to reach guests.
- **Ask for guests before paying.** Slows down the purchase, and buyers often do not know yet.
- **A separate secret in the buyer's email.** Stronger than the reference, but the buyer could not
  name guests right after paying. Worth revisiting with the Xendit adapter (D2).

## Out of scope

- Guests passing a ticket on themselves, naming several guests in one step, custom questions for
  guests, and organizers changing a guest.

## Tests

- **Integration (14):** new code and the old one dead, the buyer's email, no personal data on the
  page, changing, correcting and taking back, someone already registered, every refusal, refunds
  that fail and succeed, tickets from two orders, two changes at once, other organizations, audit.
- **Browser:** a buyer follows the email, names a guest (axe before and after), and the guest's
  ticket checks them in by name.
- **Mutation checks (9), all caught:** keeping the old code, not releasing the earlier guest, moving a
  used ticket, free entry without a ticket, refunds releasing only the buyer, no limit on changes,
  handing on a blocked place, a worker lookup without the organization, wrong door counts.
