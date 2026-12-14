import Redis from "ioredis";

/**
 * Counters and cooldowns for code sends/verifies, shared across API instances (Redis). Code sending
 * FAILS CLOSED: if the store can't be reached, `ThrottleUnavailableError` → HTTP 503, so an outage can
 * never become an unmetered SMS/WhatsApp spend. Password login never touches this and keeps working.
 */
export class ThrottleUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Rate-limit store unavailable");
    this.name = "ThrottleUnavailableError";
    this.cause = cause;
  }
}

export interface ThrottleStore {
  /** Increments `key`, starting a `windowSeconds` window on first hit. Returns the new count. */
  incr(key: string, windowSeconds: number): Promise<number>;
  /** Sets `key` for `ttlSeconds` only if absent. Returns true when it was set (i.e. not on cooldown). */
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>;
  /** Seconds left on `key`, or 0. */
  ttl(key: string): Promise<number>;
}

class RedisThrottleStore implements ThrottleStore {
  private client: Redis | null = null;

  private redis(): Redis {
    if (!this.client) {
      const url = process.env.REDIS_URL;
      if (!url) throw new ThrottleUnavailableError("REDIS_URL is not set");
      this.client = new Redis(url, {
        lazyConnect: false,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 1500,
        commandTimeout: 1500,
        // `rediss://` = TLS. Certificate verification stays ON unless explicitly relaxed: Heroku Key-Value
        // Store / Heroku Redis presents a self-signed certificate, so there set REDIS_TLS_REJECT_UNAUTHORIZED=false.
        ...(url.startsWith("rediss://")
          ? { tls: { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" } }
          : {}),
      });
      this.client.on("error", () => {
        /* surfaced per-command as ThrottleUnavailableError; avoid unhandled 'error' events */
      });
    }
    return this.client;
  }

  async incr(key: string, windowSeconds: number): Promise<number> {
    try {
      const redis = this.redis();
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, windowSeconds);
      return count;
    } catch (err) {
      throw err instanceof ThrottleUnavailableError ? err : new ThrottleUnavailableError(err);
    }
  }

  async setIfAbsent(key: string, ttlSeconds: number): Promise<boolean> {
    try {
      return (await this.redis().set(key, "1", "EX", ttlSeconds, "NX")) === "OK";
    } catch (err) {
      throw err instanceof ThrottleUnavailableError ? err : new ThrottleUnavailableError(err);
    }
  }

  async ttl(key: string): Promise<number> {
    try {
      return Math.max(0, await this.redis().ttl(key));
    } catch (err) {
      throw err instanceof ThrottleUnavailableError ? err : new ThrottleUnavailableError(err);
    }
  }
}

/** In-process store for unit tests only — never selected by env. */
export class MemoryThrottleStore implements ThrottleStore {
  private entries = new Map<string, { count: number; expiresAt: number }>();

  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async incr(key: string, windowSeconds: number): Promise<number> {
    const entry = this.live(key);
    if (entry) return ++entry.count;
    this.entries.set(key, { count: 1, expiresAt: Date.now() + windowSeconds * 1000 });
    return 1;
  }

  async setIfAbsent(key: string, ttlSeconds: number): Promise<boolean> {
    if (this.live(key)) return false;
    this.entries.set(key, { count: 1, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.live(key);
    return entry ? Math.ceil((entry.expiresAt - Date.now()) / 1000) : 0;
  }
}

let store: ThrottleStore = new RedisThrottleStore();

/** Test seam — install a fake/failing store. */
export function __setThrottleStoreForTesting(next: ThrottleStore | null): void {
  store = next ?? new RedisThrottleStore();
}

export function getThrottleStore(): ThrottleStore {
  return store;
}

/** Counts a hit against `key`; true when still within `limit`. */
export async function withinLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  return (await store.incr(key, windowSeconds)) <= limit;
}
