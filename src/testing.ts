import type { ServerApp } from "./runtime/app.js";
import { createNodePlatform, type NodePlatform } from "./adapters/node/platform.js";
import { resetMigrationState } from "./primitives/db.js";

export interface TestClient {
  platform: NodePlatform;
  /** Send a request to the app. Paths are resolved against http://test.local. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /**
   * Deliver queued messages that are due, repeating until none are left. Pass
   * `ignoreDelay: true` to also deliver delayed messages (retries, workflow sleeps) now;
   * to test time-based behavior instead, move the clock (e.g. vi.setSystemTime) and drain again.
   */
  drainQueues(options?: { ignoreDelay?: boolean }): Promise<void>;
  /** Run a schedule by name. */
  runSchedule(name: string): Promise<void>;
  close(): void;
}

/**
 * In-memory test harness: a fresh SQLite database, KV and blob store per call,
 * so app tests run fast and isolated with no external services.
 */
export function createTestClient(app: ServerApp, env: Record<string, string | undefined> = {}): TestClient {
  resetMigrationState();
  const platform = createNodePlatform({ dir: ":memory:", env });
  return {
    platform,
    async fetch(path, init) {
      const res = await app.fetch(new Request(new URL(path, "http://test.local"), init), platform);
      return res ?? Response.json({ error: "not_found" }, { status: 404 });
    },
    async drainQueues(options = {}) {
      for (let i = 0; i < 100 && platform.queue.pending() > 0; i++) {
        const delivered = await platform.queue.drain(app, platform, { ignoreDelay: options.ignoreDelay ?? false });
        if (delivered === 0) break;
      }
    },
    async runSchedule(name) {
      const ran = await app.runSchedules(platform, { name });
      if (!ran.includes(name)) throw new Error(`Schedule "${name}" did not run`);
    },
    close() {
      platform.close();
      resetMigrationState();
    },
  };
}
