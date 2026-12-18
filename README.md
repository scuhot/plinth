# Plinth

**Portable server primitives for Vite apps.** One Vite plugin and one API for the
server side of your app: database, key-value, blob storage, background queues,
cron schedules, durable workflows, daemons, realtime WebSocket rooms, typed config,
structured logs, rate limiting, response compression, auth, an AI gateway, an MCP
server and signed webhooks, plus the tools agents need: persistent workspaces, a
safe shell, a code sandbox, browser automation, content extraction and search,
structured choices, server-driven UI and Git forge sign-in, and the parts every app
ends up needing: transactional email, notification channels, visitor forms, page
comments, offline-first sync, per-browser state and translations. Write it once, then build the same code for
**Node**, **Bun**, **Cloudflare Workers**, **Vercel** or **AWS Lambda** by changing
one environment variable.

```ts
// server/index.ts
import { defineServer, db, sql, queue, auth, ai } from "plinthjs";

export default defineServer({
  migrations: [{ name: "001_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, summary TEXT)" }],

  routes: {
    "POST /api/notes": async (request) => {
      const user = await auth.requireUser(request);
      const { title } = await request.json();
      const note = await db.first<{ id: number }>(sql`INSERT INTO notes (title) VALUES (${title}) RETURNING *`);
      await queue("summarize").send({ id: note!.id });
      return Response.json(note, { status: 201 });
    },
  },

  queues: {
    summarize: async ({ id }) => {
      const { text } = await ai.chat({ model: "fast", messages: [{ role: "user", content: `Summarize note ${id}` }] });
      await db.run(sql`UPDATE notes SET summary = ${text} WHERE id = ${id}`);
    },
  },

  ai: { models: { fast: ["groq/llama-3.1-8b-instant", "openai/gpt-4.1-mini"] } },
});
```

```bash
vite                                  # dev: routes, queues, cron, workflows, daemons and realtime run inside Vite
PLINTH_ADAPTER=node vite build        # dist/server/index.mjs          -> node dist/server/index.mjs
PLINTH_ADAPTER=bun vite build         # dist/server/index.mjs          -> bun dist/server/index.mjs
PLINTH_ADAPTER=cloudflare vite build  # dist/worker + dist/wrangler.json -> wrangler deploy -c dist/wrangler.json
PLINTH_ADAPTER=vercel vite build      # .vercel/output                  -> vercel deploy --prebuilt
PLINTH_ADAPTER=aws vite build         # dist/aws + template.yaml        -> sam deploy --guided
```

No code changes between them. If the app uses something a target cannot run (for
example WebSocket rooms on Vercel), the build stops and says so.

## Status

`0.5.0`. Thirty-one primitives and five adapters. Every adapter passes the same
conformance suite against real services (SQLite, Miniflare's D1/KV/R2, a libSQL
server, an S3/SQS-compatible server and the QStash dev server). The rest of the roadmap is in [docs/ROADMAP.md](docs/ROADMAP.md);
changes are in [CHANGELOG.md](CHANGELOG.md).

## Install

```bash
npm install plinthjs
```

Requires Node 22.13+ (Plinth uses the built-in `node:sqlite`) and Vite 6+.

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { plinth } from "plinthjs/vite";

