# Architecture

```
server/index.ts  ──►  Vite plugin  ──►  Unified API  ──►  Adapter  ──►  Cloud
(defineServer)       (dev + build)     (primitives)     (drivers)     (Node, Cloudflare)
```

## Layers

### 1. Vite plugin (`src/vite`)

- **Dev.** Creates a Node platform in `.plinth/dev`, loads `server/index.ts` through
  Vite's SSR module loader (so server code hot-reloads with no restart), and mounts a
  middleware in front of Vite's own. Requests a route matches are answered by the app;
  everything else falls through to Vite. The queue worker and the cron scheduler run
  in the same process and always use the latest version of the server module.
- **Build.** After the client build (written to `dist/client`), the plugin writes a
  small entry file for the selected adapter and runs a second Vite build in SSR mode
  that bundles the app, Plinth and every dependency into one file:
  `dist/server/index.mjs` for Node, `dist/worker/index.js` for Cloudflare. For
  Cloudflare it also loads the app once to read its cron schedules and writes
  `dist/wrangler.json` with every binding.

The adapter is chosen at build time with `PLINTH_ADAPTER` (or the plugin's `adapter`
option). App code never imports an adapter.

### 2. Unified API (`src/primitives`, `src/runtime`)

`defineServer` compiles routes, queue consumers, schedules, migrations, AI config and
MCP tools into a `ServerApp` with four entry points every adapter calls:

| Entry point | Called by |
| --- | --- |
| `fetch(request, platform)` | HTTP requests. Returns `null` when no route matches. |
| `runQueue(name, body, attempt, platform)` | Queue delivery. Throws to request a retry. |
| `runSchedules(platform, { when, cron, name })` | Cron ticks. |
| `maxRetries(name)` | The adapter's retry decision. |

Primitives are module-level objects (`db`, `kv`, `blob`, ...) that resolve the active
platform on each call, so they can be used anywhere in server code without passing a
context around.

### 3. Platform drivers (`src/runtime/platform.ts`)

An adapter implements five small interfaces: `DbDriver`, `KvDriver`, `BlobDriver`,
`QueueDriver` and an `env` record (plus `waitUntil`). That is the entire porting
surface. Auth, rate limiting, webhooks, the AI gateway and MCP are written against
these drivers only, so a new adapter gets them for free.

Design choices that keep behavior identical across adapters:

- **SQL is SQLite everywhere** (`node:sqlite`, D1; later libSQL/Turso, Durable Object
  SQLite). Migrations and queries do not change between targets.
- **Strong consistency lives in the database.** Sessions and rate-limit counters use the
  database, not KV, because Workers KV is eventually consistent.
- **Cron is evaluated in UTC** with the same 5-field matcher on Node that Cloudflare
  Cron Triggers use.
- **One physical queue per app.** Named queues are multiplexed into one Cloudflare
  Queue (message envelope `{ queue, body }`), so adding a queue never needs new
  infrastructure.
- **Passwords use PBKDF2 at 100k iterations**, the maximum Workers allows, so hashes
  move between targets.

### 4. Adapters (`src/adapters`)

Node, Bun and Cloudflare have native drivers. Vercel and AWS Lambda share the
fetch-based drivers in `src/drivers` (libSQL over HTTP, KV as a table in that
database, S3 with SigV4 via WebCrypto, and SQS or QStash queues). Push-style queues
use a small envelope (`{ queue, body, attempt, notBefore }`) so Plinth manages
retries, backoff and delays longer than the service allows the same way everywhere.
`src/adapters/capabilities.ts` lists what each adapter can run; the Vite plugin loads
the app at build time and refuses to build an unsupported combination.


| Driver | Node | Cloudflare |
| --- | --- | --- |
| Database | `node:sqlite`, WAL, transactions for batch | D1, `batch()` is atomic |
| KV | SQLite table with expiry | Workers KV (TTL >= 60s) |
| Blob | Files + JSON metadata sidecars | R2 with HTTP and custom metadata |
| Queue | SQLite jobs table, polling worker, backoff, `dead_jobs` | Cloudflare Queues, `retry({ delaySeconds })` |
| Schedule | Minute ticker | Cron Triggers via `scheduled()` |
| Daemon | 250 ms ticker, no overlap per daemon | One Durable Object per daemon, alarm loop |
| Realtime | `ws` server on the same HTTP port | One Durable Object per room, WebSocket Hibernation |
| Compress | gzip in the router and the static file server | Skipped (the edge compresses) |
| Static assets | Built-in file server with SPA fallback | Workers Static Assets (`ASSETS` binding) |

