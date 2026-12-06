import { describe, expect, it } from 'vitest';
import type { RateLimitStore } from '@eventhub/kernel';
import { fastifyRateLimitStore } from './rate-limit-store.ts';

describe('fastifyRateLimitStore (ADR-0076)', () => {
  const recorder = () => {
    const keys: string[] = [];
    const store: RateLimitStore = {
      name: 'recorder',
      hit: (key) => {
        keys.push(key);
        return Promise.resolve({ count: keys.length, resetInMs: 1000 });
      },
    };
    return { keys, store };
  };
  const incr = (s: { incr: (...a: never[]) => void }, key: string) =>
    new Promise<unknown>((resolve, reject) =>
      (s.incr as (k: string, cb: (e: Error | null, r?: unknown) => void, w: number) => void)(
        key,
        (e, r) => (e ? reject(e) : resolve(r)),
        60_000,
      ),
    );

  it('keeps the global limit and each route limit apart', async () => {
    const { keys, store } = recorder();
    const Store = fastifyRateLimitStore(store);
    const global = new Store({});
    const route = global.child({ routeInfo: { method: 'POST', url: '/v1/x' } } as never);
    expect(await incr(global, 'client')).toEqual({ current: 1, ttl: 1000 });
    await incr(route, 'client');
    expect(keys).toEqual(['global:client', 'POST/v1/x:client']);
  });

  it('passes store failures to the plugin', async () => {
    const Store = fastifyRateLimitStore({
      name: 'down',
      hit: () => Promise.reject(new Error('down')),
    });
    await expect(incr(new Store({}), 'client')).rejects.toThrow('down');
  });
});
