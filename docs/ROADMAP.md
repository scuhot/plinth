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

## 0.3: more adapters

- **Vercel**: Functions + Vercel Queues/Cron; database and KV through Turso/libSQL or Upstash.
- **AWS**: Lambda + SQS + EventBridge Scheduler + S3; database through libSQL or Aurora (SQLite dialect needs a translation layer).
- **Bun / Deno**: reuse the Node drivers with native SQLite.

Each adapter declares a capability matrix; using a primitive the target cannot
support fails at build time with a clear message instead of at runtime.

## 0.4: agent and integration primitives

Sandbox, Shell, Browser, Content/Source, Choices, Workspace, UI, Forge.

## 0.5: application primitives

Channels, Email, Forms, Comments, Sync, Device, i18n.
