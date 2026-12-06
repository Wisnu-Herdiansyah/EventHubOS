/**
 * Rate-limit counting (ADR-0076). Counters are fixed windows: the first hit starts a window of
 * `windowMs`, later hits in it add to the count, and the count starts again once it ends. Keys
 * are opaque: callers pass hashed client addresses and route names, never personal data.
 */
export interface RateLimitHit {
  /** Hits in the current window, this one included. */
  count: number;
  /** Milliseconds until the window ends. */
  resetInMs: number;
}

export interface RateLimitStore {
  readonly name: string;
  /** Counts one hit. Rejects when the store cannot be reached; callers decide what then. */
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
}

/**
 * In-memory counters: per process. A local/test store, and the fallback when the shared store
 * is unreachable. Old windows are dropped once more than `maxKeys` keys are held.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly name = 'in_memory';
  readonly #windows = new Map<string, { count: number; endsAt: number }>();
  readonly #maxKeys: number;
  readonly #now: () => number;

  constructor(options: { maxKeys?: number; now?: () => number } = {}) {
    this.#maxKeys = options.maxKeys ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = this.#now();
    let w = this.#windows.get(key);
    if (!w || w.endsAt <= now) {
      w = { count: 0, endsAt: now + windowMs };
      this.#windows.delete(key);
      if (this.#windows.size >= this.#maxKeys) this.#evict(now);
      this.#windows.set(key, w);
    }
    w.count += 1;
    return Promise.resolve({ count: w.count, resetInMs: w.endsAt - now });
  }

  #evict(now: number) {
    for (const [k, v] of this.#windows) if (v.endsAt <= now) this.#windows.delete(k);
    // Still full: drop the oldest (Map keeps insertion order).
    while (this.#windows.size >= this.#maxKeys) {
      const oldest = this.#windows.keys().next().value;
      if (oldest === undefined) break;
      this.#windows.delete(oldest);
    }
  }
}
