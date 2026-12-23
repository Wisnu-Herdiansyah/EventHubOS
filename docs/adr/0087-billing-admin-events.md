# ADR-0087: Billing admins see events and their orders

- Status: accepted; built
- Date: 2026-12-23
- Amends: ADR-0083 and ADR-0084 (billing admins could refund only through the API)

## Context

Billing admins may refund orders (`billing.manage`), but could not open events or read orders, so
the refund buttons were out of reach in the admin app. Orders were listed with
`registration.manage`, which also opens the attendee list, staff notes and approvals: far more than
someone handling money needs. The product owner chose to give the role access on 2026-12-23,
knowing it shows them buyers' names and email addresses.

## Decision

Permission catalog **v3**:

- **New permission `order.read`:** an event's ticket orders with the buyer's name and email. Held by
  Owner, Admin, Billing admin, Event manager and Registration manager. Every role that could list
  orders before still can.
- **Billing admin gains `event.read` and `order.read`.** They can open events, the Tickets page
  and its orders, refund one order, or refund every order of a cancelled event.

| A billing admin can                                   | A billing admin cannot                        |
| ----------------------------------------------------- | --------------------------------------------- |
| Open events, including drafts, their pages and images | Create, change, publish or cancel events      |
| See ticket types, orders, buyers' names and emails    | Add, change or stop ticket types              |
| Turn on ticket sales; refund orders                   | See the attendee list, export it, or check in |
| See registration counts                               | See reports, or send announcements            |

Support access does not get `order.read`.

## Consequences

- Everyone who is already a billing admin gets this access on release, without being asked again.
  Organizations should review who holds the role.
- `event.read` is what a Viewer has. A narrower "events with sales only" view was not built: it
  would need its own lists and pages, and hides little.
- Two-step verification can be required only for Owners and Admins (ADR-0024). Billing admins send
  money back and see buyers, so including them is worth deciding before real sales. (Closed by
  ADR-0088: the requirement now covers them.)

## Tests

- The permission matrix, edited deliberately, and explicit refusals for the role.
- Integration: who may list orders, for all seven other roles; what a billing admin can and cannot
  reach; another organization's billing admin.
- Browser: a billing admin opens an event, finds an order and refunds it; the attendees page shows
  them no names.