export default defineConfig({
  plugins: [plinth()],
});
```

Then create `server/index.ts` that default-exports `defineServer(...)`.

## Primitives

| Primitive | API | Node adapter | Cloudflare adapter |
| --- | --- | --- | --- |
| Database | `db.query`, `db.first`, `db.run`, `db.batch`, `` sql`...` ``, migrations | SQLite (`node:sqlite`) | D1 |
| KV | `kv.get/set/delete/has/list/cached`, TTL | SQLite table | Workers KV |
| Blob | `blob.put/get/head/delete/list`, `toResponse()` | Local filesystem | R2 |
| Queue | `queue(name).send()`, `queues: { name: handler }` | Durable SQLite queue | Cloudflare Queues |
| Schedule | `schedules: { name: { cron, run } }` | In-process cron | Cron Triggers |
| Env | `defineEnv({ KEY: e.string() })` | `process.env`, `.env` | Vars and secrets |
| Logs | `log.info/warn/error/child` (JSON lines) | stdout | Workers Logs |
| Rate limit | `rateLimit({ key, limit, window })` | Built on Database | Built on Database |
| Auth | `auth.signUp/signIn/getUser/requireUser/signOut` | Built on Database | Built on Database |
| AI gateway | `ai.chat/stream/json/handle`, aliases and fallback | `fetch` | `fetch` |
| MCP server | `mcp: { tools }`, served at `/mcp` | Streamable HTTP | Streamable HTTP |
| Webhooks | `webhooks.sign/verify/send` (Standard Webhooks) | Built on Queue | Built on Queue |
| Workflow | `workflows: { name: (input, step) => ... }`, `workflow(name).start/get/sendEvent/cancel` | Journal on Database + Queue | Journal on D1 + Queues |
| Daemon | `daemons: { name: { every, tick } }`, `daemon(name).status()` | In-process timer | Durable Object alarms |
| Realtime | `realtime: { authorize, onMessage }`, `realtime.publish/members` | WebSocket server (`ws`) | Durable Objects, WebSocket Hibernation |
| Compress | `compress: true \| { threshold } \| false` | gzip (`CompressionStream`) | At the edge |
| Workspace | `workspace(id).write/read/list/glob/move/copy/delete/files` | Built on Blob + Database | Built on R2 + D1 |
| Shell | `shell({ workspace }).exec("grep -rn x \| head")`, `shell.host().exec(...)` | Virtual shell; real processes with an allowlist | Virtual shell |
| Sandbox | `sandbox.run(code, { input, files, tools, timeoutMs, memoryMb })` | QuickJS (WebAssembly) | QuickJS (WebAssembly) |
| Browser | `browser.connect()`, `page.goto/click/type/markdown/screenshot`, `browser.read(url)` | Any CDP endpoint | Any CDP endpoint |
| Content / Source | `content.fetch/parse`, `source(name).add/ingest/search` | FTS5 in SQLite | FTS5 in D1 |
| Choices | `choices.parse(text)`, `choices.pick(text, options, { model })`, `choices.generate` | Built on AI gateway | Built on AI gateway |
| UI | `ui.card/form/button/...`, `ui: { actions }`, `plinthjs/ui/client` | JSON + safe HTML | JSON + safe HTML |
| Forge | `forge: { providers }`, `forge.client(userId, "github")` | OAuth + encrypted tokens | OAuth + encrypted tokens |
| Email | `email.send/sendNow/outbox`, templates | Resend, Postmark, SendGrid, Mailgun, SES, or a local outbox | Same |
| Channels | `channels: { name: { kind } }`, `channel(name).send()`, `inbox(user)` | Slack, Discord, Telegram, Teams, webhook, email, in-app inbox | Same |
| Forms | `forms: { name: { fields, notify } }`, `form(name).list()` | Built on Database + Rate limit | Built on D1 |
| Comments | `comments: {}`, `plinthjs/comments/client` | Built on Database (+ Realtime) | Built on D1 (+ Durable Objects) |
| Sync | `sync: { collections }`, `plinthjs/sync/client` | Versioned documents in SQLite | Versioned documents in D1 |
| Device | `device: true`, `device.read(request)`, `plinthjs/device/client` | Built on KV | Workers KV |
| i18n | `i18n: { defaultLocale, messages }`, `i18n.from(request)`, `plinthjs/i18n` | ICU messages, `Intl` | ICU messages, `Intl` |

The Database, KV, Blob, Queue and Env drivers (plus Realtime's transport) are
implemented once per adapter. Everything else is written only against those
drivers, so every new adapter gets it for free.
SQL is the SQLite dialect everywhere, so queries and migrations are portable.

### Database

```ts
import { db, sql } from "plinthjs";

const rows = await db.query<{ id: number }>("SELECT id FROM notes WHERE done = ?", [0]);
const note = await db.first(sql`SELECT * FROM notes WHERE id = ${id}`); // values are bound, never interpolated
await db.batch([sql`UPDATE a SET n = n - 1`, sql`UPDATE b SET n = n + 1`]); // atomic
```

Migrations are listed in `defineServer({ migrations })` and applied in order on first
use, on every adapter. Applied names are tracked in `_plinth_migrations`.

### KV and Blob

```ts
await kv.set("session:abc", { userId }, { ttl: 3600 });
const stats = await kv.cached("stats", 300, computeStats);

