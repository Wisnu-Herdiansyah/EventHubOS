# Capacity forecast

The first forecast (ADR-0079, D12). It sizes EventHub for **a popular event opening
registration**: 500 sign-ups a minute, 50 public page reads a second, and 200 organizers working
at the same time. Revisit it after the first staging load test, and whenever a customer expects
more than 2,000 sign-ups a minute.

## What one API process carries

Measured with `pnpm load:local` on one 4-core machine that also ran PostgreSQL 16, the worker
and the load generator:

| Load          | Slowest p95              | Errors |
| ------------- | ------------------------ | ------ |
| 1× the target | 7.7 ms                   | 0      |
| 4×            | 13.8 ms                  | 0      |
| 7×            | 285 ms (organizer reads) | 0      |
| 10×           | over 10 s                | 6,606  |

So one API process holds about **7× the target** before organizer reads reach their 300 ms
budget. This is an indication, not a Cloud Run figure: the database and the generator shared the
machine. The staging test below replaces it with measured numbers.

## Sizes

| Part                      | Staging (now)                  | Production (target load)                               | When to grow                                                 |
| ------------------------- | ------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------ |
| API on Cloud Run          | 0 to 2 instances               | 1 to 4 instances (one always warm)                     | p95 over budget, or CPU above 60% at peak                    |
| Worker                    | 1 instance                     | 1 instance                                             | outbox older than 1 minute at peak (outbox runbook)          |
| Cloud SQL (PostgreSQL 16) | `db-custom-1-3840` (1 vCPU)    | `db-custom-2-7680` (2 vCPU, 7.5 GB), high availability | CPU above 60% at peak, or connections above 80% of its limit |
| Database connections      | 10 per API instance, 10 worker | at most 4 × 10 + 10 = 50                               | raise the instance tier before raising pool sizes            |
| Rate-limit store (Valkey) | optional (staging setup 4a)    | the smallest instance (counters only, ADR-0076)        | memory above 50%                                             |

One warm API instance avoids a cold start when registration opens. Four instances at 7× each
leave room for about 25× the target if the database keeps up; the database is the part to watch.

## Risks

- **The attendee list is not paged.** `GET …/registrations` returns every registration of the
  event. At 2,500 registrations it is still fast, but an event with tens of thousands of
  attendees would make each organizer page load slow and heavy. Add paging before such an event.
- **Sign-ups for one event share one row lock** (the seat count, ADR-0035). That keeps seats
  exact; it also means one event's sign-ups go one at a time inside the database. At 58 sign-ups
  a second (7×) the p95 was 153 ms. Far above that, a queue in front of sign-up is the next step.
- **Emails follow sign-ups.** Each sign-up sends a confirmation through the worker and Resend:
  500 emails a minute at the target. Check the Resend account's sending limit covers that
  before the first large event; the worker retries, so a limit delays emails rather than
  losing them.

## Running the load test

Locally or in CI, against a fresh database:

```bash
TEST_DATABASE_ADMIN_URL=postgres://... pnpm load:local
```

- `LOAD_DURATION_SECONDS` (default 60) and `LOAD_SCALE` (default 1, multiplies every rate).
- `LOAD_REPORT=path.json` writes the results as JSON.
- It exits 1 on any error, a p95 over budget, a dropped arrival (too many requests still open),
  or a rate it could not reach.

Against staging (an operator step, not yet done): it needs a seeded organization and event on
staging and the staging visitor-address key, so that each simulated visitor is rate-limited
separately. Run it from a machine near the region, outside office hours, and tell the email
provider's dashboard to expect the confirmation emails, or point the worker at a test sender
first.
