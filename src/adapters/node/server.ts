import { createServer, type Server } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import type { ServerApp } from "../../runtime/app.js";
import { createNodePlatform, startBackground, type NodePlatform } from "./platform.js";
import { toWebRequest, sendWebResponse } from "./http.js";
import { log } from "../../primitives/log.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export interface ServeOptions {
  app: ServerApp;
  /** Directory of built client assets. */
  clientDir: string;
  port?: number;
  host?: string;
  /** State directory. Default PLINTH_DATA_DIR or ".plinth". */
  dataDir?: string;
  /** Serve index.html for unknown GET paths (single-page apps). Default true. */
  spaFallback?: boolean;
}

function staticFile(clientDir: string, pathname: string): string | null {
  const root = resolve(clientDir);
  const target = resolve(join(root, normalize(decodeURIComponent(pathname))));
  if (!target.startsWith(root)) return null;
  if (existsSync(target) && statSync(target).isFile()) return target;
  const index = join(target, "index.html");
  if (existsSync(index)) return index;
  return null;
}

/** Production HTTP server: server routes first, then static assets, then SPA fallback. */
export function serve(options: ServeOptions): { server: Server; platform: NodePlatform; close(): Promise<void> } {
  const platform = createNodePlatform({ dir: options.dataDir ?? process.env.PLINTH_DATA_DIR ?? ".plinth" });
  const stop = startBackground(platform, () => options.app);
  const spa = options.spaFallback ?? true;

  const server = createServer(async (req, res) => {
    try {
      const request = toWebRequest(req);
      const response = await options.app.fetch(request, platform);
      if (response) return await sendWebResponse(res, response);

      if (req.method === "GET" || req.method === "HEAD") {
        const pathname = new URL(request.url).pathname;
        let file = staticFile(options.clientDir, pathname);
        if (!file && spa && !extname(pathname)) file = staticFile(options.clientDir, "/index.html");
        if (file) {
          res.statusCode = 200;
          res.setHeader("content-type", MIME[extname(file)] ?? "application/octet-stream");
          if (pathname.startsWith("/assets/")) res.setHeader("cache-control", "public, max-age=31536000, immutable");
          if (req.method === "HEAD") return res.end();
          createReadStream(file).pipe(res);
          return;
        }
      }
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (err) {
      log.error("request failed", { error: err });
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  });

  const port = options.port ?? Number(process.env.PORT ?? 3000);
  const host = options.host ?? process.env.HOST ?? "0.0.0.0";
  server.listen(port, host, () => log.info("plinth server listening", { url: `http://${host}:${port}`, adapter: "node" }));

  const close = async () => {
    stop();
    await new Promise<void>((r) => server.close(() => r()));
    platform.close();
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => void close().then(() => process.exit(0)));
  }
  return { server, platform, close };
}