await blob.put(`avatars/${user.id}`, await request.arrayBuffer(), { contentType: "image/png" });
return (await blob.get(`avatars/${user.id}`))?.toResponse();
```

### Queue and Schedule

```ts
await queue("emails").send({ to }, { delay: 60 });

defineServer({
  queues: { emails: { maxRetries: 5, handler: async (body, { attempt }) => sendEmail(body) } },
  schedules: { digest: { cron: "0 8 * * 1-5", run: sendDigest } }, // UTC on every adapter
});
```

Failed messages are retried with exponential backoff (2s, 4s, 8s ... capped at 5 min)
and dropped after `maxRetries`, logged as an error (on Node they are kept in a
`dead_jobs` table).

### Env

```ts
export const config = defineEnv({
  OPENAI_API_KEY: e.string().secret().optional(),
  MAX_ITEMS: e.number().default(20),
  MODE: e.enum(["prod", "staging"] as const),
});
defineServer({ env: config }); // validated on the first request; a missing value fails loudly
config.MAX_ITEMS; // number
```

### Auth

Email and password with PBKDF2-SHA256 (100k iterations, portable across Node and
Workers) and database-backed sessions. Browsers get an HttpOnly cookie
(`auth.cookie(session)`); agents and scripts send `Authorization: Bearer <token>`.
`auth.requireUser(request)` returns the user or makes the route answer 401.

### Rate limit

```ts
const result = await rateLimit({ key: `ip:${ip}`, limit: 10, window: 60 });
if (!result.ok) return tooManyRequests(result); // 429 with Retry-After and RateLimit-* headers
```

Fixed window, counted with one atomic SQL upsert, so counts are exact on D1 as well.

### AI gateway

```ts
defineServer({
  ai: {
    models: { fast: ["groq/llama-3.1-8b-instant", "google/gemini-2.5-flash-lite", "openai/gpt-4.1-mini"] },
    providers: { local: { baseURL: "http://localhost:8080/v1" } }, // any OpenAI-compatible endpoint
  },
});

const { text, target } = await ai.chat({ model: "fast", messages });
const data = await ai.json<{ tags: string[] }>({ model: "fast", messages });
return ai.stream({ model: "fast", messages }); // SSE passthrough
```

Targets are tried in order. Providers without an API key are skipped; timeouts,
429 and 5xx fall through to the next target; other 4xx stop. Built-in presets:
`openai`, `anthropic`, `google`, `groq`, `openrouter`, `mistral`, `deepseek`,
`ollama` (each reads its key from `<PROVIDER>_API_KEY`, `GEMINI_API_KEY` for Google).
Mount `ai.handle` on `POST /v1/chat/completions` to offer an OpenAI-compatible
gateway to other agents.

### MCP server

```ts
defineServer({
  mcp: {
    name: "notes",
    tools: {
      search_notes: {
        description: "Search notes",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        handler: ({ query }) => db.query(sql`SELECT * FROM notes WHERE title LIKE ${"%" + query + "%"}`),
      },
    },
  },
});
```

Served at `/mcp` over Streamable HTTP (stateless JSON responses, protocol versions
2025-06-18, 2025-03-26 and 2024-11-05). Set `MCP_TOKEN` to require
`Authorization: Bearer <token>`; without it the endpoint is open.

### Webhooks

```ts
const payload = await webhooks.verify(request, config.WEBHOOK_SECRET); // 400 on bad signature or stale timestamp
await webhooks.send("https://example.com/hooks", { type: "note.created", id }, { secret });
```

Implements [Standard Webhooks](https://www.standardwebhooks.com) (`webhook-id`,
`webhook-timestamp`, `webhook-signature`). Outbound deliveries go through the queue
and retry up to 8 times.

### Workflow

```ts
defineServer({
  workflows: {
    onboarding: async ({ userId }, step) => {
      const profile = await step.do("load-profile", () => loadProfile(userId));       // runs once, result journaled
      await step.do("welcome-email", () => sendEmail(profile.email), { retries: 5 });
      await step.sleep("wait-a-day", 86_400);                                           // durable: survives restarts and deploys
      const reply = await step.waitForEvent<{ answer: string }>("survey", { timeout: 7 * 86_400 });
      return reply ? reply.payload.answer : "no-reply";
    },
  },
});

