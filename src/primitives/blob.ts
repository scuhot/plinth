import { getPlatform, type BlobMeta } from "../runtime/platform.js";

export type BlobInput = string | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>;

export interface StoredBlob extends BlobMeta {
  bytes(): Uint8Array;
  text(): string;
  json<T = unknown>(): T;
  /** A Response that serves the object with its content type, ready to return from a route. */
  toResponse(init?: ResponseInit): Response;
}

async function toBytes(data: BlobInput): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array(await new Response(data as ReadableStream<Uint8Array>).arrayBuffer());
}

function guessType(data: BlobInput): string {
  if (typeof data === "string") return "text/plain; charset=utf-8";
  if (typeof Blob !== "undefined" && data instanceof Blob && data.type) return data.type;
  return "application/octet-stream";
}

function assertKey(key: string): void {
  if (!key || key.startsWith("/") || key.split("/").some((part) => part === ".." || part === ".")) {
    throw new TypeError(`[plinth] Invalid blob key: ${JSON.stringify(key)}`);
  }
}

/** File and large-object storage. Node: local directory. Cloudflare: R2. */
export const blob = {
  async put(
    key: string,
    data: BlobInput,
    options: { contentType?: string; metadata?: Record<string, string> } = {},
  ): Promise<BlobMeta> {
    assertKey(key);
    const bytes = await toBytes(data);
    return getPlatform().blob.put(key, bytes, {
      contentType: options.contentType ?? guessType(data),
      metadata: options.metadata ?? {},
    });
  },
  async get(key: string): Promise<StoredBlob | null> {
    assertKey(key);
    const found = await getPlatform().blob.get(key);
    if (!found) return null;
    const { data, meta } = found;
    return {
      ...meta,
      bytes: () => data,
      text: () => new TextDecoder().decode(data),
      json: <T>() => JSON.parse(new TextDecoder().decode(data)) as T,
      toResponse: (init: ResponseInit = {}) => {
        const headers = new Headers(init.headers);
        if (!headers.has("content-type")) headers.set("content-type", meta.contentType);
        headers.set("content-length", String(meta.size));
        return new Response(data as BodyInit, { ...init, headers });
      },
    };
  },
  async head(key: string): Promise<BlobMeta | null> {
    assertKey(key);
    return getPlatform().blob.head(key);
  },
  async delete(key: string): Promise<void> {
    assertKey(key);
    await getPlatform().blob.delete(key);
  },
  async list(options: { prefix?: string; limit?: number; cursor?: string | null } = {}) {
    return getPlatform().blob.list(options);
  },
};
