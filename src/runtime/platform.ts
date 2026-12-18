/**
 * Platform drivers. An adapter implements these small interfaces once, and every
 * primitive in Plinth is written against them. Primitives that need no platform
 * specifics (auth, rate limiting, webhooks, the AI gateway, MCP) are built on top
 * of these drivers and therefore work on every adapter automatically.
 */

export type SqlValue = string | number | bigint | null | Uint8Array | boolean;
export type Row = Record<string, unknown>;

export interface DbStatement {
  sql: string;
  params?: SqlValue[];
}

export interface RunResult {
  changes: number;
  lastRowId: number | null;
}

export interface DbDriver {
  all(sql: string, params?: SqlValue[]): Promise<Row[]>;
  run(sql: string, params?: SqlValue[]): Promise<RunResult>;
  /** Runs statements atomically (in one transaction where the platform allows it). */
  batch(statements: DbStatement[]): Promise<void>;
}

export interface KvListResult {
  keys: string[];
  cursor: string | null;
}

export interface KvDriver {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { ttlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string | null }): Promise<KvListResult>;
}

export interface BlobMeta {
  key: string;
  size: number;
  contentType: string;
  uploadedAt: string;
  metadata: Record<string, string>;
}

export interface BlobDriver {
  put(key: string, data: Uint8Array, meta: { contentType: string; metadata: Record<string, string> }): Promise<BlobMeta>;
  get(key: string): Promise<{ data: Uint8Array; meta: BlobMeta } | null>;
  head(key: string): Promise<BlobMeta | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string | null }): Promise<{ items: BlobMeta[]; cursor: string | null }>;
}

export interface QueueMessage {
  queue: string;
  body: unknown;
}

export interface QueueDriver {
  send(message: QueueMessage, options?: { delaySeconds?: number }): Promise<void>;
}

export interface RealtimeDriver {
  publish(room: string, data: unknown): Promise<void>;
  members(room: string): Promise<Array<{ id: string; identity: Record<string, unknown> }>>;
}

export interface Platform {
  /** Adapter name, for logs and diagnostics ("node", "cloudflare", ...). */
  name: string;
  db: DbDriver;
  kv: KvDriver;
  blob: BlobDriver;
  queue: QueueDriver;
  env: Record<string, string | undefined>;
  /** Keep work alive after the response is sent, where the platform supports it. */
  waitUntil(promise: Promise<unknown>): void;
  /** Realtime rooms, when the app configures them. */
  realtime?: RealtimeDriver;
  /** The platform compresses responses itself (e.g. at the edge), so Compress is skipped. */
  edgeCompression?: boolean;
}

let current: Platform | null = null;

export function setPlatform(platform: Platform | null): void {
  current = platform;
}

export function getPlatform(): Platform {
  if (!current) {
    throw new Error(
      "[plinth] No platform is active. Server primitives can only be used inside server code " +
        "(server/index.ts) while it runs under the Vite dev server or a Plinth adapter.",
    );
  }
  return current;
}

export function hasPlatform(): boolean {
  return current !== null;
}
