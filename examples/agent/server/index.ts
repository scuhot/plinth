/**
 * Example: a small "agent notebook" that uses every MVP primitive.
 * The same file runs under `vite dev`, on Node (`npm run build:node`) and on
 * Cloudflare Workers (`npm run build:cloudflare`) without changes.
 */
import {
  defineServer,
  defineEnv,
  e,
  db,
  sql,
  kv,
  blob,
  queue,
  auth,
  ai,
  rateLimit,
  tooManyRequests,
  webhooks,
  log,
  getEnv,
  HttpError,
  workflow,
  daemon,
  realtime,
  type User,
} from "plinthjs";

const config = defineEnv({
  APP_NAME: e.string().default("Plinth Agent"),
  WEBHOOK_URL: e.url().optional(),
  WEBHOOK_SECRET: e.string().secret().optional(),
});

interface Note {
  id: number;
  user_id: string;
  title: string;
  body: string;
  summary: string | null;
  attachment: string | null;
  created_at: string;
}

const summarize = queue<{ noteId: number }>("summarize");
const reminder = workflow<{ noteId: number; userId: string; minutes: number }>("reminder");

/** Tell the user's open tabs that their notes changed. */
const notify = (userId: string, event: Record<string, unknown>) => realtime.publish(`user-${userId}`, event);

async function sessionCookie(session: { token: string; expiresAt: number }, request: Request) {
  return auth.cookie(session, { secure: new URL(request.url).protocol === "https:" });
}

async function ownNote(user: User, id: number): Promise<Note> {
  const note = await db.first<Note>(sql`SELECT * FROM notes WHERE id = ${id} AND user_id = ${user.id}`);
  if (!note) throw new HttpError(404, "Note not found");
  return note;
}

async function createNote(userId: string, title: string, body: string): Promise<Note> {
  const note = await db.first<Note>(
    sql`INSERT INTO notes (user_id, title, body, created_at) VALUES (${userId}, ${title}, ${body}, ${new Date().toISOString()}) RETURNING *`,
  );
  await summarize.send({ noteId: note!.id });
  await notify(userId, { type: "notes-changed" });
  return note!;
}

