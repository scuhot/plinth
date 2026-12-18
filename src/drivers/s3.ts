import type { BlobDriver, BlobMeta } from "../runtime/platform.js";
import { signRequest, uriEncode, type AwsCredentials } from "./sigv4.js";

/**
 * Blob driver for any S3-compatible object store: AWS S3, Cloudflare R2's S3 API,
 * MinIO, Backblaze B2, Tigris ... Path-style addressing, SigV4 via WebCrypto.
 */

export interface S3Options {
  bucket: string;
  /** Endpoint without the bucket, e.g. https://s3.us-east-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com */
  endpoint: string;
  region: string;
  credentials: AwsCredentials | (() => AwsCredentials);
  /** Prefix for every key (lets several apps share a bucket). */
  prefix?: string;
  fetch?: typeof fetch;
}

const META_PREFIX = "x-amz-meta-";
const UPLOADED_META = "plinth-uploaded-at";

export function s3Blob(options: S3Options): BlobDriver {
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const base = options.endpoint.replace(/\/$/, "");
  const prefix = options.prefix ?? "";
  const creds = () => (typeof options.credentials === "function" ? options.credentials() : options.credentials);
  const objectUrl = (key: string) => new URL(`${base}/${uriEncode(options.bucket)}/${uriEncode(prefix + key, true)}`);

  async function send(method: string, url: URL, headers: Record<string, string> = {}, body?: Uint8Array) {
    const signed = await signRequest({
      method,
      url,
      headers,
      body,
      region: options.region,
      service: "s3",
      credentials: creds(),
      includeContentSha: true,
    });
    return doFetch(url, { method, headers: signed, body: body as BodyInit | undefined });
  }

  function metaFrom(key: string, headers: Headers): BlobMeta {
    const metadata: Record<string, string> = {};
    let uploadedAt = headers.get("last-modified") ? new Date(headers.get("last-modified")!).toISOString() : "";
    headers.forEach((v, k) => {
      if (!k.startsWith(META_PREFIX)) return;
      const name = k.slice(META_PREFIX.length);
      if (name === UPLOADED_META) uploadedAt = v;
      else metadata[name] = decodeURIComponent(v);
    });
    return {
      key,
      size: Number(headers.get("content-length") ?? 0),
      contentType: headers.get("content-type") ?? "application/octet-stream",
      uploadedAt,
      metadata,
    };
  }

  async function check(res: Response, what: string) {
    if (!res.ok) throw new Error(`[plinth] S3 ${what} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }

  return {
    async put(key, data, meta) {
      const uploadedAt = new Date().toISOString();
      const headers: Record<string, string> = {
        "content-type": meta.contentType,
        "content-length": String(data.byteLength),
        [META_PREFIX + UPLOADED_META]: uploadedAt,
      };
      // S3 lowercases metadata names; values are URI-encoded so any text survives.
      for (const [k, v] of Object.entries(meta.metadata)) headers[META_PREFIX + k.toLowerCase()] = encodeURIComponent(v);
      const res = await send("PUT", objectUrl(key), headers, data);
      await check(res, "put");
      return { key, size: data.byteLength, contentType: meta.contentType, uploadedAt, metadata: { ...meta.metadata } };
    },
    async get(key) {
      const res = await send("GET", objectUrl(key));
      if (res.status === 404) return null;
      await check(res, "get");
      const data = new Uint8Array(await res.arrayBuffer());
      const meta = metaFrom(key, res.headers);
      meta.size = data.byteLength;
      return { data, meta };
    },
    async head(key) {
      const res = await send("HEAD", objectUrl(key));
      if (res.status === 404) return null;
      await check(res, "head");
      return metaFrom(key, res.headers);
    },
    async delete(key) {
      const res = await send("DELETE", objectUrl(key));
      if (res.status !== 404) await check(res, "delete");
    },
    async list(opts = {}) {
      const url = new URL(`${base}/${uriEncode(options.bucket)}`);
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix + (opts.prefix ?? ""));
      url.searchParams.set("max-keys", String(Math.min(opts.limit ?? 1000, 1000)));
      if (opts.cursor) url.searchParams.set("continuation-token", opts.cursor);
      const res = await send("GET", url);
      await check(res, "list");
      const xml = await res.text();
      const tag = (block: string, name: string) =>
        block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "";
      const unescape = (s: string) =>
        s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
      const items: BlobMeta[] = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => {
        const block = m[1]!;
        return {
          key: unescape(tag(block, "Key")).slice(prefix.length),
          size: Number(tag(block, "Size")),
          // ListObjectsV2 does not return content types or custom metadata; use head() for those.
          contentType: "application/octet-stream",
          uploadedAt: new Date(tag(block, "LastModified")).toISOString(),
          metadata: {},
        };
      });
      const truncated = tag(xml, "IsTruncated") === "true";
      return { items, cursor: truncated ? unescape(tag(xml, "NextContinuationToken")) : null };
    },
  };
}