const id = await workflow("onboarding").start({ userId }, { id: `onboarding-${userId}` }); // same id = idempotent
await workflow("onboarding").sendEvent(id, "survey", { answer: "yes" });
await workflow("onboarding").get(id); // { status, output, error, steps, ... }
```

Each instance replays from the top on every resume and skips the steps that already
completed, so code outside `step.do` must be deterministic. Failing steps retry with
backoff (`retries`, `backoff`), then fail the instance. Sleeps longer than 12 hours
are chained automatically. Statuses: `queued`, `running`, `sleeping`, `waiting`,
`completed`, `failed`, `cancelled`.

### Daemon

```ts
defineServer({
  daemons: {
    poller: {
      every: 15, // seconds, minimum 1
      initialState: { cursor: null },
      tick: async ({ state }) => {
        const { items, cursor } = await fetchSince(state.cursor);
        await queue("ingest").sendBatch(items);
        return { cursor }; // persisted for the next tick
      },
    },
  },
});
```

A daemon is a loop that keeps running while the app is deployed, with sub-minute
ticks (cron is per minute) and state that survives restarts. A tick that throws is
recorded (`daemon(name).status().lastError`) and the loop continues. Ticks of one
daemon never overlap.

### Realtime

```ts
defineServer({
  realtime: {
    path: "/realtime", // clients connect to /realtime/<room>
    authorize: async (request, room) => {
      const user = await auth.getUser(request);
      return user ? { userId: user.id } : null; // null rejects with 403
    },
    // Optional. Default: broadcast each client message to the rest of the room.
    onMessage: ({ data, from, broadcast }) => broadcast({ ...data, by: from.identity.userId }),
  },
});

await realtime.publish("room-1", { type: "refresh" }); // from routes, queues, workflows, daemons
await realtime.members("room-1");
```

```ts
// Browser
const ws = new WebSocket(`wss://${location.host}/realtime/room-1`);
ws.onmessage = (e) => console.log(JSON.parse(e.data)); // welcome / join / leave / message
ws.send(JSON.stringify({ text: "hi" }));
```

On Cloudflare each room is a Durable Object using the WebSocket Hibernation API, so
idle connections cost nothing.

### Compress

On by default: JSON, text, JS, XML and SVG responses of 1 KiB or more are gzipped
when the client accepts it (static assets too, on Node). Cloudflare compresses at the
edge, so Plinth skips it there. `compress: false` turns it off; `compress: { threshold }`
changes the size cutoff.

### Workspace

A persistent file tree, usually one per agent, task or user. Contents live in Blob
storage, with an index in the database for listings and globs.

```ts
const ws = workspace(`task-${id}`);
await ws.write("notes/plan.md", "# Plan");
await ws.list("notes");                  // [{ path: "notes/plan.md", type: "file", size, updatedAt }]
await ws.glob("**/*.md");
await ws.move("notes", "archive/notes");
const files = await ws.files({ glob: "**/*.ts" }); // { path: text }, e.g. for a sandbox
```

Paths are normalized and can never leave the workspace (`../` is rejected).

### Shell

`shell({ workspace })` is a virtual shell over a Workspace: no process is started, so
it is safe to hand to a model and runs on every adapter. It supports pipes,
`&&`, `||`, `;`, `>`, `>>`, `<`, quoting, `$VARS` and globs, and these commands:
`cat ls pwd cd echo mkdir touch rm cp mv head tail wc grep find sort uniq sed tee
basename dirname env export true false`.

```ts
const sh = shell({ workspace: `task-${id}` });
await sh.exec("grep -rn TODO src | wc -l"); // { stdout, stderr, exitCode }
```

`shell.host()` runs real processes on Node and Bun, only for the commands you list,
without `/bin/sh`, with a timeout and an output cap. The build fails if an app that
enables it targets Cloudflare, Vercel or AWS.

```ts
defineServer({ shell: { allow: ["git", "node"], cwd: "/srv/agent", timeoutMs: 30_000 } });
await shell.host().exec("git log --oneline | head -5");
```

### Sandbox

Runs untrusted JavaScript (for example code a model wrote) in QuickJS compiled to
WebAssembly, a fresh instance per run. There is no network, filesystem, timers or
host object unless you pass one in: JSON `input`, read-only `files`, and async
`tools` the code can call.

```ts
const r = await sandbox.run("export default (await tools.search(input.q)).length", {
  module: true,
  input: { q: "invoice" },
  tools: { search: (q: string) => source("docs").search(q) },
  timeoutMs: 2000,
  memoryMb: 32,
});
// { ok: true, value: 3, logs: [], durationMs: 12 } or { ok: false, error: { name: "TimeoutError", ... } }
```

The engine's `.wasm` file is shipped next to every server bundle (and imported as a
module on Cloudflare).

### Browser

Drives a headless browser over the Chrome DevTools Protocol, so the same code works
with a local Chrome in development and a hosted browser (Browserless, Browserbase,
Steel or any CDP endpoint) in production. Set `BROWSER_CDP_URL` to an `http(s)://`
or `ws(s)://` URL.

