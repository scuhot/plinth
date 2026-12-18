/// <reference types="@cloudflare/workers-types" />
import type { ServerApp } from "../../runtime/app.js";
import type { Platform } from "../../runtime/platform.js";
import { retryDelaySeconds } from "../../primitives/queue.js";
import { log } from "../../primitives/log.js";
import { createCloudflarePlatform, type CloudflareBindingNames } from "./platform.js";
import { createDurableClasses, durableRealtimeDriver, REALTIME_BINDING, DAEMON_BINDING } from "./durable.js";

export { createCloudflarePlatform, d1Db, workersKv, r2Blob, cfQueue, DEFAULT_BINDINGS } from "./platform.js";
export type { CloudflareBindingNames } from "./platform.js";
export { createDurableClasses, REALTIME_BINDING, DAEMON_BINDING, ROOM_CLASS, DAEMON_CLASS } from "./durable.js";

export const capabilities = {
  db: "D1",
  kv: "Workers KV (eventually consistent, TTL >= 60s)",
  blob: "R2",
  queue: "Cloudflare Queues (one queue carries every named queue), retries with backoff",
  schedule: "Cron Triggers",
  env: "Worker vars and secrets",
  workflow: "Journal in D1, resumed through Cloudflare Queues",
  daemon: "Durable Object alarms (one object per daemon)",
  realtime: "Durable Objects with WebSocket Hibernation (one object per room)",
  compress: "At the edge (Plinth skips it)",
} as const;

interface QueueEnvelope {
  queue: string;
  body: unknown;
}

/**
 * Builds the Worker (fetch, queue and scheduled handlers) and the Durable Object
 * classes for a Plinth app. The generated entry exports `handlers` as default and
 * the classes by name.
 */
export function createWorker(app: ServerApp, options: { bindings?: CloudflareBindingNames; assetsBinding?: string } = {}) {
  const assets = options.assetsBinding ?? "ASSETS";
  const classes = createDurableClasses(app, options.bindings);
  let daemonsEnsured = false;

  const platformFor = (env: Record<string, unknown>, ctx: ExecutionContext): Platform => {
    const platform = createCloudflarePlatform(env, ctx, options.bindings);
    platform.edgeCompression = true;
    if (env[REALTIME_BINDING]) platform.realtime = durableRealtimeDriver(env);
    // Make sure every daemon's alarm loop is running (once per isolate; cheap and idempotent).
    if (!daemonsEnsured && app.daemons.length && env[DAEMON_BINDING]) {
      daemonsEnsured = true;
      const ns = env[DAEMON_BINDING] as DurableObjectNamespace;
      ctx.waitUntil(
        Promise.all(
          app.daemons.map((d) =>
            ns.get(ns.idFromName(d.name)).fetch(`https://plinth.daemon/ensure?name=${encodeURIComponent(d.name)}`),
          ),
        ).catch((err) => {
          daemonsEnsured = false;
          log.error("could not start daemons", { error: err });
        }),
      );
    }
    return platform;
  };

  const handlers = {
    async fetch(request: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
      const platform = platformFor(env, ctx);
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const room = app.matchRealtime(new URL(request.url).pathname);
        if (room) {
          const identity = await app.authorizeRealtime(request, room, platform);
          if (!identity) return new Response("Forbidden", { status: 403 });
          const ns = env[REALTIME_BINDING] as DurableObjectNamespace;
          const headers = new Headers(request.headers);
          headers.set("x-plinth-room", room);
          headers.set("x-plinth-identity", JSON.stringify(identity));
          return ns.get(ns.idFromName(room)).fetch(new Request(request.url, { headers }) as any) as unknown as Response;
        }
      }
      const response = await app.fetch(request, platform);
      if (response) return response;
      const assetFetcher = env[assets] as Fetcher | undefined;
      if (assetFetcher) return assetFetcher.fetch(request as any) as unknown as Response;
      return Response.json({ error: "not_found" }, { status: 404 });
    },

    async queue(batch: MessageBatch<QueueEnvelope>, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
      const platform = platformFor(env, ctx);
      for (const msg of batch.messages) {
        const { queue, body } = msg.body ?? ({} as QueueEnvelope);
        try {
          await app.runQueue(queue, body, msg.attempts, platform);
          msg.ack();
        } catch (err) {
          if (msg.attempts > app.maxRetries(queue)) {
            log.error("queue message failed permanently", { queue, attempts: msg.attempts, error: err });
            msg.ack();
          } else {
            log.warn("queue message failed, retrying", { queue, attempt: msg.attempts, error: err });
            msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
          }
        }
      }
    },

    async scheduled(controller: ScheduledController, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
      const platform = platformFor(env, ctx);
      await app.runSchedules(platform, { cron: controller.cron, when: new Date(controller.scheduledTime) });
    },
  };

  return { ...handlers, handlers, ...classes };
}
