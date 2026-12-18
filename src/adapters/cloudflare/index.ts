/// <reference types="@cloudflare/workers-types" />
import type { ServerApp } from "../../runtime/app.js";
import { retryDelaySeconds } from "../../primitives/queue.js";
import { log } from "../../primitives/log.js";
import { createCloudflarePlatform, type CloudflareBindingNames } from "./platform.js";

export { createCloudflarePlatform, d1Db, workersKv, r2Blob, cfQueue, DEFAULT_BINDINGS } from "./platform.js";
export type { CloudflareBindingNames } from "./platform.js";

export const capabilities = {
  db: "D1",
  kv: "Workers KV (eventually consistent, TTL >= 60s)",
  blob: "R2",
  queue: "Cloudflare Queues (one queue carries every named queue), retries with backoff",
  schedule: "Cron Triggers",
  env: "Worker vars and secrets",
} as const;

interface QueueEnvelope {
  queue: string;
  body: unknown;
}

/** Builds the Worker module (fetch, queue and scheduled handlers) for a Plinth app. */
export function createWorker(app: ServerApp, options: { bindings?: CloudflareBindingNames; assetsBinding?: string } = {}) {
  const assets = options.assetsBinding ?? "ASSETS";
  return {
    async fetch(request: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
      const platform = createCloudflarePlatform(env, ctx, options.bindings);
      const response = await app.fetch(request, platform);
      if (response) return response;
      const assetFetcher = env[assets] as Fetcher | undefined;
      if (assetFetcher) return assetFetcher.fetch(request as any) as unknown as Response;
      return Response.json({ error: "not_found" }, { status: 404 });
    },

    async queue(batch: MessageBatch<QueueEnvelope>, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
      const platform = createCloudflarePlatform(env, ctx, options.bindings);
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
      const platform = createCloudflarePlatform(env, ctx, options.bindings);
      await app.runSchedules(platform, { cron: controller.cron, when: new Date(controller.scheduledTime) });
    },
  };
}
