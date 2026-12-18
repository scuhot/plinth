// Fixture used by the build tests: every primitive that serverless adapters support.
import { defineServer, db, sql, kv, blob, queue, workflow, auth, sandbox } from "plinthjs";

export default defineServer({
  migrations: [{ name: "001_items", sql: "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0)" }],
  routes: {
    "GET /api/ping": () => ({ pong: true }),
    // Loads the sandbox engine from the .wasm file shipped next to the bundle.
    "GET /api/sandbox": async () => sandbox.run("6 * 7"),
    "POST /api/items": async (request) => {
      const { name } = (await request.json()) as { name: string };
      const item = await db.first<{ id: number }>(sql`INSERT INTO items (name) VALUES (${name}) RETURNING id`);
      await kv.set(`item:${item!.id}`, { name });
      await blob.put(`items/${item!.id}.txt`, name);
      await queue("process").send({ id: item!.id });
      return Response.json(item, { status: 201 });
    },
    "GET /api/items/:id": async (_r, { params }) => ({
      row: await db.first(sql`SELECT * FROM items WHERE id = ${Number(params.id)}`),
      kv: await kv.get(`item:${params.id}`),
      blob: (await blob.get(`items/${params.id}.txt`))?.text() ?? null,
    }),
    "POST /api/flows": async () => ({ id: await workflow("flow").start({ n: 2 }) }),
    "GET /api/flows/:id": async (_r, { params }) => workflow("flow").get(params.id!),
    "POST /api/signup": async (request) => {
      const s = await auth.signUp((await request.json()) as { email: string; password: string });
      return Response.json({ id: s.user.id }, { headers: { "set-cookie": auth.cookie(s) } });
    },
  },
  queues: {
    process: async ({ id }: { id: number }) => {
      await db.run(sql`UPDATE items SET processed = 1 WHERE id = ${id}`);
    },
  },
  workflows: {
    flow: async ({ n }: { n: number }, step) => {
      const a = await step.do("double", () => n * 2);
      return { result: await step.do("plus-one", () => a + 1) };
    },
  },
  schedules: { nightly: { cron: "0 3 * * *", run: () => {} } },
});
