import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerApp } from "../../runtime/app.js";
import type { Platform } from "../../runtime/platform.js";
import { toWebRequest, sendWebResponse } from "../node/http.js";
import { envBlob, envDb, envKv } from "../services.js";
import { qstashQueue, deliverEnvelope, verifyQstashSignature, QSTASH_MAX_DELAY, type Envelope } from "../../drivers/push-queue.js";
import { log } from "../../primitives/log.js";

/**
 * Vercel adapter (Build Output API v3, Node.js runtime).
 *
 *   Database: libSQL / Turso        KV: in the database       Blob: any S3-compatible store
 *   Queue: Upstash QStash (pushes to /__plinth/queue)         Schedule: Vercel Cron (/__plinth/cron)
 *   Realtime and Daemon: not supported (no WebSockets or long-lived processes)
 */

export const capabilities = {
  db: "libSQL / Turso over HTTP",
  kv: "Table in the database",
  blob: "S3-compatible object storage",
  queue: "Upstash QStash",
  schedule: "Vercel Cron Jobs",
  env: "Project environment variables",
  workflow: "Journal in the database, resumed through QStash",
  compress: "At the edge",
  realtime: null,
  daemon: null,
} as const;

export const QUEUE_PATH = "/__plinth/queue";
export const CRON_PATH = "/__plinth/cron";

type Env = Record<string, string | undefined>;

function publicUrl(env: Env): string {
  if (env.PLINTH_PUBLIC_URL) return env.PLINTH_PUBLIC_URL.replace(/\/$/, "");
  const host = env.VERCEL_PROJECT_PRODUCTION_URL ?? env.VERCEL_URL;
  if (!host) throw new Error("[plinth] Set PLINTH_PUBLIC_URL so QStash knows where to deliver queue messages.");
  return `https://${host}`;
}

export function createVercelPlatform(env: Env = process.env as Env) {
  const db = envDb(env);
  const queue = qstashQueue({
    get token() {
      const t = env.QSTASH_TOKEN;
      if (!t) throw new Error("[plinth] Queue is not configured: set QSTASH_TOKEN.");
      return t;
    },
    get destination() {
      return publicUrl(env) + QUEUE_PATH;
    },
    baseUrl: env.QSTASH_URL,
  } as any);
  const pending: Promise<unknown>[] = [];
  const platform: Platform & { pending: Promise<unknown>[]; queue: typeof queue } = {
    name: "vercel",
    db,
    kv: envKv(db),
    blob: envBlob(env),
    queue,
    env,
    edgeCompression: true,
    pending,
    waitUntil(promise) {
      const ctx = (globalThis as any)[Symbol.for("@vercel/request-context")]?.get?.();
      const p = promise.catch((err) => log.error("waitUntil task failed", { error: err }));
      if (ctx?.waitUntil) ctx.waitUntil(p);
      else pending.push(p);
    },
  };
  return platform;
}

/** The Node.js function handler written to .vercel/output/functions/__plinth.func. */
export function createVercelHandler(app: ServerApp, options: { indexHtml?: string } = {}) {
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const env = process.env as Env;
    const platform = createVercelPlatform(env);
    const request = toWebRequest(req);
    const url = new URL(request.url);
    let response: Response;
    try {
      if (url.pathname === QUEUE_PATH && request.method === "POST") {
        const body = await request.text();
        const ok = await verifyQstashSignature(
          request.headers.get("upstash-signature"),
          body,
          { current: env.QSTASH_CURRENT_SIGNING_KEY, next: env.QSTASH_NEXT_SIGNING_KEY },
        );
        if (!ok) {
          response = new Response("invalid signature", { status: 401 });
        } else {
          app.activate(platform);
          await deliverEnvelope(app, platform, JSON.parse(body) as Envelope, platform.queue.raw, QSTASH_MAX_DELAY);
          response = new Response(null, { status: 204 });
        }
      } else if (url.pathname === CRON_PATH) {
        const secret = env.CRON_SECRET;
        if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
          response = new Response("unauthorized", { status: 401 });
        } else {
          const ran = await app.runSchedules(platform, { cron: url.searchParams.get("schedule") ?? "" });
          response = Response.json({ ran });
        }
      } else {
        response =
          (await app.fetch(request, platform)) ??
          (options.indexHtml && request.method === "GET" && !/\.[a-z0-9]+$/i.test(url.pathname)
            ? new Response(options.indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
            : Response.json({ error: "not_found" }, { status: 404 }));
      }
    } catch (err) {
      log.error("vercel handler failed", { error: err });
      response = Response.json({ error: "internal_error" }, { status: 500 });
    }
    // Without Vercel's request context, finish background work before the function freezes.
    if (platform.pending.length) await Promise.allSettled(platform.pending);
    await sendWebResponse(res, response);
  };
}
