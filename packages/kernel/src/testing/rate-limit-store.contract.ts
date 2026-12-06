import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { RateLimitStore } from '../rate-limits.ts';

/**
 * Shared contract every RateLimitStore must pass (ADR-0076): the in-memory store and the Valkey
 * adapter against a real server.
 */
export function rateLimitStoreContract(
  name: string,
  makeStore: () => Promise<{ store: RateLimitStore; share?: () => Promise<RateLimitStore> }>,
): void {
  describe(`RateLimitStore contract: ${name}`, () => {
    const key = () => `contract:${randomUUID()}`;

    it('has a stable adapter name', async () => {
      expect((await makeStore()).store.name).toMatch(/^[a-z][a-z0-9_]*$/);
    });

    it('counts hits in a window and reports when it ends', async () => {
      const { store } = await makeStore();
      const k = key();
      const first = await store.hit(k, 60_000);
      expect(first.count).toBe(1);
      expect(first.resetInMs).toBeGreaterThan(55_000);
      expect(first.resetInMs).toBeLessThanOrEqual(60_000);
      expect((await store.hit(k, 60_000)).count).toBe(2);
      const third = await store.hit(k, 60_000);
      expect(third.count).toBe(3);
      expect(third.resetInMs).toBeLessThanOrEqual(first.resetInMs);
    });

    it('keeps keys apart', async () => {
      const { store } = await makeStore();
      const a = key();
      const b = key();
      await store.hit(a, 60_000);
      await store.hit(a, 60_000);
      expect((await store.hit(b, 60_000)).count).toBe(1);
    });

    it('starts again once the window ends', async () => {
      const { store } = await makeStore();
      const k = key();
      await store.hit(k, 150);
      await store.hit(k, 150);
      await new Promise((r) => setTimeout(r, 250));
      expect((await store.hit(k, 150)).count).toBe(1);
    });

    it('counts concurrent hits exactly', async () => {
      const { store } = await makeStore();
      const k = key();
      const results = await Promise.all(Array.from({ length: 50 }, () => store.hit(k, 60_000)));
      expect(results.map((r) => r.count).sort((x, y) => x - y)).toEqual(
        Array.from({ length: 50 }, (_, i) => i + 1),
      );
    });

    it('shares counts between instances when the store is shared', async () => {
      const { store, share } = await makeStore();
      if (!share) return; // a per-process store has nothing to share
      const other = await share();
      const k = key();
      await store.hit(k, 60_000);
      expect((await other.hit(k, 60_000)).count).toBe(2);
    });
  });
}
