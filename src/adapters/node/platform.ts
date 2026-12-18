import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import type {
  BlobDriver,
  BlobMeta,
  DbDriver,
  KvDriver,
  Platform,
  QueueDriver,
  QueueMessage,
  SqlValue,
} from "../../runtime/platform.js";
import type { ServerApp } from "../../runtime/app.js";
import { retryDelaySeconds } from "../../primitives/queue.js";
import { log } from "../../primitives/log.js";
import { NodeRealtimeHub } from "./realtime.js";

function open(file: string): DatabaseSync {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

function bind(params: SqlValue[] = []): any[] {
  return params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : p));
}

export function sqliteDb(db: DatabaseSync): DbDriver {
  return {
    async all(sql, params) {
      return db.prepare(sql).all(...bind(params)) as Record<string, unknown>[];
    },
    async run(sql, params) {
      const r = db.prepare(sql).run(...bind(params));
      return { changes: Number(r.changes), lastRowId: r.lastInsertRowid == null ? null : Number(r.lastInsertRowid) };
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const s of statements) db.prepare(s.sql).run(...bind(s.params));
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function sqliteKv(db: DatabaseSync): KvDriver {
  db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)");
  const now = () => Date.now();
  return {
    async get(key) {
      const row = db.prepare("SELECT value, expires_at FROM kv WHERE key = ?").get(key) as
        | { value: string; expires_at: number | null }
        | undefined;
      if (!row) return null;
      if (row.expires_at !== null && row.expires_at <= now()) {
        db.prepare("DELETE FROM kv WHERE key = ?").run(key);
        return null;
      }
      return row.value;
    },
    async put(key, value, options) {
      const exp = options?.ttlSeconds ? now() + options.ttlSeconds * 1000 : null;
      db.prepare(
        "INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at",
      ).run(key, value, exp);
    },
    async delete(key) {
      db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    },
    async list(options = {}) {
      const limit = Math.min(options.limit ?? 1000, 1000);
      const prefix = options.prefix ?? "";
      const rows = db
        .prepare(
          "SELECT key FROM kv WHERE key >= ? AND key > ? AND substr(key, 1, ?) = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key LIMIT ?",
        )
        .all(prefix, options.cursor ?? "", prefix.length, prefix, now(), limit + 1) as Array<{ key: string }>;
      const keys = rows.slice(0, limit).map((r) => r.key);
      return { keys, cursor: rows.length > limit ? keys[keys.length - 1]! : null };
    },
  };
}

function fsBlob(root: string): BlobDriver {
  const dataPath = (key: string) => join(root, "objects", ...key.split("/"));
  const metaPath = (key: string) => join(root, "meta", ...key.split("/")) + ".json";
  const readMeta = (key: string): BlobMeta | null => {
    const p = metaPath(key);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as BlobMeta;
  };
  const walk = (dir: string, out: string[]) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else out.push(relative(join(root, "objects"), p).split(sep).join("/"));
    }
  };
  return {
    async put(key, data, meta) {
      const m: BlobMeta = {
        key,
        size: data.byteLength,
        contentType: meta.contentType,
        uploadedAt: new Date().toISOString(),
        metadata: meta.metadata,
      };
      mkdirSync(dirname(dataPath(key)), { recursive: true });
      mkdirSync(dirname(metaPath(key)), { recursive: true });
      writeFileSync(dataPath(key), data);
      writeFileSync(metaPath(key), JSON.stringify(m));
      return m;
    },
    async get(key) {
      const meta = readMeta(key);
      if (!meta || !existsSync(dataPath(key))) return null;
      return { data: new Uint8Array(readFileSync(dataPath(key))), meta };
    },
    async head(key) {
      return readMeta(key);
    },
    async delete(key) {
      rmSync(dataPath(key), { force: true });
      rmSync(metaPath(key), { force: true });
    },
    async list(options = {}) {
      const limit = Math.min(options.limit ?? 1000, 1000);
      const keys: string[] = [];
      walk(join(root, "objects"), keys);
      const filtered = keys
        .filter((k) => k.startsWith(options.prefix ?? "") && (!options.cursor || k > options.cursor))
        .sort();
      const page = filtered.slice(0, limit);
      const items = page.map((k) => readMeta(k)).filter((m): m is BlobMeta => m !== null);
      return { items, cursor: filtered.length > limit ? page[page.length - 1]! : null };
    },
  };
}

export interface NodeQueue extends QueueDriver {
  /** Deliver every message that is currently due. Returns how many were attempted. */
  drain(app: ServerApp, platform: Platform, options?: { ignoreDelay?: boolean }): Promise<number>;
  pending(): number;
}