```ts
const session = await browser.connect();
const page = await session.newPage();
await page.goto("https://example.com", { waitUntil: "networkidle" });
await page.type("#q", "plinth");
await page.click("button[type=submit]");
const { markdown } = await page.markdown();
const png = await page.screenshot();
await session.close();

await browser.read("https://example.com"); // open, render, extract, close
```

### Content and Source

`content.fetch(url)` returns clean Markdown, the title, description and links for
HTML, Markdown, text and JSON (`content.parse(html)` for HTML you already have).
`source(name)` is a searchable, read-only collection with ranked full-text search
(SQLite FTS5 on every adapter):

```ts
const docs = source("docs");
await docs.ingest("https://example.com/guide");
await docs.add({ id: "faq", title: "FAQ", text: "..." });
await docs.search("refund policy"); // [{ id, title, url, snippet, score, metadata }]
```

### Choices

```ts
choices.parse("Next step?\n1. Write tests\n2. Ship it");
// { question: "Next step?", kind: "list", choices: [{ id: "write-tests", label: "Write tests" }, ...] }

await choices.pick(email.body, ["billing", "bug", "other"], { model: "fast", fallback: "other" });
// { choice: "billing", confidence: 0.86, reason: "...", ... } - always one of your options

await choices.generate("Names for a hiking app", { model: "fast", count: 3 });
```

### UI

Standard UI blocks that server code (or an agent) returns as JSON and that render
the same way everywhere: `ui.toHtml()` on the server, `plinthjs/ui/client` in the
browser, or any client that reads the JSON. Buttons and forms call server actions.

```ts
defineServer({
  routes: {
    "GET /api/deploy": () =>
      ui.card({
        title: "Deploy to production?",
        body: [ui.text("3 commits since the last release.")],
        actions: [ui.button({ label: "Deploy", action: "deploy", style: "primary" })],
      }),
  },
  ui: {
    actions: {
      deploy: async (payload, { request }) => {
        await auth.requireUser(request);
        return ui.text("Deploying.", "success");
      },
    },
  },
});
```

```ts
import { mountUi } from "plinthjs/ui/client";
mountUi(document.querySelector("#panel")!, await (await fetch("/api/deploy")).json());
```

Trees are validated (unknown types, `javascript:` URLs and bad action names are
rejected) and all text is escaped. Actions run at `POST /__plinth/ui/actions/:name`;
check the user in each action as you would in a route.

### Forge

"Sign in with GitHub, GitLab, Gitea / Forgejo or Bitbucket", linked to Plinth Auth
users, and API access to the forge as that user.

```ts
defineServer({
  forge: {
    providers: {
      github: {},                                          // GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
      codeberg: { kind: "gitea", baseUrl: "https://codeberg.org" },
    },
  },
});
```

```html
<a href="/__plinth/forge/github/start?redirect=/app">Sign in with GitHub</a>
```

```ts
const gh = await forge.client(user.id, "github");
const repos = await gh.json("/user/repos");
```

The flow uses `state` and PKCE. A signed-in user who starts it links the account to
themselves; otherwise an account is matched by a verified email only, and a new user
is created when there is none. Tokens are encrypted with AES-GCM using a key derived
from `PLINTH_SECRET`, refreshed when the forge issues refresh tokens, and only ever
sent to that forge's API.

### Email

