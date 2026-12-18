# Example: agent notebook

A small app that uses every Plinth primitive. The same `server/index.ts` runs in
the Vite dev server, on Node and on Cloudflare Workers.

| Feature | Primitive |
| --- | --- |
| Sign up, sign in, sessions (cookie or Bearer) | Auth |
| Notes | Database + migrations |
| Note attachments | Blob |
| Background summaries with provider fallback | Queue + AI gateway |
| Hourly cleanup | Schedule |
| Brute-force protection on sign-in | Rate limit |
| `POST /v1/chat/completions` for other agents | AI gateway |
| `note.summarized` events | Webhooks |
| `list_notes`, `add_note`, `search_notes` tools at `/mcp` | MCP server |
| `APP_NAME`, `WEBHOOK_URL`, ... | Env |
| "Remind me" that sleeps or is cancelled by an event | Workflow |
| Live note list and reminder pings per user | Realtime |
| `GET /api/stats` counters refreshed every 30 s | Daemon |
| Gzip on Node, edge compression on Cloudflare | Compress |
| Notes exported to a per-user file tree (`POST /api/workspace/export`) | Workspace |
| `POST /api/shell` with `{ "command": "grep -rn milk notes" }` | Shell (virtual) |
| `POST /api/sandbox` runs code over the workspace with a `searchNotes` tool | Sandbox |
| `POST /api/library`, `GET /api/library/search?q=` | Content / Source |
| `GET /api/read?url=` renders with a real browser when `BROWSER_CDP_URL` is set | Browser |
| `POST /api/choices` turns a message into buttons | Choices + UI |
| `GET /api/panel` and its form / button actions | UI |
| Sign in with GitHub (`/__plinth/forge/github/start`) | Forge |
| Welcome mail on sign-up, in the visitor's language | Email + i18n |
| `GET /api/inbox`; feedback posted to Slack when `OPS_WEBHOOK_URL` is set | Channels |
| `POST /__plinth/forms/feedback` | Forms |
| `/__plinth/comments` (any page) | Comments |
| `todos` collection; `POST /api/todos/from-note/:id` writes into it | Sync |
| `/__plinth/device` | Device |
| `GET /api/hello` in English or French | i18n |

## Run

From the repository root:

```bash
npm install
npm run build
cd examples/agent
cp .env.example .env     # add at least one AI provider key for real summaries
npm run dev
```

Without an AI key, summaries fall back to an excerpt of the note.

## Build and deploy

```bash
npm run build:node && npm start                 # Node: http://localhost:3000
npm run build:bun && npm run start:bun          # Bun
npm run build:cloudflare                        # Cloudflare: dist/worker + dist/wrangler.json
npx wrangler deploy -c dist/wrangler.json       # D1, KV, R2 and the queue are provisioned on first deploy
npx wrangler secret put MCP_TOKEN -c dist/wrangler.json
```

## Connect an MCP client

Sign up in the app, set `MCP_OWNER_EMAIL` to that email and `MCP_TOKEN` to a secret,
then point your MCP client at `https://<your-host>/mcp` with
`Authorization: Bearer <MCP_TOKEN>`.

This example uses realtime rooms and a daemon, so it targets Node, Bun and
Cloudflare. Building it for Vercel or AWS stops with a message explaining why; the
app in `test/fixtures/basic` shows the serverless-friendly subset.
