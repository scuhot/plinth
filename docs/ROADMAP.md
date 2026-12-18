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

## 0.4 (done): agent and integration primitives

| Primitive | Implementation (every adapter unless noted) |
| --- | --- |
| Workspace | File tree on Blob, index in the Database |
| Shell | Virtual shell over a Workspace; `shell.host()` with an allowlist on Node and Bun |
| Sandbox | QuickJS in WebAssembly, fresh instance per run, time and memory limits |
| Browser | Chrome DevTools Protocol over WebSocket to any CDP endpoint |
| Content / Source | HTML to Markdown; FTS5 full-text search |
| Choices | List / question parsing; classification through the AI gateway |
| UI | Validated JSON blocks, safe HTML renderer, browser client, server actions |
| Forge | OAuth sign-in for GitHub, GitLab, Gitea / Forgejo, Bitbucket; encrypted tokens |

Possible later: remote sandbox drivers (containers, Python), the Cloudflare Browser
Rendering binding, vector search for Sources.

## 0.5 (done): application primitives

| Primitive | Implementation (every adapter) |
| --- | --- |
| Email | Resend, Postmark, SendGrid, Mailgun, SES over HTTP; local outbox; queued with retries |
| Channels | Slack, Discord, Telegram, Teams, signed webhook, email, in-app inbox |
| Forms | Validation, honeypot, rate limit, Turnstile, storage, notifications |
| Comments | Threads anchored to pages and selections; drop-in widget; live over Realtime |
| Sync | Versioned documents per scope, conflict rules, offline browser store |
| Device | Per-browser state in KV behind an HttpOnly cookie, local-first client |
| i18n | ICU message subset with Intl plurals and formats, locale negotiation, client bundles |

All seven phases of the project brief are now implemented.

## Next

- A real deployment of the example app to each platform, and fixes from it.
- Publish to npm as `plinthjs`.
- Deno and Netlify adapters; hosted pub/sub for live updates on Vercel and AWS.