```ts
defineServer({
  email: {
    from: "Acme <hello@acme.com>",
    templates: { welcome: { subject: "Welcome, {{name}}", html: "<p>Hi {{name}}!</p>" } },
  },
});

await email.send({ to: user.email, template: "welcome", data: { name: "Ada" } }); // queued, retried
await email.sendNow({ to: "ops@acme.com", subject: "Report", text: "..." });       // right away
```

The provider is picked from the environment: `RESEND_API_KEY`, `POSTMARK_SERVER_TOKEN`,
`SENDGRID_API_KEY`, `MAILGUN_API_KEY` + `MAILGUN_DOMAIN`, or `SES_REGION` (with AWS
credentials). With none set, mail goes to a local outbox you can read with
`email.outbox()`, which is what development and tests use. `{{x}}` is escaped in HTML,
`{{{x}}}` is not, and a text part is derived from the HTML when you give none. Every
message is recorded with its status (`email.get(id)`, `email.list()`); provider
outages are retried, rejected messages are marked failed.

### Channels

Name your destinations once and send to them by name:

```ts
defineServer({
  channels: {
    ops: { kind: "slack" },                         // OPS_WEBHOOK_URL
    alerts: { kind: "discord", urlEnv: "DISCORD_ALERTS" },
    phone: { kind: "telegram", chatId: "123456" },  // TELEGRAM_BOT_TOKEN
    partner: { kind: "webhook" },                   // PARTNER_WEBHOOK_URL, signed with PARTNER_WEBHOOK_SECRET
    admins: { kind: "email", to: ["admin@acme.com"] },
  },
});

await channel("ops").send({ title: "Deploy finished", text: "v1.4.2 is live", level: "success", fields: { env: "prod" } });
await channel("inbox").send({ to: user.id, title: "Export ready", text: "Your CSV is ready", url: "/exports/42" });
await inbox(user.id).list({ unread: true });
```

`inbox` is always available: items are stored per recipient and, with realtime
configured, published to the room `inbox-<recipient>`. Every other kind is delivered
by the queue with retries; Teams uses an Adaptive Card through a workflow webhook.

### Forms

```ts
defineServer({
  forms: {
    contact: {
      fields: {
        email: { type: "email", required: true },
        message: { type: "textarea", required: true, max: 5000 },
      },
      notify: { channel: "ops", email: "team@acme.com" },
      redirect: "/thanks",
    },
  },
});
```

```html
<form method="post" action="/__plinth/forms/contact">
  <input name="email" type="email" required>
  <textarea name="message" required></textarea>
  <input name="_gotcha" style="display:none" tabindex="-1" autocomplete="off">
  <button>Send</button>
</form>
```

Plain HTML posts get a redirect (`?submitted=contact`, or `?form_error=...`); `fetch`
with JSON gets `{ ok, id }` or `{ ok: false, errors }`. Spam protection: the `_gotcha`
honeypot (spam is stored as spam and answered like a success), a per-IP rate limit
(10 per hour by default), optional Cloudflare Turnstile (`turnstile: true`,
`TURNSTILE_SECRET_KEY`), and same-origin posts only unless you list `origins`.
Read submissions with `form("contact").list()`.

### Comments

```ts
defineServer({ comments: { allowAnonymous: false }, realtime: { authorize: ... } });
```

```ts
import { mountComments } from "plinthjs/comments/client";
mountComments(); // a Comments button; select text first to anchor a comment to it
```

Signed-in users (or anyone, with `allowAnonymous`) comment on a page, reply in
threads, resolve and reopen; only authors edit or delete their own comments (pass
`identify` to plug in your own users and moderators). Text is never rendered as
HTML. With realtime, the widget listens on the page's room (`comments.pageRoom(page)`,
which your `authorize` must allow) and updates live. Server code can use
`comments.list/add/update/delete` directly.

### Sync

Offline-first collections of JSON documents, one set per scope (usually per user):

```ts
defineServer({
  sync: {
    collections: {
      todos: { scope: async (req) => (await auth.getUser(req))?.id ?? null, conflict: "merge" },
    },
  },
});
```

```ts
import { createSyncStore } from "plinthjs/sync/client";
const todos = createSyncStore<{ title: string; done: boolean }>("todos");
todos.subscribe(() => render(todos.list()));
todos.put(crypto.randomUUID(), { title: "Buy milk", done: false }); // local now, pushed in the background
```

