# ADR-0076: Shared rate limits in Memorystore for Valkey

- Status: accepted; built (the instance is created by the product owner)
- Date: 2026-11-26
- Closes: D11 (cache and rate-limit store)

## Context

Rate limits are counted per API instance today (`@fastify/rate-limit`, in memory). On Cloud Run
the API runs as several instances (ADR-0056), so each limit is effectively multiplied by the
number of instances, and a sign-in lockout on one instance is not seen by the others. Decided
with the product owner on 2026-11-26.

## Decision

- **Memorystore for Valkey** (Redis-compatible), in the same Google Cloud project and region
  as the API. Cloud Run reaches it over the private network through Direct VPC egress, so
  counters never cross the public internet
  ([Memorystore](https://cloud.google.com/memorystore)).
- It holds **rate-limit counters only** for now. Sessions, idempotency and the outbox stay in
  PostgreSQL. The store holds no personal data: keys are hashed client addresses and route
  names.
- **If the store is unreachable, limits fall back to per-instance counting** and the failure is
  logged. Requests are not refused because the store is down.
- Behind a port (`RateLimitStore`) with an in-memory adapter for local use and tests. The
  Valkey adapter must pass a shared contract.

Set aside: **Upstash Redis** (counters would go over the public internet to another provider)
and **PostgreSQL counters** (adds write load to Cloud SQL on every request).

## Built

- **Port and in-memory store** (`@eventhub/kernel`):
  - `RateLimitStore.hit(key, windowMs)` returns `{count, resetInMs}` over fixed windows.
  - `InMemoryRateLimitStore` counts per process, holds at most 10,000 keys, and drops ended
    windows, then the oldest.
  - A shared contract (`rateLimitStoreContract`) covers counting, the window end, separate
    keys, exact counts under 50 concurrent hits, and sharing between instances.
- **Valkey adapter** (`ValkeyRateLimitStore`, `iovalkey` 0.4.0, the Valkey project's client):
  - One atomic script counts and sets the expiry. Every counter expires.
  - Keys are SHA-256 hashes of the client key, so no address reaches the store.
  - It fails fast while the store is unreachable: no offline queue, a 250 ms command timeout.
  - `valkeys://` uses TLS, with an optional server CA (`VALKEY_CA_CERT`).
- **Fallback** (`FallbackRateLimitStore`): any failure counts in memory on that instance, so a
  request is never refused or delayed because the store is down. The first failure is logged
  once (`rate_limit_store_unavailable`, error name only), and so is the recovery.
- **Fastify:**
  - A small bridge feeds the store to `@fastify/rate-limit`.
  - The global limit and each route's own limit count separately (keys prefixed by method and
    URL, as the plugin's stores do).
  - At start, the API logs whether limits are shared or per instance, never the address.
- **Configuration:**
  - `RATE_LIMIT_STORE` is `in_memory` (default) or `valkey`.
  - `VALKEY_URL` is a secret and is required with `valkey`. Staging and production must use
    `valkeys://`.
  - Nothing changes until it is set.
- **Tests:**
  - **Unit:** the in-memory contract and eviction, config rules (including that errors never
    show the address), and the bridge's separate keys.
  - **Integration** against a real server (`TEST_VALKEY_URL`; CI starts `valkey/valkey:8.1`
    with a random password):
    - the Valkey contract;
    - hashed keys only, every key expiring;
    - failing fast while unreachable;
    - the fallback's single report and recovery;
    - two API instances sharing one limit (7 requests: 5 allowed, 2 refused) against two
      separate stores (none refused);
    - the API serving with per-instance limits while the store is down.
  - **Mutation checks:** 10 of 10 caught. One more mutation, more retries per request, made no
    difference, because with the offline queue off nothing is retried while disconnected.

## Still to do (product owner)

Create the Memorystore for Valkey instance and set `RATE_LIMIT_STORE`, `VALKEY_URL` and, where
needed, `VALKEY_CA_CERT` on the API (`docs/operations/staging-setup.md`). The size and cost are
confirmed when it is created.
