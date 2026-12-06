# ADR-0079: Supported browsers, performance budgets and the first capacity forecast

- Status: accepted; built
- Date: 2026-12-06
- Closes: D12 (supported browsers, capacity forecast)

## Context

Nothing said which browsers EventHub must work in, how heavy its pages may get, or what load
it must carry. Public event pages are opened mostly on phones in Indonesia and Singapore. The
admin app is used by organizers on laptops. Decided with the product owner on 2026-12-06.

## Decision

### Supported browsers

- The **last 2 major versions** of Chrome, Edge, Firefox and Safari, and Chrome on Android.
- **Safari on iOS 16.4 and later.** Every iPhone that runs iOS 16 can update to 16.7. Next.js
  itself targets Safari 16.4 as its oldest browser, so 16.0 to 16.3 are not offered.
- No Internet Explorer, Opera Mini, Samsung Internet's own engine or old Android browsers.

The list lives in one file, `.browserslistrc`, at the repository root. Next.js compiles both
apps' JavaScript and CSS for it. A unit test (`apps/admin/src/lib/browsers.test.ts`) checks that
both apps really use it and that it still covers iOS 16.4 and nothing older.

### Target load and budgets

The first forecast is sized for **a popular event opening registration**:

| Traffic                                  | Target       | Budget                      |
| ---------------------------------------- | ------------ | --------------------------- |
| Public event page reads (API)            | 50 a second  | p95 under 300 ms, no errors |
| Sign-ups                                 | 500 a minute | p95 under 800 ms, no errors |
| Organizer reads (200 active admin users) | 20 a second  | p95 under 300 ms, no errors |

| Page (compressed, as downloaded)             | Measured when built | Budget                   |
| -------------------------------------------- | ------------------- | ------------------------ |
| Public event page                            | 140 KB, 9 requests  | 170 KB, 155 KB of script |
| Admin event page and page builder (heaviest) | about 330 KB        | 400 KB, 350 KB of script |

Going over a budget is a decision to record, not something to drift into.

## Built

- **Browser tests in every supported engine.** `e2e/cross-browser.spec.ts` holds the journeys
  every browser must complete: a visitor opens an event page, saves a seat and shows the ticket
  QR code; an organizer signs in, opens the event and its registrations, and writes an
  announcement in the rich-text editor. They run in Chromium and phone-sized Chrome everywhere,
  and in Firefox, WebKit (Safari's engine) and phone-sized Safari in CI (`E2E_BROWSERS`). The
  rest of the suite runs in Chromium only. WebKit, like Safari, keeps the Secure `__Host-`
  session cookie only over HTTPS; Chromium and Firefox also keep it on plain `http://localhost`.
  So WebKit reaches the admin app through a small HTTPS front in the test runner
  (`e2e/https-front.ts`), with a self-signed certificate made for that run and deleted after it.
  The cookie is not weakened for tests.
- **Page-weight budgets.** `e2e/budgets.spec.ts` measures what the browser downloaded
  (Resource Timing) for the public event page and the two heaviest admin pages, and fails over
  budget.
- **Load test.** `pnpm load:local` (`tests/load/run-local.ts`) starts a fresh database, the API
  and the worker in production mode, seeds an organization with 20 admins and a published event,
  and runs the target load. Each simulated visitor has their own address, signed as the web
  apps sign it (ADR-0058), so the per-visitor rate limits apply as in production. It fails on
  any error, any p95 over budget, any arrival it had to drop because too many requests were
  still open (counted apart, not as sent), or a rate the generator could not reach. CI runs it for 30
  seconds on every change. The generator (`tests/load/load.ts`) starts requests at a fixed rate
  whether or not earlier ones have answered, as real visitors do. It aborts a request that runs
  out of time, and counts it against the open-request limit until it has really stopped. It has
  unit tests.
- **CSS for older Safari.** The admin colours use `light-dark()`, which Safari supports only
  from 17.5. The build already rewrites it into variables Safari 16.4 understands. This was
  checked in the built CSS, not assumed.

## Measured

On one 4-core machine running PostgreSQL 16, one API process, the worker and the load generator
together (response validation on, as outside production):

| Load              | Public page p95 | Sign-up p95 | Organizer reads p95 | Errors |
| ----------------- | --------------- | ----------- | ------------------- | ------ |
| 1× (target), 60 s | 7.7 ms          | 7.2 ms      | 7.6 ms              | 0      |
| 4×, 30 s          | 13.8 ms         | 12.8 ms     | 13.5 ms             | 0      |
| 7×, 30 s          | 155 ms          | 153 ms      | 285 ms              | 0      |
| 10×, 30 s         | over 10 s       | 2.2 s       | over 10 s           | 6,606  |

One API process carries about 7 times the target load before organizer reads reach their
budget. The capacity forecast (`docs/operations/capacity-forecast.md`) turns this into sizes.

## Consequences

- CSS or JavaScript features newer than the list need a fallback or must wait; the unit test
  and the browser tests catch the list changing.
- CI takes a little longer: three more browsers for six journeys, and a 30-second load test.
- Firefox, WebKit and phone Safari are installed in CI only; locally `pnpm e2e` runs Chromium
  and phone-sized Chrome unless `E2E_BROWSERS` names the others.
- Still open:
  - A load test against staging, which needs the staging visitor-address key and a seeded
    event there. It is an operator step (the capacity forecast says how).
  - The attendee list endpoint returns every registration at once. It is fast at the measured
    sizes, but needs paging before events with many thousands of attendees (see the forecast).
