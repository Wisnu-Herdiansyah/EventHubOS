import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from '@fastify/rate-limit';
import type { RateLimitStore } from '@eventhub/kernel';

type ChildOptions = Parameters<FastifyRateLimitStore['child']>[0];

/**
 * Adapts a RateLimitStore (ADR-0076) to @fastify/rate-limit's store interface. The global limit
 * and each route's own limit count separately: a route's keys are prefixed with its method and
 * URL, as the plugin's own stores do (it passes them as `routeInfo`).
 */
export function fastifyRateLimitStore(store: RateLimitStore): FastifyRateLimitStoreCtor {
  class EventHubRateLimitStore implements FastifyRateLimitStore {
    readonly #prefix: string;

    constructor(_options?: unknown, prefix = 'global:') {
      this.#prefix = prefix;
    }

    incr(
      key: string,
      cb: (error: Error | null, result?: { current: number; ttl: number }) => void,
      timeWindow: number,
    ): void {
      store.hit(this.#prefix + key, timeWindow).then(
        (r) => cb(null, { current: r.count, ttl: r.resetInMs }),
        (err: unknown) => cb(err instanceof Error ? err : new Error('rate-limit store failed')),
      );
    }

    child(routeOptions: ChildOptions): FastifyRateLimitStore {
      const info = (routeOptions as unknown as { routeInfo?: { method?: unknown; url?: unknown } })
        .routeInfo;
      const method = typeof info?.method === 'string' ? info.method : '';
      const url = typeof info?.url === 'string' ? info.url : '';
      return new EventHubRateLimitStore(undefined, `${method}${url}:`);
    }
  }
  return EventHubRateLimitStore;
}
