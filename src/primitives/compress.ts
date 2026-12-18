/**
 * Response compression. Gzip for compressible responses above a size threshold
 * when the client accepts it. Skipped on platforms that compress at the edge
 * (Cloudflare), where doing it in the Worker would only cost CPU.
 */

export interface CompressConfig {
  /** Minimum body size in bytes, when the size is known. Default 1024. */
  threshold?: number;
}

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|ld\+json|manifest\+json|x-ndjson)|image\/svg\+xml)/i;

export function isCompressible(contentType: string | null): boolean {
  if (!contentType) return false;
  if (/text\/event-stream/i.test(contentType)) return false;
  return COMPRESSIBLE.test(contentType);
}

export function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding") ?? "";
  return header.split(",").some((part) => {
    const [enc, ...params] = part.trim().split(";");
    if (enc !== "gzip" && enc !== "*") return false;
    const q = params.find((p) => p.trim().startsWith("q="));
    return !q || Number(q.trim().slice(2)) > 0;
  });
}

export function compressResponse(request: Request, response: Response, config: CompressConfig = {}): Response {
  if (!response.body || request.method === "HEAD") return response;
  if (response.status < 200 || response.status === 204 || response.status === 206 || response.status === 304) return response;
  if (response.headers.has("content-encoding") || !acceptsGzip(request)) return response;
  if (!isCompressible(response.headers.get("content-type"))) return response;
  if (/no-transform/i.test(response.headers.get("cache-control") ?? "")) return response;
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) < (config.threshold ?? 1024)) return response;
  const headers = new Headers(response.headers);
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (!/accept-encoding/i.test(vary)) headers.set("vary", `${vary}, Accept-Encoding`);
  return new Response(response.body.pipeThrough(new CompressionStream("gzip") as any), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
