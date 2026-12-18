# Changelog

## 0.5.0

- **Email**: `email.send` (queued, retried) and `email.sendNow` through Resend,
  Postmark, SendGrid, Mailgun or Amazon SES over HTTP, with templates, a derived text
  part, delivery records, and a local outbox when no provider is configured.
- **Channels**: named destinations (Slack, Discord, Telegram, Microsoft Teams, signed
  webhooks, email) delivered through the queue, plus an in-app `inbox` per recipient
  with read state and live updates over Realtime.
- **Forms**: `/__plinth/forms/:name` for HTML and JSON posts with validation, a
  honeypot, per-IP rate limits, optional Turnstile, origin checks, storage and
  notifications.
- **Comments**: page comments with threads, anchors, resolve and authorship rules,
  live over Realtime, and a drop-in widget (`plinthjs/comments/client`).
- **Sync**: offline-first collections with per-scope versions and conflict rules
  (`server-wins`, `client-wins`, `merge`, custom), and a browser store
  (`plinthjs/sync/client`).
- **Device**: per-browser state behind an HttpOnly cookie, readable from server code,
  with a local-first client (`plinthjs/device/client`).
- **i18n**: ICU message subset (plural, selectordinal, select, number, date),
  locale negotiation, `i18n.from(request)`, client bundles at `/__plinth/i18n/:locale`,
  and `plinthjs/i18n` for the browser.

## 0.4.0

- **Workspace**: persistent file trees (`workspace(id)`) on Blob + Database, with
  listing, globbing, copy, move and path-escape protection.
- **Shell**: a virtual shell over a Workspace (pipes, redirects, globs, 26 commands)
  that runs everywhere, and `shell.host()` for allowlisted real processes on Node and
  Bun. The build fails if `shell.host()` is enabled for Cloudflare, Vercel or AWS.
- **Sandbox**: `sandbox.run()` executes untrusted JavaScript in QuickJS/WebAssembly
  with time and memory limits, JSON input, read-only files and async host tools. The
  engine ships beside every bundle (a wasm module import on Cloudflare).
- **Browser**: `browser.connect()` / `browser.read()` drive any Chrome DevTools
  Protocol endpoint (local Chrome, Browserless, Browserbase, Steel ...).
- **Content / Source**: `content.fetch/parse` (HTML, Markdown, text, JSON to clean
  Markdown) and `source(name)` collections with FTS5 ranked search.
- **Choices**: `choices.parse` (no model), `choices.pick` (validated classification
  through the AI gateway) and `choices.generate`.
- **UI**: validated UI blocks, `ui.toHtml`, `plinthjs/ui/client`, and server actions
  at `/__plinth/ui/actions/:name`.
- **Forge**: GitHub, GitLab, Gitea / Forgejo and Bitbucket sign-in with state + PKCE,
  account linking, AES-GCM encrypted tokens and `forge.client()` API access.
- `auth.createSession(userId)` and `auth.getUserById(id)`.
- CI also runs the browser tests against headless Chrome.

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