Every write gets the next version in its scope; clients pull changes since their
cursor and push edits with the version they started from. When the server has moved
on, the collection's rule decides: `server-wins` (default), `client-wins`, `merge`
(fields the client changed win) or your own function. The client keeps its copy and
pending edits in `localStorage`, retries when back online, and syncs instantly when
the server announces changes over realtime (room `syncRoom(collection, scope)`).
Server code writes with `sync("todos").scope(userId).put(id, doc)`.

### Device

State that belongs to a browser rather than an account: theme, dismissed banners, a
cart before sign-in, timezone.

```ts
import { createDevice } from "plinthjs/device/client";
const device = createDevice();
device.set("theme", "dark"); // local at once, synced to the server
device.get("theme");
```

```ts
defineServer({ device: true, routes: { "GET /": async (req) => render({ theme: await device.get(req, "theme") }) } });
```

The browser is identified by a random id in an HttpOnly cookie; state is kept in KV
for a year and capped at 16 KB. The client also records timezone, language, color
scheme and viewport under `env`.

### i18n

```ts
defineServer({
  i18n: {
    defaultLocale: "en",
    messages: {
      en: { cart: { items: "{count, plural, =0 {Your cart is empty} one {# item} other {# items}}" } },
      fr: { cart: { items: "{count, plural, =0 {Votre panier est vide} one {# article} other {# articles}}" } },
    },
  },
});

const t = i18n.from(request);   // ?lang=, the plinth_locale cookie, then Accept-Language
t("cart.items", { count: 3 });
```

```ts
import { loadI18n } from "plinthjs/i18n";
const t = await loadI18n();     // fetches /__plinth/i18n/<locale>
```

Messages support `{name}`, `plural` (with `=N` and `#`), `selectordinal`, `select`,
and `number` / `date` / `time` formats through `Intl`. Lookups fall back from
`fr-CA` to `fr` to the default locale; missing keys return the key and are logged
once. `createI18n` works without a server.

## Routes

```ts
routes: {
  "GET /api/notes/:id": (request, { params, url, log, waitUntil }) => ...,
  "POST /api/notes": ...,
  "/api/any-method": ...,
  "GET /files/*": (request, { params }) => params["*"],
}
```

A handler returns a `Response`, a string (text/plain), any other value (JSON), or
`null` (204). Throw `new HttpError(status, message)` for an error response; other
errors become a 500 without leaking details. Paths no route matches fall through to
your static assets and SPA.

## Adapters

| | Node | Bun | Cloudflare | Vercel | AWS Lambda |
| --- | --- | --- | --- | --- | --- |
| Database | SQLite | SQLite | D1 | libSQL / Turso | libSQL / Turso |
| KV | SQLite | SQLite | Workers KV | in the database | in the database |
| Blob | filesystem | filesystem | R2 | any S3-compatible store | S3 |
| Queue | SQLite queue | SQLite queue | Queues | Upstash QStash | SQS |
| Schedule | in-process | in-process | Cron Triggers | Vercel Cron | EventBridge |
| Workflow | yes | yes | yes | yes | yes |
| Daemon | yes | yes | Durable Objects | no | no |
| Realtime | yes | yes | Durable Objects | no | no |
| Compress | gzip | gzip | edge | edge | gzip |
| Workspace, Sandbox, Content, Browser, Choices, UI, Forge, virtual Shell | yes | yes | yes | yes | yes |
| Email, Channels, Forms, Comments, Sync, Device, i18n | yes | yes | yes | yes | yes |
| Live updates for Comments, Sync and inbox | yes | yes | yes | no (polling) | no (polling) |
| `shell.host()` | yes | yes | no | no | no |

The build checks the app against this table and fails with a clear message when
something is not supported.

### Node and Bun

`PLINTH_ADAPTER=node vite build` (or `bun`) writes `dist/server/index.mjs`, a single
bundled file with no runtime dependencies. It serves routes, static assets (with SPA
fallback and gzip) and WebSockets, and runs the queue worker, the scheduler and the
daemons. State lives in `.plinth/` (override with `PLINTH_DATA_DIR`); `PORT` and
`HOST` set the listen address. Run one process per data directory. The same bundle
runs on Bun (tested on Bun 1.4) through its `node:sqlite` support.

