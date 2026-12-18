import type { DbDriver, KvDriver } from "../runtime/platform.js";

/**
 * KV driver stored in a database table. Used by adapters whose platform has no
 * native key-value store (Vercel, AWS), so KV works without another service and
 * is strongly consistent.
 */
export function dbKv(db: DbDriver, table = "_plinth_kv"): KvDriver {
  let ready: Promise<unknown> | null = null;
  const init = () =>
    (ready ??= db
      .run(`CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)`)
      .catch((err) => {
        ready = null;
        throw err;
      }));
  const now = () => Date.now();
  return {
    async get(key) {
      await init();
      const [row] = await db.all(`SELECT value, expires_at FROM ${table} WHERE key = ?`, [key]);
      if (!row) return null;
      if (row.expires_at != null && Number(row.expires_at) <= now()) {
        await db.run(`DELETE FROM ${table} WHERE key = ?`, [key]);
        return null;
      }
      return String(row.value);
    },
    async put(key, value, options) {
      await init();
      const exp = options?.ttlSeconds ? now() + options.ttlSeconds * 1000 : null;
      await db.run(
        `INSERT INTO ${table} (key, value, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
        [key, value, exp],
      );
    },
    async delete(key) {
      await init();
      await db.run(`DELETE FROM ${table} WHERE key = ?`, [key]);
    },
    async list(options = {}) {
      await init();
      const limit = Math.min(options.limit ?? 1000, 1000);
      const prefix = options.prefix ?? "";
      const rows = await db.all(
        `SELECT key FROM ${table} WHERE key > ? AND substr(key, 1, ?) = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key LIMIT ?`,
        [options.cursor ?? "", prefix.length, prefix, now(), limit + 1],
      );
      const keys = rows.slice(0, limit).map((r) => String(r.key));
      return { keys, cursor: rows.length > limit ? keys[keys.length - 1]! : null };
    },
  };
}
