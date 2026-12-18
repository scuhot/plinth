export { createNodePlatform, startBackground, sqliteDb } from "./platform.js";
export type { NodePlatform, NodePlatformOptions, NodeQueue } from "./platform.js";
export { serve } from "./server.js";
export type { ServeOptions } from "./server.js";
export { toWebRequest, sendWebResponse } from "./http.js";

/** Capability matrix for this adapter. */
export const capabilities = {
  db: "SQLite (node:sqlite)",
  kv: "SQLite table, TTL supported",
  blob: "Local filesystem",
  queue: "Durable SQLite queue, retries with exponential backoff, dead-letter table",
  schedule: "In-process cron (UTC), one tick per minute",
  env: "process.env and .env",
} as const;
