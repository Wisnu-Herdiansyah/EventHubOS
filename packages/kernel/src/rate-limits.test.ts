import { describe, expect, it } from 'vitest';
import { InMemoryRateLimitStore } from './rate-limits.ts';
import { rateLimitStoreContract } from './testing/rate-limit-store.contract.ts';

rateLimitStoreContract('in_memory', () => Promise.resolve({ store: new InMemoryRateLimitStore() }));

describe('InMemoryRateLimitStore', () => {
  it('keeps at most maxKeys keys, dropping ended windows first, then the oldest', async () => {
    let now = 0;
    const store = new InMemoryRateLimitStore({ maxKeys: 2, now: () => now });
    await store.hit('a', 100);
    await store.hit('b', 1_000);
    now = 200; // a has ended
    await store.hit('c', 1_000);
    // b survived (still running) and keeps its count.
    expect((await store.hit('b', 1_000)).count).toBe(2);
    // Full again with b and c running: d pushes out the oldest (b).
    await store.hit('d', 1_000);
    expect((await store.hit('b', 1_000)).count).toBe(1);
  });
});
