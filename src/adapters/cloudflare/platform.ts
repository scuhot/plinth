/// <reference types="@cloudflare/workers-types" />
import type { BlobDriver, BlobMeta, DbDriver, KvDriver, Platform, QueueDriver, SqlValue } from "../../runtime/platform.js";

export interface CloudflareBindingNames {
  db?: string;
  kv?: string;
  blob?: string;
  queue?: string;
}

export const DEFAULT_BINDINGS: Required<CloudflareBindingNames> = {
  db: "PLINTH_DB",
  kv: "PLINTH_KV",
  blob: "PLINTH_BLOB",
  queue: "PLINTH_QUEUE",
};

function missing(kind: string, binding: string): never {
  throw new Error(
    `[plinth] Cloudflare binding "${binding}" for ${kind} is not configured. ` +
      `Add it to wrangler.json (the Vite plugin generates one in dist/).`,
  );
}

function lazy<T extends object>(get: () => T): T {
  return new Proxy({} as T, { get: (_t, prop) => (get() as any)[prop] });
}

function bindValues(params: SqlValue[] = []): unknown[] {
  return params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : typeof p === "bigint" ? Number(p) : p));
}

export function d1Db(d1: D1Database): DbDriver {
  return {
    async all(sql, params) {
      const r = await d1.prepare(sql).bind(...bindValues(params)).all();
      return (r.results ?? []) as Record<string, unknown>[];
    },
    async run(sql, params) {
      const r = await d1.prepare(sql).bind(...bindValues(params)).run();
      return { changes: Number(r.meta?.changes ?? 0), lastRowId: r.meta?.last_row_id ?? null };
    },
    async batch(statements) {
      if (!statements.length) return;
      await d1.batch(statements.map((s) => d1.prepare(s.sql).bind(...bindValues(s.params))));
    },
  };
}

export function workersKv(ns: KVNamespace): KvDriver {
  return {
    get: (key) => ns.get(key),
    async put(key, value, options) {
      // Workers KV requires a TTL of at least 60 seconds.
      const ttl = options?.ttlSeconds ? Math.max(60, options.ttlSeconds) : undefined;
      await ns.put(key, value, ttl ? { expirationTtl: ttl } : undefined);
    },
    delete: (key) => ns.delete(key),
    async list(options = {}) {
      const r = await ns.list({ prefix: options.prefix, limit: options.limit, cursor: options.cursor ?? undefined });
      return { keys: r.keys.map((k) => k.name), cursor: r.list_complete ? null : ((r as any).cursor ?? null) };
    },
  };
}

function r2Meta(o: R2Object): BlobMeta {
  return {
    key: o.key,
    size: o.size,
    contentType: o.httpMetadata?.contentType ?? "application/octet-stream",
    uploadedAt: o.uploaded.toISOString(),
    metadata: o.customMetadata ?? {},
  };
}

export function r2Blob(bucket: R2Bucket): BlobDriver {
  return {
    async put(key, data, meta) {
      const o = await bucket.put(key, data, {
        httpMetadata: { contentType: meta.contentType },
        customMetadata: meta.metadata,
      });
      return r2Meta(o!);
    },
    async get(key) {
      const o = await bucket.get(key);
      if (!o) return null;
      return { data: new Uint8Array(await o.arrayBuffer()), meta: r2Meta(o) };
    },
    async head(key) {
      const o = await bucket.head(key);
      return o ? r2Meta(o) : null;
    },
    delete: (key) => bucket.delete(key),
    async list(options = {}) {
      const r = await bucket.list({
        prefix: options.prefix,
        limit: options.limit,
        cursor: options.cursor ?? undefined,
        include: ["httpMetadata", "customMetadata"],
      } as R2ListOptions);
      return { items: r.objects.map(r2Meta), cursor: r.truncated ? r.cursor : null };
    },
  };
}

export function cfQueue(q: Queue): QueueDriver {
  return {
    async send(message, options) {
      await q.send(message, options?.delaySeconds ? { delaySeconds: Math.ceil(options.delaySeconds) } : undefined);
    },
  };
}

export function createCloudflarePlatform(
  env: Record<string, unknown>,
  ctx: { waitUntil(p: Promise<unknown>): void } | undefined,
  names: CloudflareBindingNames = {},
): Platform {
  const b = { ...DEFAULT_BINDINGS, ...names };
  const vars: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") vars[k] = v;
  return {
    name: "cloudflare",
    db: lazy(() => d1Db((env[b.db] as D1Database) ?? missing("db", b.db))),
    kv: lazy(() => workersKv((env[b.kv] as KVNamespace) ?? missing("kv", b.kv))),
    blob: lazy(() => r2Blob((env[b.blob] as R2Bucket) ?? missing("blob", b.blob))),
    queue: lazy(() => cfQueue((env[b.queue] as Queue) ?? missing("queue", b.queue))),
    env: vars,
    waitUntil: (p) => (ctx ? ctx.waitUntil(p) : void p),
  };
}
