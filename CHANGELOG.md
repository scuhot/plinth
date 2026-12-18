# Changelog

## 0.3.0

- **Adapters**: Bun (the Node bundle on Bun), Vercel (Build Output API v3) and AWS
  Lambda (Function URL, SQS, EventBridge, generated SAM template).
- **Drivers** (`plinthjs/drivers`): libSQL / Turso over HTTP, KV stored in the
  database, S3-compatible blob storage with SigV4, Amazon SQS and Upstash QStash
  queues with Plinth-managed retries and long delays.
- **Build-time capability check**: building an app for an adapter that cannot run
  one of its primitives (realtime or daemons on Vercel / AWS) fails with a clear
  message; frequent crons on Vercel produce a warning.
- The conformance suite now also runs against a libSQL server, an S3/SQS-compatible
  server and the QStash dev server (CI starts them as services).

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
