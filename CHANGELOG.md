# Changelog

## 0.2.0

- **Workflow**: durable workflows with journaled steps (`step.do`), retries with
  backoff, durable sleeps (`step.sleep`, `step.sleepUntil`) and events
  (`step.waitForEvent` + `workflow(name).sendEvent`). One portable engine on the
  Database and Queue drivers.
- **Daemon**: long-lived loops with sub-minute ticks and persisted state. Node timer;
  Durable Object alarms on Cloudflare.
- **Realtime**: WebSocket rooms with presence, `authorize`, `onMessage`, and
  `realtime.publish/members` from server code. `ws` on Node; Durable Objects with
  WebSocket Hibernation on Cloudflare.
- **Compress**: gzip for compressible responses (and static files on Node); skipped
  on Cloudflare, which compresses at the edge.
- The generated `wrangler.json` now declares the `PlinthRoom` and `PlinthDaemon`
  Durable Objects.
- `createTestClient().drainQueues()` now honors delays by default; pass
  `{ ignoreDelay: true }` for the previous behavior.
- Router responses for plain values now carry `content-length`.
- `startBackground()` returns an async stop function that waits for in-flight work.

## 0.1.0

First release: Database, KV, Blob, Queue, Schedule, Env, Logs, Rate Limit, Auth,
AI Gateway, MCP Server and Webhooks, with Node and Cloudflare adapters and the
Vite plugin.
