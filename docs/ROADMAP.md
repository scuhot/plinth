# Roadmap

The full set of primitives from the project brief, by phase.

## 0.1 (this release)

Database, KV, Blob, Queue, Schedule, Env, Logs, Rate Limit, Auth, AI Gateway,
MCP Server, Webhooks. Adapters: Node, Cloudflare.

## 0.2: durable execution and long-lived work

These need a per-platform degradation policy, because platforms differ most here.

| Primitive | Node | Cloudflare | Notes |
| --- | --- | --- | --- |
| Workflow | SQLite step journal | Cloudflare Workflows | Durable steps, sleeps, retries |
| Daemon | Long-running process | Durable Object with alarms | Persistent connections |
| Realtime | WebSocket server | Durable Object WebSockets (hibernation) | Rooms, presence |
| Compress | gzip/br middleware | Automatic at the edge | Mostly a no-op on Cloudflare |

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
