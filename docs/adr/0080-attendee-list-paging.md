# ADR-0080: Paging the attendee list

- Status: accepted; built
- Date: 2026-12-06
- Builds on: ADR-0023 (registration list), ADR-0066 (bulk decisions), ADR-0069 (attendee
  search), ADR-0079 (capacity forecast)

## Context

`GET …/events/{eventId}/registrations` returned every matching registration in one response,
stopping silently at 1,000. The capacity forecast (ADR-0079) named this as the first thing to
fix before an event with many thousands of attendees: every organizer page load grew with the
event, and from 1,001 people on, the list simply left people out without saying so.

## Decision

The attendee list comes **one page at a time**, with **keyset paging**, the same way as the
events list and the audit log.

- **`limit`:** 1 to 200, **100 by default**. 100 is also the most one bulk decision takes
  (ADR-0066), so a whole page of requests can be approved at once.
- **`cursor`:** opaque and URL-safe, taken from the previous page's **`nextCursor`**. It is
  `null` on the last page. A last page that is exactly full says so too: there is never an empty
  page after it.
- **Order, unchanged:** everyone newest first. The waitlist and approval requests come in
  joining order, oldest first, so the next in line is at the top. The keyset is
  `(created_at, id)` in that order, to the microsecond, with the id breaking ties. Each order has
  its index already (migrations 0014, 0021, 0035), so **no migration**.
- **A cursor is only a position.** It holds a time and an id, nothing about the organization or
  event. Those still come from the server-resolved tenant and the URL, under RLS. A cursor from
  one event used on another only moves through the other event's people. A malformed cursor is
  `400 validation_failed`.
- **Same filters and permissions:** `status` and `q` (ADR-0069) narrow every page alike, and
  every page needs `registration.manage`. Erased people (ADR-0074) are left out of every page.
- **The download is not paged.** "Download CSV" still holds everything the filter and search
  match, up to 10,000 (ADR-0027), whichever page is on screen.
- **Additive to the contract:** `limit`, `cursor` and `nextCursor` are new. A caller that sends
  neither gets the first 100, not up to 1,000.

### Admin

- 100 attendees per page. **"Next page"** and **"First page"** links below the list, as on the
  events list: plain links, so a page can be bookmarked and the back button works.
- Changing the filter or the search starts again from the first page. A hand-edited cursor in
  the address bar that does not look like one is ignored, and the first page is shown.
- The search line says what the page shows: "31 people match “Guest 1”.", "More than 100
  people match “a”. Showing the first 100." and, on later pages, "Showing 40 people more
  matching “a”."

## Tests

- **Integration (6):**
  - every registration exactly once in order across pages, including five with the very same
    timestamp and neighbours one microsecond apart;
  - an exactly full last page;
  - the waitlist and requests in joining order;
  - search across pages;
  - default 100, maximum 200, bad limits and cursors refused;
  - erased people left out;
  - another organization's owner with a cursor gets `404`, and a cursor on another event only
    moves through that event;
  - a viewer is refused on later pages too.
- **Unit:** cursor parsing from the URL, links that keep the filter, search and page, and the
  search line.
- **Browser:** 130 attendees: the first page of 100, the next page of 30, back to the first, a
  search on one page, and a broken cursor in the address bar. Checked with axe on both pages.
- **Mutation checks:** always newest first, no id tie-break, a cursor on an exactly full page,
  and the admin page not passing the cursor: all caught.

## Consequences

- An organizer page load no longer grows with the event, and nobody is silently left out after
  1,000.
- There is no total on a page; the counts above the list (registered, requests, waitlist,
  cancelled) come from the summary, as before.
- Selections for a bulk decision are per page (100 at most, as before).
- Still not paged: the check-in door search (ADR-0028), which already shows at most a short
  list of matches.
