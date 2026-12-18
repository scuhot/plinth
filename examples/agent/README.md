# Example: agent notebook

A small app that uses every Plinth 0.1 primitive. The same `server/index.ts` runs in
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
npm run build:cloudflare                        # Cloudflare: dist/worker + dist/wrangler.json
npx wrangler deploy -c dist/wrangler.json       # D1, KV, R2 and the queue are provisioned on first deploy
npx wrangler secret put MCP_TOKEN -c dist/wrangler.json
```

## Connect an MCP client

Sign up in the app, set `MCP_OWNER_EMAIL` to that email and `MCP_TOKEN` to a secret,
then point your MCP client at `https://<your-host>/mcp` with
`Authorization: Bearer <MCP_TOKEN>`.
