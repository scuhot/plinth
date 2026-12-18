import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { realtime } from "./realtime.js";
import { log } from "./log.js";

/**
 * Sync: offline-first data sync between browsers and the server. A collection is a
 * set of JSON documents in a scope (usually one user). Every write gets a
 * monotonically increasing version; clients pull "changes since version N" and push
 * their pending edits with the version they were based on, so conflicts are
 * detected and resolved by a rule you choose. The browser side is
 * plinthjs/sync/client, which keeps a local copy and works offline.
 *
 *   defineServer({ sync: { collections: { todos: { scope: async (req) => (await auth.requireUser(req)).id } } } })
 */

registerInternalMigration({
  name: "_plinth_012_sync",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_sync (
    collection TEXT NOT NULL,
    scope TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT,
    version INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    client_id TEXT,
    PRIMARY KEY (collection, scope, id)
  );
  CREATE INDEX IF NOT EXISTS _plinth_sync_version ON _plinth_sync (collection, scope, version)`,
});

export type SyncDoc = Record<string, unknown>;

export interface SyncChange {
  id: string;
  /** The document, or null when deleted. */
  data: SyncDoc | null;
  version: number;
  updatedAt: string;
}

export interface PushedChange {
  id: string;
  data: SyncDoc | null;
  /** Version the client's edit was based on (0 or absent for a new document). */
  base?: number;
}

export type ConflictRule =
  | "server-wins"
  | "client-wins"
  /** Field-level merge: fields the client changed win, the rest keep the server's value. */
  | "merge"
  | ((server: SyncDoc | null, client: SyncDoc | null, ctx: { id: string; scope: string }) => SyncDoc | null);

export interface SyncCollection {
  /** Returns the scope for this request (e.g. the user id). Throw (or return null) to refuse. */
  scope: (request: Request) => string | null | Promise<string | null>;
  /** Validate or normalize a document before it is stored. Throw to reject. */
  validate?: (doc: SyncDoc, ctx: { id: string; scope: string }) => SyncDoc | void;
  conflict?: ConflictRule;
  /** Maximum JSON size per document. Default 64 KB. */
  maxBytes?: number;
}

export interface SyncConfig {
  collections: Record<string, SyncCollection>;
  /** Route prefix. Default "/__plinth/sync". */
  path?: string;
}

export class SyncError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

let config: SyncConfig | null = null;

export function setSyncConfig(next: SyncConfig | undefined): void {
  config = next ?? null;
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export async function syncRoom(collection: string, scope: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${collection}\0${scope}`)));
  return "sync-" + [...bytes.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function resolve(rule: ConflictRule, server: SyncDoc | null, client: SyncDoc | null, ctx: { id: string; scope: string }, base: SyncDoc | null): SyncDoc | null {
  if (typeof rule === "function") return rule(server, client, ctx);
  if (rule === "client-wins") return client;
  if (rule === "server-wins") return server;
  // merge: apply the fields the client changed relative to what it saw.
  if (client === null || server === null) return client === null ? null : server === null ? client : server;
  const merged: SyncDoc = { ...server };
  const seen = base ?? {};
  for (const [k, v] of Object.entries(client)) if (JSON.stringify(seen[k]) !== JSON.stringify(v)) merged[k] = v;
  for (const k of Object.keys(seen)) if (!(k in client)) delete merged[k];
  return merged;
}

export interface SyncScope {
  get(id: string): Promise<SyncChange | null>;
  list(): Promise<SyncChange[]>;
  /** Writes from server code bump the version and notify clients like any push. */
  put(id: string, data: SyncDoc): Promise<SyncChange>;
  delete(id: string): Promise<SyncChange | null>;
  /** Changes after `since`, oldest first, and the cursor to pass next time. */
  changes(since: number, limit?: number): Promise<{ changes: SyncChange[]; cursor: number; more: boolean }>;
  /** Applies a batch of client edits; returns what was stored for each and which ones conflicted. */
  push(changes: PushedChange[], options?: { clientId?: string; base?: Record<string, SyncDoc | null> }): Promise<{ applied: SyncChange[]; conflicts: string[] }>;
}

const toChange = (r: any): SyncChange => ({
  id: r.id,
  data: Number(r.deleted) ? null : JSON.parse(r.data),
  version: Number(r.version),
  updatedAt: r.updated_at,
});

export function sync(collection: string) {
  return {
    scope(scope: string): SyncScope {
      const def = config?.collections[collection];
      const read = async (id: string) =>
        db.first(sql`SELECT * FROM _plinth_sync WHERE collection = ${collection} AND scope = ${scope} AND id = ${id}`);
      const write = async (id: string, data: SyncDoc | null, clientId: string | null) => {
        if (!ID_RE.test(id)) throw new SyncError(`Invalid document id "${id}"`);
        let doc = data;
        if (doc !== null) {
          if (typeof doc !== "object" || Array.isArray(doc)) throw new SyncError("Documents must be JSON objects");
          doc = def?.validate?.(doc, { id, scope }) ?? doc;
          const json = JSON.stringify(doc);
          if (json.length > (def?.maxBytes ?? 65_536)) throw new SyncError(`Document "${id}" is too large`);
        }
        const now = new Date().toISOString();
        // One statement assigns the next version atomically (per collection + scope).
        const row = await db.first(sql`INSERT INTO _plinth_sync (collection, scope, id, data, version, deleted, updated_at, client_id)
          VALUES (${collection}, ${scope}, ${id}, ${doc === null ? null : JSON.stringify(doc)},
                  (SELECT COALESCE(MAX(version), 0) + 1 FROM _plinth_sync WHERE collection = ${collection} AND scope = ${scope}),
                  ${doc === null ? 1 : 0}, ${now}, ${clientId})
          ON CONFLICT(collection, scope, id) DO UPDATE SET data = excluded.data, version = excluded.version,
            deleted = excluded.deleted, updated_at = excluded.updated_at, client_id = excluded.client_id
          RETURNING *`);
        return toChange(row);
      };
      const notify = async (cursor: number, clientId: string | null) => {
        if (!getPlatform().realtime) return;
        await realtime.publish(await syncRoom(collection, scope), { type: "sync", collection, cursor, clientId }).catch((err) => log.warn("sync publish failed", { error: err }));
      };
      const s: SyncScope = {
        async get(id) {
          const r = await read(id);
          return r && !Number(r.deleted) ? toChange(r) : null;
        },
        async list() {
          const rows = await db.query(sql`SELECT * FROM _plinth_sync WHERE collection = ${collection} AND scope = ${scope} AND deleted = 0 ORDER BY id`);
          return rows.map(toChange);
        },
        async put(id, data) {
          const c = await write(id, data, null);
          await notify(c.version, null);
          return c;
        },
        async delete(id) {
          if (!(await read(id))) return null;
          const c = await write(id, null, null);
          await notify(c.version, null);
          return c;
        },
        async changes(since, limit = 500) {
          const rows = await db.query(sql`SELECT * FROM _plinth_sync WHERE collection = ${collection} AND scope = ${scope} AND version > ${since}
              ORDER BY version LIMIT ${limit + 1}`);
          const more = rows.length > limit;
          const changes = rows.slice(0, limit).map(toChange);
          return { changes, cursor: changes.length ? changes[changes.length - 1]!.version : since, more };
        },
        async push(changes, options = {}) {
          const rule = def?.conflict ?? "server-wins";
          const applied: SyncChange[] = [];
          const conflicts: string[] = [];
          for (const ch of changes) {
            const current = await read(ch.id);
            const serverVersion = current ? Number(current.version) : 0;
            const base = ch.base ?? 0;
            let data = ch.data;
            if (serverVersion > base) {
              conflicts.push(ch.id);
              const serverDoc = current && !Number(current.deleted) ? JSON.parse(String(current.data)) : null;
              data = resolve(rule, serverDoc, ch.data, { id: ch.id, scope }, options.base?.[ch.id] ?? null);
              if (JSON.stringify(data) === JSON.stringify(serverDoc)) {
                // Server keeps its version; the client gets it in the pull.
                if (current) applied.push(toChange(current));
                continue;
              }
            }
            if (data === null && !current) continue;
            applied.push(await write(ch.id, data, options.clientId ?? null));
          }
          if (applied.length) await notify(Math.max(...applied.map((a) => a.version)), options.clientId ?? null);
          return { applied, conflicts };
        },
      };
      return s;
    },
  };
}

/** POST {path}/:collection with { since, changes?, clientId? } -> { changes, cursor, more, conflicts }. */
export async function handleSyncRoute(request: Request): Promise<Response | null> {
  if (!config) return null;
  const prefix = (config.path ?? "/__plinth/sync").replace(/\/$/, "");
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/")) return null;
  const name = decodeURIComponent(url.pathname.slice(prefix.length + 1));
  const def = config.collections[name];
  if (!def) return Response.json({ error: "unknown_collection" }, { status: 404 });
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return Response.json({ error: "cross_site" }, { status: 403 });
  const scope = await def.scope(request);
  if (!scope) return Response.json({ error: "unauthorized" }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { since?: number; changes?: PushedChange[]; clientId?: string; base?: Record<string, SyncDoc | null> } | null;
  if (!body) return Response.json({ error: "invalid_json" }, { status: 400 });
  if (body.changes && (!Array.isArray(body.changes) || body.changes.length > 500)) return Response.json({ error: "too_many_changes" }, { status: 400 });
  const s = sync(name).scope(scope);
  try {
    const { conflicts } = body.changes?.length ? await s.push(body.changes, { clientId: body.clientId, base: body.base }) : { conflicts: [] };
    const pulled = await s.changes(Number(body.since ?? 0));
    return Response.json({ ...pulled, conflicts, room: getPlatform().realtime ? await syncRoom(name, scope) : null });
  } catch (err) {
    if (err instanceof SyncError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
