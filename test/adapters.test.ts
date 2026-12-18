import { Miniflare } from "miniflare";
import { createNodePlatform } from "../src/adapters/node/platform.js";
import { createCloudflarePlatform } from "../src/adapters/cloudflare/platform.js";
import { runConformance } from "./conformance.js";
import { setLogSink } from "../src/primitives/log.js";

setLogSink(() => {});
import type { ServerApp } from "../src/index.js";
import type { NodePlatform } from "../src/adapters/node/platform.js";

async function drainNode(platform: NodePlatform, app: ServerApp) {
  for (let i = 0; i < 50 && platform.queue.pending() > 0; i++) {
    if ((await platform.queue.drain(app, platform)) === 0) break;
  }
}
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

runConformance("node (in-memory)", async () => {
  const platform = createNodePlatform({ dir: ":memory:", env: {} });
  return { platform, deliverAll: (app) => drainNode(platform, app), teardown: async () => platform.close() };
});

runConformance("node (on-disk)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plinth-"));
  const platform = createNodePlatform({ dir, env: {} });
  return {
    platform,
    deliverAll: (app) => drainNode(platform, app),
    teardown: async () => {
      platform.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

runConformance("cloudflare (D1, KV, R2, Queues via Miniflare)", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: ["PLINTH_DB"],
    kvNamespaces: ["PLINTH_KV"],
    r2Buckets: ["PLINTH_BLOB"],
  });
  await mf.ready;
  const sent: unknown[] = [];
  const delays: number[] = [];
  const env: Record<string, unknown> = {
    PLINTH_DB: await mf.getD1Database("PLINTH_DB"),
    PLINTH_KV: await mf.getKVNamespace("PLINTH_KV"),
    PLINTH_BLOB: await mf.getR2Bucket("PLINTH_BLOB"),
    // The producer side is a plain send(); record what the adapter hands it.
    PLINTH_QUEUE: {
      send: async (m: unknown, o?: { delaySeconds?: number }) => {
        sent.push(m);
        delays.push(o?.delaySeconds ?? 0);
      },
    },
    SOME_VAR: "x",
  };
  const platform = createCloudflarePlatform(env, { waitUntil: () => {} });
  let delivered = 0;
  return {
    platform,
    sentMessages: () => sent,
    // Stand-in for the Cloudflare Queues consumer: hand each envelope to the app, as worker.queue() does.
    async deliverAll(app: ServerApp) {
      while (delivered < sent.length) {
        const i = delivered++;
        if (delays[i]! > 0) continue; // delayed (timer) messages would arrive later on Cloudflare
        const m = sent[i] as { queue: string; body: unknown };
        await app.runQueue(m.queue, m.body, 1, platform);
      }
    },
    teardown: () => mf.dispose(),
  };
});
