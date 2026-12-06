import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryRateLimitStore, type RateLimitStore } from '@eventhub/kernel';
import { rateLimitStoreContract } from '@eventhub/kernel/testing';
import { createTestPools } from '@eventhub/db/testing';
import { Argon2idPasswordHasher } from '../src/adapters/argon2id-password-hasher.ts';
import { FallbackRateLimitStore } from '../src/adapters/fallback-rate-limit-store.ts';
import { ValkeyRateLimitStore } from '../src/adapters/valkey-rate-limit-store.ts';
import { buildApp } from '../src/app.ts';
import { DatabaseSessionAuthenticator } from '../src/modules/identity/authenticator.ts';

/** Shared rate limits (ADR-0076) against a real Valkey-compatible server (TEST_VALKEY_URL). */
const VALKEY_URL = process.env.TEST_VALKEY_URL;
if (!VALKEY_URL) {
  throw new Error('TEST_VALKEY_URL is required (a disposable Valkey or Redis server).');
}
const url: string = VALKEY_URL;
const prefix = `test:${randomUUID()}:`;
const opened: ValkeyRateLimitStore[] = [];
async function valkeyStore(options: { url?: string; commandTimeoutMs?: number } = {}) {
  const store = new ValkeyRateLimitStore({ url, prefix, ...options });
  opened.push(store);
  if (!options.url) await store.ready();
  return store;
}
afterAll(async () => {
  await Promise.all(opened.map((s) => s.close()));
});

rateLimitStoreContract('valkey', async () => ({
  store: await valkeyStore(),
  share: () => valkeyStore(),
}));

describe('ValkeyRateLimitStore', () => {
  it('stores hashed keys only: no client address reaches the server', async () => {
    const store = await valkeyStore();
    await store.hit('global:203.0.113.77', 60_000);
    const raw = new Valkey(url.replace(/^valkey/, 'redis'));
    try {
      const keys = await raw.keys(`${prefix}*`);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) {
        expect(k).not.toContain('203.0.113.77');
        expect(k).toMatch(
          new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Za-z0-9_-]{43}$`),
        );
      }
      // Every counter expires.
      for (const k of keys) expect(await raw.pttl(k)).toBeGreaterThan(0);
    } finally {
      raw.disconnect();
    }
  });

  it('fails fast while the server is unreachable', async () => {
    const store = await valkeyStore({ url: 'valkey://127.0.0.1:1', commandTimeoutMs: 200 });
    const started = Date.now();
    await expect(store.hit('k', 60_000)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('FallbackRateLimitStore', () => {
  it('counts per instance while the shared store is down, and says so once', async () => {
    const changes: string[] = [];
    const down = await valkeyStore({ url: 'valkey://127.0.0.1:1', commandTimeoutMs: 200 });
    const store = new FallbackRateLimitStore(down, (state) => changes.push(state));
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await store.hit('client', 60_000));
    expect(results.map((r) => r.count)).toEqual([1, 2, 3]);
    expect(store.degraded).toBe(true);
    expect(changes).toEqual(['degraded']);
  });

  it('goes back to the shared store when it recovers', async () => {
    let up = false;
    const flaky: RateLimitStore = {
      name: 'flaky',
      hit: (key, windowMs) =>
        up ? new InMemoryRateLimitStore().hit(key, windowMs) : Promise.reject(new Error('down')),
    };
    const changes: string[] = [];
    const store = new FallbackRateLimitStore(flaky, (state) => changes.push(state));
    await store.hit('k', 60_000);
    up = true;
    await store.hit('k', 60_000);
    await store.hit('k', 60_000);
    expect(changes).toEqual(['degraded', 'recovered']);
    expect(store.degraded).toBe(false);
  });
});

describe('the API with a shared store', () => {
  const pools = createTestPools();
  const apps: FastifyInstance[] = [];
  const build = (rateLimitStore?: RateLimitStore) =>
    buildApp({
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false,
      validateResponses: true,
      rateLimitPerMinute: 5,
      ...(rateLimitStore ? { rateLimitStore } : {}),
    }).then((a) => {
      apps.push(a);
      return a;
    });
  beforeAll(() => undefined);
  afterAll(async () => {
    await Promise.all(apps.map((a) => a.close()));
    await pools.end();
  });

  async function statuses(instances: FastifyInstance[], requests: number, ip: string) {
    const out: number[] = [];
    for (let i = 0; i < requests; i++) {
      const res = await instances[i % instances.length]!.inject({
        method: 'GET',
        url: '/v1/me',
        remoteAddress: ip,
      });
      out.push(res.statusCode);
    }
    return out;
  }

  it('enforces one limit across instances that share the store', async () => {
    const a = await build(new FallbackRateLimitStore(await valkeyStore()));
    const b = await build(new FallbackRateLimitStore(await valkeyStore()));
    const s = await statuses([a, b], 7, '198.51.100.10');
    expect(s.filter((x) => x === 429)).toHaveLength(2);
    expect(s.slice(0, 5).every((x) => x !== 429)).toBe(true);
  });

  it('without a shared store, each instance counts on its own (the gap this closes)', async () => {
    const a = await build();
    const b = await build();
    const s = await statuses([a, b], 10, '198.51.100.11');
    expect(s.filter((x) => x === 429)).toHaveLength(0);
  });

  it('keeps serving, with per-instance limits, when the store is unreachable', async () => {
    const down = await valkeyStore({ url: 'valkey://127.0.0.1:1', commandTimeoutMs: 200 });
    const a = await build(new FallbackRateLimitStore(down));
    const s = await statuses([a], 7, '198.51.100.12');
    expect(s.filter((x) => x === 429)).toHaveLength(2);
    expect(s.filter((x) => x >= 500)).toHaveLength(0);
  });
});