### Workflows

A workflow instance is a row in `_plinth_workflows`; each step's state is a row in
`_plinth_workflow_steps`, and delivered events live in `_plinth_workflow_events`.
Running an instance means taking a lease with one atomic `UPDATE ... RETURNING`
(so two deliveries never run it at once), replaying the handler, and either finishing
or suspending. A suspension (sleep, waiting for an event, a step retry) stores a
fresh resume token and queues a delayed resume carrying it; a delivery whose token
is stale is dropped, while starts and events always run, so duplicate deliveries
collapse back into one chain. Delays are capped at 12 hours per message (the
Cloudflare Queues limit) and longer sleeps simply suspend again.

### Daemons and realtime on Cloudflare

The generated Worker entry exports two Durable Object classes, `PlinthRoom` and
`PlinthDaemon`, declared in `wrangler.json` with one fixed migration tag so enabling
either feature later needs no new migration. The Worker authorizes WebSocket
upgrades itself (so `authorize` can use the database and auth) and forwards accepted
connections to the room's object with the identity attached. Daemon objects are
started on the first request each isolate handles and then keep themselves alive
with alarms; removing a daemon from the app ends its loop.

### Agent primitives (0.4)

All 0.4 primitives are built on the existing drivers or on `fetch`, so they need no
adapter code: Workspace on Blob + Database, Source on SQLite FTS5 (node:sqlite, D1
and libSQL all ship it), Browser on a CDP WebSocket, Choices on the AI gateway, Forge
on Auth + KV + fetch. Two pieces touch the build:

- **Sandbox** loads QuickJS from a `.wasm` file. The Vite plugin copies it next to
  every server bundle and adds a prelude that hands it to `setSandboxWasm`: a file
  read on Node, Bun, Vercel and Lambda, a compiled module import on Cloudflare. Each
  run gets its own engine instance; the memory limit is enforced on the instance's
  linear memory because QuickJS cannot measure allocations under Emscripten.
- **Shell** runs its virtual commands in-process against a Workspace. `shell.host()`
  is the only primitive that starts processes; enabling it is visible to the build
  (`defineServer({ shell })`), so the capability check can reject serverless targets.

### Application primitives (0.5)

The 0.5 primitives also need no adapter code. Email and Channels deliver through two
internal queues (`__plinth_email`, `__plinth_channels`), so provider outages are
retried by whatever queue the adapter has, and use `fetch` for every provider (SES is
signed with the shared SigV4 helper). Forms, Comments, Sync and the inbox are tables
in the database; Device is KV. Sync assigns versions with a single
`INSERT ... SELECT MAX(version) + 1 ... ON CONFLICT ... RETURNING` statement, which is
atomic on SQLite, D1 and libSQL. Live updates are optional: when the adapter has
Realtime, Comments, Sync and the inbox publish small "changed" messages to hashed
room names and the clients pull; without it the clients poll.

The browser libraries (`plinthjs/i18n`, `plinthjs/ui/client`, `plinthjs/device/client`,
`plinthjs/sync/client`, `plinthjs/comments/client`) import nothing from the server
runtime and are tested in headless Chrome.

## Conformance

`test/conformance.ts` is the contract. It runs against the Node drivers (in memory
and on disk) and against Cloudflare drivers backed by Miniflare's real D1, KV and R2.
Handler-level tests cover the Cloudflare `queue()` and `scheduled()` entry points, and
`test/build.test.ts` builds the example app for both adapters through the Vite plugin.

## Known limits (0.2)

- The nested server build does not inherit plugins or aliases from your
  `vite.config.ts`; use relative imports or packages in server code.
- The Node adapter assumes one process per data directory (SQLite file locking keeps
  it safe, but the queue worker is not designed for several competing processes).
- Webhook signing secrets for outbound deliveries are stored in the queue message.
- MCP runs in stateless mode: no server-initiated notifications or sessions.
- Realtime on Node keeps rooms in one process; run a single process (or put a
  sticky load balancer in front) until a shared backplane is added.
- Daemons on Cloudflare start on the first request after a deploy. An app that
  receives no traffic and has no cron trigger will not start its daemons.