### Cloudflare

`PLINTH_ADAPTER=cloudflare vite build` writes `dist/worker/index.js` and
`dist/wrangler.json` with the D1, KV, R2, Queue, Durable Object (realtime rooms and
daemons), assets and cron bindings filled in. Resource IDs are optional: Wrangler
provisions missing resources on the first `wrangler deploy`. To use existing ones,
pass their IDs:

```ts
plinth({ cloudflare: { name: "my-app", d1DatabaseId: "...", kvNamespaceId: "...", r2BucketName: "...", queueName: "..." } })
```

Set secrets with `npx wrangler secret put NAME -c dist/wrangler.json`. Workers KV is
eventually consistent across regions (Plinth keeps sessions and rate limits in D1 for
that reason) and its TTLs have a 60-second minimum.

### Vercel

`PLINTH_ADAPTER=vercel vite build` writes `.vercel/output` (Build Output API v3):
static assets plus one Node.js function. Deploy with `npx vercel deploy --prebuilt`.
Set these project environment variables:

| Variable | For |
| --- | --- |
| `LIBSQL_URL`, `LIBSQL_AUTH_TOKEN` (or `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`) | Database and KV (Turso) |
| `BLOB_S3_BUCKET`, `BLOB_S3_ENDPOINT`, `BLOB_S3_REGION`, `BLOB_S3_ACCESS_KEY_ID`, `BLOB_S3_SECRET_ACCESS_KEY` | Blob (R2, S3, any S3-compatible store) |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Queue (and workflows), delivered to `/__plinth/queue` |
| `CRON_SECRET` | Required for schedules; Vercel Cron calls `/__plinth/cron` with it |
| `PLINTH_PUBLIC_URL` (optional) | Where QStash delivers; defaults to the production URL |

Hobby projects only allow daily cron jobs; the build warns about more frequent ones.

### AWS Lambda

`PLINTH_ADAPTER=aws vite build` writes `dist/aws`: the function bundle, the client
assets it serves, and a SAM `template.yaml` with an S3 bucket, an SQS queue (wired
with partial batch failures), one EventBridge schedule per cron and a public
Function URL. Deploy with `cd dist/aws && sam deploy --guided`; it asks for the
libSQL / Turso URL and token. S3 and SQS use the function's own IAM role.

### Writing an adapter

An adapter implements the five drivers in `src/runtime/platform.ts` and calls the
four `ServerApp` entry points. The fetch-based drivers in `plinthjs/drivers`
(libSQL, KV in a database, S3-compatible blob, SQS, QStash) work on any runtime with
`fetch` and WebCrypto. A new adapter is done when it passes `test/conformance.ts`.

## Testing your app

```ts
import { createTestClient } from "plinthjs/testing";
import app from "../server/index";

const client = createTestClient(app, { OPENAI_API_KEY: "test" });
const res = await client.fetch("/api/notes", { method: "POST", body: JSON.stringify({ title: "x" }) });
await client.drainQueues();                       // deliver due queue messages (and workflow steps)
await client.drainQueues({ ignoreDelay: true });  // ...including delayed ones
await client.runSchedule("digest");
// For workflow sleeps and timeouts, move the clock: vi.useFakeTimers({ toFake: ["Date"] }) + vi.setSystemTime(...)
client.close();
```

Each client gets a fresh in-memory database, KV and blob store.

## Example

[`examples/agent`](examples/agent) is an agent notebook that uses every primitive:
auth, notes in the database, attachments in blob storage, AI summaries in a queue
job with provider fallback, reminders as a durable workflow (sleep or cancel by
event), live updates over a per-user realtime room, a stats daemon, an hourly cleanup
schedule, rate-limited sign-in, an OpenAI-compatible gateway endpoint, signed
webhooks and an MCP server with `list_notes`, `add_note` and `search_notes` tools.

```bash
npm install
npm run build            # builds the library
cd examples/agent
cp .env.example .env
npm run dev
```

## Development

```bash
npm install
npm run check   # typecheck, tests (both adapters, via Miniflare for Cloudflare), build
```

The adapter conformance suite in `test/conformance.ts` runs the same tests against
the Node drivers and against real D1, KV and R2 implementations from Miniflare.
A new adapter is done when it passes that suite.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together.

## License

MIT
