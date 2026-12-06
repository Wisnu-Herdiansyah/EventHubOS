import { createHash } from 'node:crypto';
import { Valkey } from 'iovalkey';
import type { RateLimitHit, RateLimitStore } from '@eventhub/kernel';

/**
 * Counts one hit atomically: the first hit of a window sets its expiry. A key that somehow has no
 * expiry gets one, so a counter can never live forever.
 */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

export interface ValkeyRateLimitStoreOptions {
  /** valkey:// or valkeys:// (TLS) address, possibly with a password: a secret, never logged. */
  url: string;
  /** How long a hit may take before it counts as failed (the caller then falls back). */
  commandTimeoutMs?: number;
  /** The server's CA certificate (PEM), for valkeys:// with a private CA. */
  caCert?: string | null;
  /** Test hook: the key prefix, so test runs do not collide. */
  prefix?: string;
}

/**
 * Shared rate-limit counters in Memorystore for Valkey (ADR-0076). Keys are hashed before they
 * leave the process, so client addresses are never stored. Commands fail fast while the store is
 * unreachable (no offline queue, one try), so the caller can fall back to per-instance counting
 * instead of waiting.
 */
export class ValkeyRateLimitStore implements RateLimitStore {
  readonly name = 'valkey';
  readonly #client: Valkey;
  readonly #prefix: string;

  constructor(options: ValkeyRateLimitStoreOptions) {
    const url = options.url.replace(/^valkey(s?):\/\//, 'redis$1://');
    this.#client = new Valkey(url, {
      commandTimeout: options.commandTimeoutMs ?? 250,
      connectTimeout: 2_000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      // Keep reconnecting in the background, at most every 2 seconds.
      retryStrategy: (times) => Math.min(times * 200, 2_000),
      ...(url.startsWith('rediss://') && options.caCert ? { tls: { ca: options.caCert } } : {}),
    });
    // Connection errors are expected while the store is down; hits report them instead.
    this.#client.on('error', () => undefined);
    this.#prefix = options.prefix ?? 'eventhub:rl:';
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const hashed = this.#prefix + createHash('sha256').update(key).digest('base64url');
    const [count, ttl] = (await this.#client.eval(HIT_SCRIPT, 1, hashed, windowMs)) as [
      number,
      number,
    ];
    return { count, resetInMs: ttl };
  }

  /** Resolves once connected (for startup checks and tests). */
  async ready(): Promise<void> {
    if (this.#client.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      this.#client.once('ready', () => resolve());
      this.#client.once('end', () => reject(new Error('rate-limit store connection ended')));
    });
  }

  async close(): Promise<void> {
    await this.#client.quit().catch(() => this.#client.disconnect());
  }
}