function sqliteQueue(db: DatabaseSync): NodeQueue {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue TEXT NOT NULL,
    body TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    run_at INTEGER NOT NULL,
    locked_until INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at);
  CREATE TABLE IF NOT EXISTS dead_jobs (id INTEGER PRIMARY KEY, queue TEXT, body TEXT, attempts INTEGER, error TEXT, failed_at TEXT);`);
  return {
    async send(message: QueueMessage, options) {
      const runAt = Date.now() + (options?.delaySeconds ?? 0) * 1000;
      db.prepare("INSERT INTO jobs (queue, body, run_at) VALUES (?, ?, ?)").run(
        message.queue,
        JSON.stringify(message.body ?? null),
        runAt,
      );
    },
    pending() {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n);
    },
    async drain(app, platform, options = {}) {
      const now = Date.now();
      const due = db
        .prepare("SELECT * FROM jobs WHERE run_at <= ? AND locked_until < ? ORDER BY run_at, id LIMIT 25")
        .all(options.ignoreDelay ? Number.MAX_SAFE_INTEGER : now, now) as Array<{
        id: number;
        queue: string;
        body: string;
        attempt: number;
      }>;
      for (const job of due) {
        // Lock for 5 minutes so a crashed handler is retried later, not lost.
        db.prepare("UPDATE jobs SET locked_until = ? WHERE id = ?").run(now + 300_000, job.id);
        try {
          await app.runQueue(job.queue, JSON.parse(job.body), job.attempt, platform);
          db.prepare("DELETE FROM jobs WHERE id = ?").run(job.id);
        } catch (err) {
          const max = app.maxRetries(job.queue);
          if (job.attempt > max) {
            db.prepare("DELETE FROM jobs WHERE id = ?").run(job.id);
            db.prepare(
              "INSERT INTO dead_jobs (id, queue, body, attempts, error, failed_at) VALUES (?, ?, ?, ?, ?, ?)",
            ).run(job.id, job.queue, job.body, job.attempt, String((err as Error)?.message ?? err), new Date().toISOString());
            log.error("queue message failed permanently", { queue: job.queue, attempts: job.attempt, error: err });
          } else {
            const delay = retryDelaySeconds(job.attempt) * 1000;
            db.prepare("UPDATE jobs SET attempt = attempt + 1, run_at = ?, locked_until = 0 WHERE id = ?").run(
              Date.now() + delay,
              job.id,
            );
            log.warn("queue message failed, retrying", { queue: job.queue, attempt: job.attempt, error: err });
          }
        }
      }
      return due.length;
    },
  };
}

export interface NodePlatformOptions {
  /** Directory for local state (databases and blobs). Default ".plinth". Use ":memory:" for tests. */
  dir?: string;
  env?: Record<string, string | undefined>;
}

export interface NodePlatform extends Platform {
  queue: NodeQueue;
  realtimeHub: NodeRealtimeHub;
  close(): void;
}

export function createNodePlatform(options: NodePlatformOptions = {}): NodePlatform {
  const dir = options.dir ?? ".plinth";
  const memory = dir === ":memory:";
  const blobRoot = memory ? join(process.cwd(), ".plinth-tmp", crypto.randomUUID()) : join(dir, "blob");
  const appDb = open(memory ? ":memory:" : join(dir, "db.sqlite"));
  const kvDb = open(memory ? ":memory:" : join(dir, "kv.sqlite"));
  const queueDb = open(memory ? ":memory:" : join(dir, "queue.sqlite"));
  const pending = new Set<Promise<unknown>>();
  const realtimeHub = new NodeRealtimeHub();
  let closed = false;
  return {
    name: "node",
    realtimeHub,
    realtime: realtimeHub.driver(),
    db: sqliteDb(appDb),
    kv: sqliteKv(kvDb),
    blob: fsBlob(blobRoot),
    queue: sqliteQueue(queueDb),
    env: options.env ?? (process.env as Record<string, string | undefined>),
    waitUntil(promise) {
      const p = promise.catch((err) => log.error("waitUntil task failed", { error: err })).finally(() => pending.delete(p));
      pending.add(p);
    },
    close() {
      if (closed) return;
      closed = true;
      realtimeHub.close();
      appDb.close();
      kvDb.close();
      queueDb.close();
      if (memory) rmSync(blobRoot, { recursive: true, force: true });
    },
  };
}

/**
 * Starts the background loops a Node process needs: the queue worker and the
 * cron scheduler. `getApp` is called each tick so the dev server can hot-reload
 * server code without restarting the loops.
 */
export function startBackground(
  platform: NodePlatform,
  getApp: () => Promise<ServerApp | null> | ServerApp | null,
  options: { queueIntervalMs?: number } = {},
): () => Promise<void> {
  let stopped = false;
  let busy = false;
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };
  const queueTimer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const app = await getApp();
      if (app) while (!stopped && (await track(platform.queue.drain(app, platform))) > 0);
    } catch (err) {
      log.error("queue worker error", { error: err });
    } finally {
      busy = false;
    }
  }, options.queueIntervalMs ?? 500);

  let lastMinute = Math.floor(Date.now() / 60_000);
  const cronTimer = setInterval(async () => {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute === lastMinute || stopped) return;
    lastMinute = minute;
    try {
      const app = await getApp();
      if (app?.schedules.length) await track(app.runSchedules(platform, { when: new Date(minute * 60_000) }));
    } catch (err) {
      log.error("scheduler error", { error: err });
    }
  }, 1000);

  // Daemons: each runs every `every` seconds, never overlapping with itself.
  const nextRun = new Map<string, number>();
  const running = new Set<string>();
  const daemonTimer = setInterval(async () => {
    if (stopped) return;
    let app: ServerApp | null;
    try {
      app = await getApp();
    } catch {
      return;
    }
    if (!app) return;
    const now = Date.now();
    for (const d of app.daemons) {
      if (stopped) break;
      const due = nextRun.get(d.name) ?? now;
      if (now < due || running.has(d.name)) continue;
      nextRun.set(d.name, now + d.every * 1000);
      running.add(d.name);
      track(app.runDaemon(d.name, platform))
        .catch((err) => log.error("daemon error", { daemon: d.name, error: err }))
        .finally(() => running.delete(d.name));
    }
  }, 250);

  queueTimer.unref?.();
  cronTimer.unref?.();
  daemonTimer.unref?.();
  /** Stops the loops and resolves once in-flight work has finished. */
  return async () => {
    stopped = true;
    clearInterval(queueTimer);
    clearInterval(cronTimer);
    clearInterval(daemonTimer);
    await Promise.allSettled([...inflight]);
  };
}
