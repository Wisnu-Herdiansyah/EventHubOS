import { InMemoryRateLimitStore, type RateLimitHit, type RateLimitStore } from '@eventhub/kernel';

/**
 * The shared store, with per-instance counting when it cannot be reached (ADR-0076): requests are
 * never refused because the store is down. The first failure, and the recovery after it, are
 * reported once each, not on every request.
 */
export class FallbackRateLimitStore implements RateLimitStore {
  readonly name: string;
  readonly #primary: RateLimitStore;
  readonly #fallback: RateLimitStore;
  readonly #onChange: (state: 'degraded' | 'recovered', reason?: string) => void;
  #degraded = false;

  constructor(
    primary: RateLimitStore,
    onChange: (state: 'degraded' | 'recovered', reason?: string) => void = () => undefined,
    fallback: RateLimitStore = new InMemoryRateLimitStore(),
  ) {
    this.#primary = primary;
    this.#fallback = fallback;
    this.#onChange = onChange;
    this.name = primary.name;
  }

  /** Whether hits are currently counted per instance. */
  get degraded(): boolean {
    return this.#degraded;
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    try {
      const result = await this.#primary.hit(key, windowMs);
      if (this.#degraded) {
        this.#degraded = false;
        this.#onChange('recovered');
      }
      return result;
    } catch (error) {
      if (!this.#degraded) {
        this.#degraded = true;
        // The error's name only: messages can carry the store's address.
        this.#onChange('degraded', error instanceof Error ? error.name : 'unknown');
      }
      return this.#fallback.hit(key, windowMs);
    }
  }
}
