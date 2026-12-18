import { db, registerInternalMigration } from "./db.js";

registerInternalMigration({
  name: "_plinth_001_rate_limit",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_rate_limit (
    bucket TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
});

export interface RateLimitOptions {
  /** Who is being limited: a user id, an IP, an API key ... */
  key: string;
  /** Requests allowed per window. */
  limit: number;
  /** Window length in seconds. */
  window: number;
}

export interface RateLimitResult {
  ok: boolean;
  limit: number;
  remaining: number;
  /** Unix seconds when the window resets. */
  reset: number;
}

/**
 * Fixed-window request budget. Uses one atomic SQL upsert, so counts are exact on
 * every adapter (SQLite on Node, D1 on Cloudflare).
 */
export async function rateLimit(options: RateLimitOptions): Promise<RateLimitResult> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % options.window);
  const reset = windowStart + options.window;
  const bucket = `${options.key}:${options.window}:${windowStart}`;
  const row = await db.first<{ count: number }>(
    `INSERT INTO _plinth_rate_limit (bucket, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket) DO UPDATE SET count = count + 1
     RETURNING count`,
    [bucket, reset],
  );
  const count = Number(row?.count ?? 1);
  // Opportunistic cleanup of expired buckets (cheap, indexed by primary key scan).
  if (count === 1 && Math.random() < 0.05) {
    await db.run("DELETE FROM _plinth_rate_limit WHERE reset_at < ?", [now]);
  }
  return { ok: count <= options.limit, limit: options.limit, remaining: Math.max(0, options.limit - count), reset };
}

/** Standard rate-limit headers plus a ready 429 response. */
export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    "ratelimit-limit": String(result.limit),
    "ratelimit-remaining": String(result.remaining),
    "ratelimit-reset": String(Math.max(0, result.reset - Math.floor(Date.now() / 1000))),
  };
}

export function tooManyRequests(result: RateLimitResult): Response {
  const retryAfter = Math.max(1, result.reset - Math.floor(Date.now() / 1000));
  return new Response(JSON.stringify({ error: "rate_limited", retryAfter }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(retryAfter), ...rateLimitHeaders(result) },
  });
}
