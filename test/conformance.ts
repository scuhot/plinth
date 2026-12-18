/**
 * Adapter conformance suite. Every adapter must pass the same tests against its
 * real drivers, which is what guarantees "write once, deploy anywhere".
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { setPlatform, type Platform } from "../src/runtime/platform.js";
import { resetMigrationState, setAppMigrations } from "../src/primitives/db.js";
import { db, sql, kv, blob, queue, auth, rateLimit, defineServer, workflow, daemon, workspace, shell, source, sandbox, sync, email, channel, inbox, form, comments, type ServerApp } from "../src/index.js";
import { setEmailConfig } from "../src/primitives/email.js";
import { setChannelsConfig } from "../src/primitives/channels.js";

export function runConformance(
  label: string,
  setup: () => Promise<{
    platform: Platform;
    sentMessages?: () => unknown[];
    /** Deliver every queued message (ignoring delays) to the app until the queue is empty. */
    deliverAll(app: ServerApp): Promise<void>;
    teardown(): Promise<void>;
  }>,
) {
  describe(`conformance: ${label}`, () => {
    let ctx: Awaited<ReturnType<typeof setup>>;

    beforeAll(async () => {
      ctx = await setup();
      setPlatform(ctx.platform);
      resetMigrationState();
      setAppMigrations([
        { name: "001_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)" },
      ]);
    });
    afterAll(async () => {
      setPlatform(null);
      resetMigrationState();
      setAppMigrations([]);
      await ctx.teardown();
    });

    it("db: migrations, insert, query, tagged template, batch", async () => {
      const r = await db.run("INSERT INTO notes (title) VALUES (?)", ["first"]);
      expect(r.changes).toBe(1);
      const title = "second";
      await db.run(sql`INSERT INTO notes (title, done) VALUES (${title}, ${true})`);
      const rows = await db.query<{ title: string; done: number }>("SELECT title, done FROM notes ORDER BY id");
      expect(rows).toEqual([
        { title: "first", done: 0 },
        { title: "second", done: 1 },
      ]);
      await db.batch([sql`INSERT INTO notes (title) VALUES (${"a"})`, sql`INSERT INTO notes (title) VALUES (${"b"})`]);
      const count = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notes");
      expect(Number(count!.n)).toBe(4);
      const returning = await db.first<{ id: number }>("INSERT INTO notes (title) VALUES (?) RETURNING id", ["r"]);
      expect(Number(returning!.id)).toBeGreaterThan(0);
    });

    it("db: batch is atomic", async () => {
      const before = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notes");
      await expect(
        db.batch([sql`INSERT INTO notes (title) VALUES (${"ok"})`, { sql: "INSERT INTO notes (missing) VALUES (1)", params: [] }]),
      ).rejects.toThrow();
      const after = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notes");
      expect(Number(after!.n)).toBe(Number(before!.n));
    });

    it("kv: set, get, has, delete, list with prefix, cached", async () => {
      await kv.set("user:1", { name: "Ada" });
      await kv.set("user:2", { name: "Lin" });
      await kv.set("other", 1);
      expect(await kv.get("user:1")).toEqual({ name: "Ada" });
      expect(await kv.has("user:2")).toBe(true);
      const listed = await kv.list({ prefix: "user:" });
      expect(listed.keys.sort()).toEqual(["user:1", "user:2"]);
      await kv.delete("user:1");
      expect(await kv.get("user:1")).toBeNull();
      let calls = 0;
      const compute = async () => ++calls;
      expect(await kv.cached("c", 120, compute)).toBe(1);
      expect(await kv.cached("c", 120, compute)).toBe(1);
    });

    it("blob: put, get, head, list, toResponse, delete", async () => {
      const meta = await blob.put("docs/hello.txt", "hello world", { metadata: { owner: "ada" } });
      expect(meta.size).toBe(11);
      await blob.put("docs/data.json", JSON.stringify({ a: 1 }), { contentType: "application/json" });
      await blob.put("img/x.bin", new Uint8Array([1, 2, 3]));
      const got = await blob.get("docs/hello.txt");
      expect(got!.text()).toBe("hello world");
      expect(got!.metadata).toEqual({ owner: "ada" });
      expect(got!.contentType).toContain("text/plain");
      expect((await blob.get("docs/data.json"))!.json()).toEqual({ a: 1 });
      const res = (await blob.get("img/x.bin"))!.toResponse();
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      expect((await blob.head("docs/hello.txt"))!.size).toBe(11);
      const listed = await blob.list({ prefix: "docs/" });
      expect(listed.items.map((i) => i.key).sort()).toEqual(["docs/data.json", "docs/hello.txt"]);
      await blob.delete("docs/hello.txt");
      expect(await blob.get("docs/hello.txt")).toBeNull();
      await expect(blob.put("../escape", "x")).rejects.toThrow(/Invalid blob key/);
    });

    it("queue: send is accepted by the driver", async () => {
      await queue("emails").send({ to: "a@example.com" });
      if (ctx.sentMessages) expect(ctx.sentMessages()).toContainEqual({ queue: "emails", body: { to: "a@example.com" } });
    });

    it("rate limit: exact counting with one atomic upsert", async () => {
      const key = `ip:${Math.random()}`;
      const results = [];
      for (let i = 0; i < 4; i++) results.push(await rateLimit({ key, limit: 3, window: 60 }));
      expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
      expect(results[2]!.remaining).toBe(0);
    });

    it("auth: sign up, sign in, session lookup, sign out", async () => {
      const s = await auth.signUp({ email: "Ada@Example.com", password: "correct horse" });
      expect(s.user.email).toBe("ada@example.com");
      await expect(auth.signUp({ email: "ada@example.com", password: "another one" })).rejects.toMatchObject({ code: "email_taken" });
      await expect(auth.signIn({ email: "ada@example.com", password: "wrong pass" })).rejects.toMatchObject({ code: "invalid_credentials" });
      const s2 = await auth.signIn({ email: "ada@example.com", password: "correct horse" });
      const req = new Request("http://x/", { headers: { authorization: `Bearer ${s2.token}` } });
      expect((await auth.getUser(req))!.id).toBe(s.user.id);
      const cookieReq = new Request("http://x/", { headers: { cookie: auth.cookie(s).split(";")[0]! } });
      expect((await auth.getUser(cookieReq))!.email).toBe("ada@example.com");
      await auth.signOut(req);
      expect(await auth.getUser(req)).toBeNull();
    });

    it("workflow: steps, events and completion on this database and queue", async () => {
      let sideEffects = 0;
      const app = defineServer({
        workflows: {
          order: async (input: { sku: string }, step) => {
            const reserved = await step.do("reserve", async () => (sideEffects++, `res-${input.sku}`));
            const paid = await step.waitForEvent<{ amount: number }>("paid", { timeout: 3600 });
            await step.do("ship", async () => void sideEffects++);
            return { reserved, amount: paid?.payload.amount ?? null };
          },
        },
      });
      await app.fetch(new Request("http://x/"), ctx.platform);
      const wf = workflow("order");
      const id = await wf.start({ sku: "A1" });
      await ctx.deliverAll(app);
      expect((await wf.get(id))!.status).toBe("waiting");
      await wf.sendEvent(id, "paid", { amount: 42 });
      await ctx.deliverAll(app);
      const done = await wf.get(id);
      expect(done).toMatchObject({ status: "completed", output: { reserved: "res-A1", amount: 42 } });
      expect(sideEffects).toBe(2);
    });

    it("daemon: state persists on this database", async () => {
      const app = defineServer({ daemons: { d: { every: 5, initialState: 0, tick: ({ state }) => (state as number) + 1 } } });
      await app.runDaemon("d", ctx.platform);
      await app.runDaemon("d", ctx.platform);
      expect(await daemon("d").status()).toMatchObject({ state: 2, ticks: 2 });
    });

    it("workspace + virtual shell: file tree on this blob store and database", async () => {
      const ws = workspace(`conf-${Date.now()}`);
      await ws.write("src/a.ts", "export const a = 1;\n");
      await ws.write("src/lib/b.ts", "export const b = 2;\n");
      await ws.write("README.md", "# Title\n");
      expect((await ws.list()).map((e) => `${e.type}:${e.path}`)).toEqual(["file:README.md", "dir:src"]);
      expect(await ws.glob("**/*.ts")).toEqual(["src/a.ts", "src/lib/b.ts"]);
      await ws.move("src/lib", "lib");
      expect(await ws.read("lib/b.ts")).toBe("export const b = 2;\n");
      const sh = shell({ workspace: ws });
      const r = await sh.exec("cd src && grep -n const *.ts | wc -l && cat ../README.md");
      expect(r).toEqual({ stdout: "1\n# Title\n", stderr: "", exitCode: 0 });
      await ws.clear();
      expect(await ws.list("", { recursive: true })).toEqual([]);
    });

    it("source: full-text search (FTS5) on this database", async () => {
      const lib = source(`conf-${Date.now()}`);
      await lib.add({ id: "durable", title: "Durable workflows", text: "Workflows persist every step so they survive restarts.\n\nSleeping for days is cheap." });
      await lib.add({ id: "queues", title: "Queues", text: "Background jobs with retries and exponential backoff." });
      const hits = await lib.search("restart steps");
      expect(hits.map((h) => h.id)).toEqual(["durable"]);
      expect(hits[0]!.snippet).toContain("**");
      expect((await lib.search("retri")).map((h) => h.id)).toEqual(["queues"]);
      await lib.remove("queues");
      expect(await lib.search("backoff")).toEqual([]);
      expect(await lib.count()).toBe(1);
    });

    it("sandbox: isolated code with host tools", async () => {
      const r = await sandbox.run("export default (await tools.count()) + input.n", {
        module: true,
        input: { n: 1 },
        tools: { count: async () => Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM notes"))!.n) },
      });
      expect(r.ok).toBe(true);
      expect(typeof r.value).toBe("number");
    });

    it("sync, email outbox, inbox, comments: 0.5 storage on this database", async () => {
      const scope = sync("conf").scope(`s-${Date.now()}`);
      const a = await scope.put("a", { n: 1 });
      const b = await scope.put("b", { n: 2 });
      expect(b.version).toBe(a.version + 1);
      const pushed = await scope.push([{ id: "a", data: { n: 10 }, base: a.version }, { id: "b", data: { n: 20 }, base: 0 }]);
      expect(pushed.conflicts).toEqual(["b"]);
      expect((await scope.changes(b.version)).changes.map((c) => [c.id, c.data])).toEqual([["a", { n: 10 }]]);
      await scope.delete("a");
      expect((await scope.list()).map((d) => d.id)).toEqual(["b"]);

      setEmailConfig({ from: "conf@acme.test" });
      setChannelsConfig({});
      const id = await email.sendNow({ to: "x@acme.test", subject: "Conformance", text: "ok" });
      expect(id.status).toBe("sent");
      expect((await email.outbox({ to: "x@acme.test" }))[0]?.subject).toBe("Conformance");
      const who = `u-${Date.now()}`;
      await channel("inbox").send({ to: who, text: "hello" });
      expect(await inbox(who).unreadCount()).toBe(1);
      const c = await comments.add({ page: "/conf", body: "Looks good", author: { id: who, name: "Conf" } });
      expect((await comments.list("/conf"))[0]?.id).toBe(c.id);
      expect(await form("conf").count()).toBe(0);
    });

    it("router: the same app answers identically", async () => {
      const app = defineServer({
        migrations: [
          { name: "001_notes", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)" },
        ],
        routes: {
          "GET /api/notes/:id": async (_req, { params }) => db.first("SELECT title FROM notes WHERE id = ?", [Number(params.id)]),
        },
      });
      const res = await app.fetch(new Request("http://x/api/notes/1"), ctx.platform);
      expect(await res!.json()).toEqual({ title: "first" });
      expect(await app.fetch(new Request("http://x/elsewhere"), ctx.platform)).toBeNull();
    });
  });
}
