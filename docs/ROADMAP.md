# Roadmap

The full set of primitives from the project brief, by phase.

## 0.1 (done)

Database, KV, Blob, Queue, Schedule, Env, Logs, Rate Limit, Auth, AI Gateway,
MCP Server, Webhooks. Adapters: Node, Cloudflare.

## 0.2 (done)

| Primitive | Node | Cloudflare |
| --- | --- | --- |
| Workflow | Step journal in SQLite, resumed through the queue | Step journal in D1, resumed through Cloudflare Queues |
| Daemon | In-process timer | Durable Object alarms |
| Realtime | WebSocket server (`ws`) | Durable Objects with WebSocket Hibernation |
| Compress | gzip | At the edge |

Workflows use one portable engine rather than Cloudflare Workflows, so instances,
retries and events behave the same on every adapter and can move between them.
A native Cloudflare Workflows backend may be offered later as an option.

## 0.3 (done)

- **Bun**: the Node bundle runs on Bun through `node:sqlite`.
- **Vercel**: Build Output API v3, libSQL/Turso, S3-compatible blob, QStash, Vercel Cron.
- **AWS Lambda**: Function URL, libSQL/Turso, S3, SQS, EventBridge, generated SAM template.
- Fetch-based drivers (`plinthjs/drivers`) shared by serverless adapters.
- Build-time capability check: an unsupported primitive fails the build with a clear message.

## Later adapters

- **Deno / Deno Deploy**: Deno KV, native SQLite.
- **Netlify**: Functions + Blobs + Scheduled Functions.
- Realtime on serverless targets through a hosted pub/sub (for example Ably or Pusher) as an optional driver.

## 0.4: agent and integration primitives

Sandbox, Shell, Browser, Content/Source, Choices, Workspace, UI, Forge.

## 0.5: application primitives

Channels, Email, Forms, Comments, Sync, Device, i18n.
