import { getPlatform } from "../runtime/platform.js";

export interface KvSetOptions {
  /** Expire the key after this many seconds. Cloudflare KV requires at least 60. */
  ttl?: number;
}

/**
 * Key-value store for state and caching. Values are JSON-serialized.
 * Node: SQLite table. Cloudflare: Workers KV (eventually consistent across regions).
 */
export const kv = {
  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = await getPlatform().kv.get(key);
    if (raw === null) return null;
    return JSON.parse(raw) as T;
  },
  async set(key: string, value: unknown, options: KvSetOptions = {}): Promise<void> {
    if (value === undefined) throw new TypeError("[plinth] kv.set: value must not be undefined");
    const ttlSeconds = options.ttl === undefined ? undefined : Math.max(1, Math.ceil(options.ttl));
    await getPlatform().kv.put(key, JSON.stringify(value), { ttlSeconds });
  },
  async delete(key: string): Promise<void> {
    await getPlatform().kv.delete(key);
  },
  async has(key: string): Promise<boolean> {
    return (await getPlatform().kv.get(key)) !== null;
  },
  async list(options: { prefix?: string; limit?: number; cursor?: string | null } = {}) {
    return getPlatform().kv.list(options);
  },
  /** Read-through cache: returns the cached value or computes, stores and returns it. */
  async cached<T>(key: string, ttl: number, compute: () => Promise<T>): Promise<T> {
    const hit = await kv.get<T>(key);
    if (hit !== null) return hit;
    const value = await compute();
    await kv.set(key, value, { ttl });
    return value;
  },
};