export default defineServer({
  env: config,

  migrations: [
    {
      name: "001_notes",
      sql: `CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        summary TEXT,
        attachment TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX notes_user ON notes (user_id, id)`,
    },
  ],

  ai: {
    // Tried in order; providers without an API key configured are skipped.
    models: {
      fast: ["groq/llama-3.1-8b-instant", "google/gemini-2.5-flash-lite", "openai/gpt-4.1-mini"],
    },
  },

  routes: {
    "GET /api/health": async () => ({
      ok: true,
      app: config.APP_NAME,
      cachedAt: await kv.cached("health:cached-at", 300, async () => new Date().toISOString()),
    }),

    // --- auth -------------------------------------------------------------
    "POST /api/auth/signup": async (request) => {
      const limit = await rateLimit({ key: `signup:${request.headers.get("cf-connecting-ip") ?? "local"}`, limit: 5, window: 3600 });
      if (!limit.ok) return tooManyRequests(limit);
      const { email, password } = (await request.json()) as { email: string; password: string };
      const session = await auth.signUp({ email, password });
      return Response.json(
        { user: session.user, token: session.token },
        { headers: { "set-cookie": await sessionCookie(session, request) } },
      );
    },
    "POST /api/auth/signin": async (request) => {
      const limit = await rateLimit({ key: `signin:${request.headers.get("cf-connecting-ip") ?? "local"}`, limit: 10, window: 300 });
      if (!limit.ok) return tooManyRequests(limit);
      const session = await auth.signIn((await request.json()) as { email: string; password: string });
      return Response.json(
        { user: session.user, token: session.token },
        { headers: { "set-cookie": await sessionCookie(session, request) } },
      );
    },
    "POST /api/auth/signout": async (request) => {
      await auth.signOut(request);
      return new Response(null, { status: 204, headers: { "set-cookie": auth.cookie(null) } });
    },
    "GET /api/me": async (request) => ({ user: await auth.getUser(request) }),

    // --- notes ------------------------------------------------------------
    "GET /api/notes": async (request) => {
      const user = await auth.requireUser(request);
      return db.query<Note>(sql`SELECT * FROM notes WHERE user_id = ${user.id} ORDER BY id DESC LIMIT 100`);
    },
    "POST /api/notes": async (request) => {
      const user = await auth.requireUser(request);
      const { title, body } = (await request.json()) as { title?: string; body?: string };
      if (!title?.trim()) throw new HttpError(400, "Title is required");
      return Response.json(await createNote(user.id, title.trim(), body ?? ""), { status: 201 });
    },
    "DELETE /api/notes/:id": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      if (note.attachment) await blob.delete(note.attachment);
      await db.run(sql`DELETE FROM notes WHERE id = ${note.id}`);
      await notify(user.id, { type: "notes-changed" });
      return null;
    },

    // --- reminders (durable workflow) --------------------------------------
    "POST /api/notes/:id/remind": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      const { minutes } = (await request.json()) as { minutes: number };
      if (!(minutes > 0 && minutes <= 60 * 24 * 30)) throw new HttpError(400, "minutes must be between 1 and 43200");
      const id = await reminder.start({ noteId: note.id, userId: user.id, minutes }, { id: `reminder-${note.id}` });
      return { reminderId: id };
    },
    "DELETE /api/notes/:id/remind": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      await reminder.sendEvent(`reminder-${note.id}`, "cancel");
      return null;
    },

    // --- stats (daemon) ------------------------------------------------------
    "GET /api/stats": async () => (await daemon("stats").status())?.state ?? null,

    // --- attachments (blob) ----------------------------------------------
    "PUT /api/notes/:id/attachment": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      const key = `attachments/${user.id}/${note.id}`;
      await blob.put(key, await request.arrayBuffer(), {
        contentType: request.headers.get("content-type") ?? "application/octet-stream",
      });
      await db.run(sql`UPDATE notes SET attachment = ${key} WHERE id = ${note.id}`);
      return { key };
    },
    "GET /api/notes/:id/attachment": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      const file = note.attachment ? await blob.get(note.attachment) : null;
      if (!file) throw new HttpError(404, "No attachment");
      return file.toResponse();
    },

    // --- AI gateway for other agents (OpenAI-compatible) ------------------
    "POST /v1/chat/completions": async (request) => {
      await auth.requireUser(request);
      return ai.handle(request);
    },
  },

  queues: {
    summarize: {
      maxRetries: 3,
      async handler({ noteId }) {
        const note = await db.first<Note>(sql`SELECT * FROM notes WHERE id = ${noteId}`);
        if (!note || !note.body.trim()) return;
        let summary: string;
        try {
          const result = await ai.chat({
            model: "fast",
            messages: [
              { role: "system", content: "Summarize the note in one short sentence." },
              { role: "user", content: `${note.title}\n\n${note.body}` },
            ],
          });
          summary = result.text.trim();
        } catch {
          // No provider configured (or all down): fall back to a plain excerpt.
          summary = note.body.slice(0, 140);
        }
        await db.run(sql`UPDATE notes SET summary = ${summary} WHERE id = ${noteId}`);
        await notify(note.user_id, { type: "notes-changed" });
        if (config.WEBHOOK_URL && config.WEBHOOK_SECRET) {
          await webhooks.send(config.WEBHOOK_URL, { type: "note.summarized", noteId, summary }, { secret: config.WEBHOOK_SECRET });
        }
        log.info("note summarized", { noteId });
      },
    },
  },

  workflows: {
    // Waits `minutes` (or until cancelled), then pings the user's open tabs.
    reminder: async ({ noteId, userId, minutes }, step) => {
      const cancelled = await step.waitForEvent("cancel", { timeout: minutes * 60 });
      if (cancelled !== null) return "cancelled";
      const title = await step.do("load-note", async () => {
        const note = await db.first<{ title: string }>(sql`SELECT title FROM notes WHERE id = ${noteId}`);
        return note?.title ?? null;
      });
      if (title === null) return "note-deleted";
      await step.do("notify", () => notify(userId, { type: "reminder", noteId, title }));
      return "sent";
    },
  },

  daemons: {
    // Keeps live counters fresh every 30 seconds for GET /api/stats.
    stats: {
      every: 30,
      async tick() {
        const row = await db.first<{ notes: number; users: number }>(
          sql`SELECT (SELECT COUNT(*) FROM notes) AS notes, (SELECT COUNT(*) FROM _plinth_users) AS users`,
        );
        return { notes: Number(row?.notes ?? 0), users: Number(row?.users ?? 0), updatedAt: new Date().toISOString() };
      },
    },
  },

  realtime: {
    // Each user has a private room "user-<id>"; only that signed-in user may join it.
    async authorize(request, room) {
      const user = await auth.getUser(request);
      return user && room === `user-${user.id}` ? { userId: user.id } : null;
    },
    // Clients only listen; ignore anything they send.
    onMessage: () => {},
  },

  schedules: {
    // Hourly: delete notes older than 90 days that have no attachment.
    prune: {
      cron: "0 * * * *",
      async run() {
        const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();
        const r = await db.run(sql`DELETE FROM notes WHERE created_at < ${cutoff} AND attachment IS NULL`);
        log.info("pruned old notes", { deleted: r.changes });
      },
    },
  },

  mcp: {
    name: "plinth-agent-notebook",
    version: "0.1.0",
    instructions: "Read and write the notebook of the user who owns MCP_OWNER_EMAIL.",
    tools: {
      list_notes: {
        description: "List the most recent notes with their summaries.",
        inputSchema: { type: "object", properties: { limit: { type: "number", minimum: 1, maximum: 50 } } },
        async handler({ limit = 10 }: { limit?: number }) {
          const owner = await mcpOwner();
          return db.query(sql`SELECT id, title, summary, created_at FROM notes WHERE user_id = ${owner.id} ORDER BY id DESC LIMIT ${Math.min(50, limit)}`);
        },
      },
      add_note: {
        description: "Add a note. It is summarized in the background.",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" }, body: { type: "string" } },
          required: ["title"],
        },
        async handler({ title, body = "" }: { title: string; body?: string }) {
          const owner = await mcpOwner();
          const note = await createNote(owner.id, title, body);
          return { id: note.id };
        },
      },
      search_notes: {
        description: "Full-text search over note titles and bodies.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        async handler({ query }: { query: string }) {
          const owner = await mcpOwner();
          const like = `%${query}%`;
          return db.query(
            sql`SELECT id, title, summary FROM notes WHERE user_id = ${owner.id} AND (title LIKE ${like} OR body LIKE ${like}) ORDER BY id DESC LIMIT 20`,
          );
        },
      },
    },
  },
});

/** MCP calls act as the user named by MCP_OWNER_EMAIL (single-owner agent setup). */
async function mcpOwner(): Promise<{ id: string }> {
  const email = getEnv("MCP_OWNER_EMAIL")?.toLowerCase();
  const row = email ? await db.first<{ id: string }>(sql`SELECT id FROM _plinth_users WHERE email = ${email}`) : null;
  if (!row) throw new Error("Set MCP_OWNER_EMAIL to the email of a signed-up user");
  return row;
}
