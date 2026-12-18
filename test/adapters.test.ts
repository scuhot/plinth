import { Miniflare } from "miniflare";
import { createNodePlatform } from "../src/adapters/node/platform.js";
import { createCloudflarePlatform } from "../src/adapters/cloudflare/platform.js";
import { runConformance } from "./conformance.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

runConformance("node (in-memory)", async () => {
  const platform = createNodePlatform({ dir: ":memory:", env: {} });
  return { platform, teardown: async () => platform.close() };
});

runConformance("node (on-disk)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plinth-"));
  const platform = createNodePlatform({ dir, env: {} });
  return {
    platform,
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
  const env: Record<string, unknown> = {
    PLINTH_DB: await mf.getD1Database("PLINTH_DB"),
    PLINTH_KV: await mf.getKVNamespace("PLINTH_KV"),
    PLINTH_BLOB: await mf.getR2Bucket("PLINTH_BLOB"),
    // The producer side is a plain send(); record what the adapter hands it.
    PLINTH_QUEUE: { send: async (m: unknown) => void sent.push(m) },
    SOME_VAR: "x",
  };
  const platform = createCloudflarePlatform(env, { waitUntil: () => {} });
  return { platform, sentMessages: () => sent, teardown: () => mf.dispose() };
});
