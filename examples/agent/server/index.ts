/**
 * Example: a small "agent notebook" that uses every primitive.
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
  workspace,
  shell,
  sandbox,
  content,
  source,
  browser,
  choices,
  ui,
  forge,
  email as mailer,
  channel,
  inbox,
  form,
  sync,
  syncRoom,
  i18n,
  type User,
  type UiNode,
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
      // Welcome mail in the visitor's language (lands in the dev outbox without a provider).
      const t = i18n.from(request);
      await mailer.send({ to: session.user.email, subject: t("welcome.subject"), text: t("welcome.body", { app: getEnv("APP_NAME") ?? "Plinth" }) });
      await channel("inbox").send({ to: session.user.id, title: t("welcome.subject"), text: t("inbox.first") });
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

    // --- Agent tools: workspace, shell, sandbox ----------------------------
    // Each user gets a persistent file tree. Notes can be exported into it, and
    // agents (or the user) work on it with a virtual shell or sandboxed code.
    "POST /api/workspace/export": async (request) => {
      const user = await auth.requireUser(request);
      const ws = workspace(`user-${user.id}`);
      const notes = await db.query<Note>(sql`SELECT * FROM notes WHERE user_id = ${user.id} ORDER BY id`);
      for (const n of notes) await ws.write(`notes/${n.id}.md`, `# ${n.title}\n\n${n.body}\n`);
      return { files: notes.length };
    },
    "GET /api/workspace": async (request) => {
      const user = await auth.requireUser(request);
      return workspace(`user-${user.id}`).list("", { recursive: true });
    },
    "POST /api/shell": async (request) => {
      const user = await auth.requireUser(request);
      const { command } = (await request.json()) as { command: string };
      return shell({ workspace: `user-${user.id}` }).exec(command);
    },
    "POST /api/sandbox": async (request) => {
      const user = await auth.requireUser(request);
      const limit = await rateLimit({ key: `sandbox:${user.id}`, limit: 30, window: 60 });
      if (!limit.ok) return tooManyRequests(limit);
      const { code } = (await request.json()) as { code: string };
      const ws = workspace(`user-${user.id}`);
      // The code sees the user's workspace files read-only and can search notes through a tool.
      return sandbox.run(code, {
        module: true,
        timeoutMs: 2000,
        files: await ws.files({ maxBytes: 200_000 }),
        tools: {
          searchNotes: async (q: string) =>
            db.query(sql`SELECT id, title FROM notes WHERE user_id = ${user.id} AND (title LIKE ${"%" + q + "%"} OR body LIKE ${"%" + q + "%"}) LIMIT 10`),
        },
      });
    },

    // --- Content, sources and browser -------------------------------------
    "POST /api/library": async (request) => {
      await auth.requireUser(request);
      const { url } = (await request.json()) as { url: string };
      const doc = await source("library").ingest(url);
      return { id: doc.id, title: doc.title };
    },
    "GET /api/library/search": async (request, { url }) => {
      await auth.requireUser(request);
      return source("library").search(url.searchParams.get("q") ?? "");
    },
    "GET /api/read": async (request, { url }) => {
      await auth.requireUser(request);
      const target = url.searchParams.get("url") ?? "";
      // A real browser when one is configured (renders JavaScript), plain fetch otherwise.
      const page = getEnv("BROWSER_CDP_URL") ? await browser.read(target) : await content.fetch(target);
      return { title: page.title, markdown: page.markdown.slice(0, 20_000) };
    },

    // --- Choices and UI -----------------------------------------------------
    // Turns an assistant message into buttons. Picking one is a UI action.
    "POST /api/choices": async (request) => {
      await auth.requireUser(request);
      const { text } = (await request.json()) as { text: string };
      const parsed = choices.parse(text);
      return parsed.choices.length ? ui.choices(parsed, "choose") : ui.text("No options found in that text.", "muted");
    },
    "GET /api/panel": async (request) => {
      const user = await auth.requireUser(request);
      return panel(user);
    },
    "GET /api/forge/accounts": async (request) => {
      const user = await auth.requireUser(request);
      return { accounts: await forge.accounts(user.id), signIn: forge.signInUrl("github", "/") };
    },

    // --- Inbox, forms, sync ---------------------------------------------------
    "GET /api/inbox": async (request) => {
      const user = await auth.requireUser(request);
      return { items: await inbox(user.id).list(), unread: await inbox(user.id).unreadCount() };
    },
    "POST /api/inbox/read": async (request) => {
      const user = await auth.requireUser(request);
      return { marked: await inbox(user.id).markRead() };
    },
    "GET /api/feedback": async (request) => {
      await auth.requireUser(request);
      return form("feedback").list();
    },
    // Server code can write into a synced collection; clients receive it on their next sync.
    "POST /api/todos/from-note/:id": async (request, { params }) => {
      const user = await auth.requireUser(request);
      const note = await ownNote(user, Number(params.id));
      return sync("todos").scope(user.id).put(`note-${note.id}`, { title: note.title, done: false });
    },
    "GET /api/hello": (request) => ({ text: i18n.from(request)("hello", { count: 3 }), locale: i18n.locale(request) }),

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
    // Comment rooms carry only "something changed" pings, so any visitor may listen;
    // inbox and sync rooms require the signed-in owner.
    async authorize(request, room) {
      if (room.startsWith("comments-")) return {};
      const user = await auth.getUser(request);
      if (!user) return null;
      if (room === `user-${user.id}` || room === `inbox-${user.id}`) return { userId: user.id };
      if (room.startsWith("sync-") && room === (await syncRoomFor(user.id))) return { userId: user.id };
      return null;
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

  ui: {
    actions: {
      async choose({ choice }: { choice: string }, { request }) {
        await auth.requireUser(request);
        return ui.text(`You picked "${choice}".`, "success");
      },
      async quickNote(_payload, { request, values }) {
        const user = await auth.requireUser(request);
        const title = String(values.title ?? "").trim();
        if (!title) return [ui.text("A title is required.", "danger"), await panel(user)];
        await createNote(user.id, title, String(values.body ?? ""));
        return panel(user);
      },
      async clearWorkspace(_payload, { request }) {
        const user = await auth.requireUser(request);
        await workspace(`user-${user.id}`).clear();
        return panel(user);
      },
    },
  },

  // "Sign in with GitHub" (and API access as the user) once GITHUB_CLIENT_ID,
  // GITHUB_CLIENT_SECRET and PLINTH_SECRET are set.
  forge: { providers: { github: {} } },

  email: {
    from: "Plinth Agent <agent@example.com>",
  },

  // Named destinations. "inbox" (in-app) is always available; set OPS_WEBHOOK_URL to
  // get feedback posted to Slack.
  channels: {
    ops: { kind: "slack" },
  },

  forms: {
    feedback: {
      fields: {
        email: { type: "email" },
        rating: { type: "select", options: ["1", "2", "3", "4", "5"], required: true },
        message: { type: "textarea", required: true, max: 2000 },
      },
      onSubmit: async (s) => {
        if (getEnv("OPS_WEBHOOK_URL")) await channel("ops").send({ title: "New feedback", text: String(s.data.message), fields: { rating: String(s.data.rating) } });
      },
    },
  },

  comments: {},

  sync: {
    collections: {
      todos: { scope: async (request) => (await auth.getUser(request))?.id ?? null, conflict: "merge" },
    },
  },

  device: true,

  i18n: {
    defaultLocale: "en",
    messages: {
      en: {
        hello: "{count, plural, one {You have # note} other {You have # notes}}",
        welcome: { subject: "Welcome to the agent notebook", body: "Thanks for signing up to {app}." },
        inbox: { first: "Your first note is one click away." },
      },
      fr: {
        hello: "{count, plural, one {Vous avez # note} other {Vous avez # notes}}",
        welcome: { subject: "Bienvenue dans le carnet d'agent", body: "Merci de vous \u00eatre inscrit sur {app}." },
        inbox: { first: "Votre premi\u00e8re note est \u00e0 un clic." },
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

function syncRoomFor(userId: string): Promise<string> {
  return syncRoom("todos", userId);
}

/** MCP calls act as the user named by MCP_OWNER_EMAIL (single-owner agent setup). */
async function mcpOwner(): Promise<{ id: string }> {
  const email = getEnv("MCP_OWNER_EMAIL")?.toLowerCase();
  const row = email ? await db.first<{ id: string }>(sql`SELECT id FROM _plinth_users WHERE email = ${email}`) : null;
  if (!row) throw new Error("Set MCP_OWNER_EMAIL to the email of a signed-up user");
  return row;
}

/** A small dashboard rendered with UI blocks; its form and button call UI actions. */
async function panel(user: User): Promise<UiNode> {
  const [count] = await db.query<{ n: number }>(sql`SELECT COUNT(*) AS n FROM notes WHERE user_id = ${user.id}`);
  const files = await workspace(`user-${user.id}`).list("", { recursive: true });
  return ui.card({
    title: "Agent panel",
    subtitle: `${count?.n ?? 0} notes, ${files.length} workspace files`,
    body: [
      ui.form({
        action: "quickNote",
        submitLabel: "Add note",
        fields: [
          { name: "title", label: "Title", kind: "text", required: true },
          { name: "body", label: "Body", kind: "textarea" },
        ],
      }),
    ],
    actions: files.length ? [ui.button({ label: "Clear workspace", action: "clearWorkspace", style: "danger" })] : [],
  });
}
