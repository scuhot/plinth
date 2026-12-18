import { describe, it, expect, afterEach } from "vitest";
import {
  defineServer,
  HttpError,
  defineEnv,
  e,
  webhooks,
  ai,
  auth,
  db,
  kv,
  queue,
  rateLimit,
  tooManyRequests,
  parseCron,
  cronMatches,
  log,
} from "../src/index.js";
import { createTestClient, type TestClient } from "../src/testing.js";
import { setAiFetch } from "../src/primitives/ai.js";
import { setLogSink } from "../src/primitives/log.js";
import { createWorker } from "../src/adapters/cloudflare/index.js";
import { createNodePlatform } from "../src/adapters/node/platform.js";

let client: TestClient | null = null;
afterEach(() => {
  client?.close();
  client = null;
  setAiFetch((...a) => fetch(...a));
});
setLogSink(() => {});

describe("cron", () => {
  it("matches common expressions in UTC", () => {
    const at = (iso: string) => new Date(iso);
    expect(cronMatches("*/5 * * * *", at("2026-12-17T10:15:00Z"))).toBe(true);
    expect(cronMatches("*/5 * * * *", at("2026-12-17T10:16:00Z"))).toBe(false);
    expect(cronMatches("0 9 * * 1-5", at("2026-12-17T09:00:00Z"))).toBe(true); // Thursday
    expect(cronMatches("0 9 * * 1-5", at("2026-12-19T09:00:00Z"))).toBe(false); // Saturday
    expect(cronMatches("0 0 1 * *", at("2027-01-01T00:00:00Z"))).toBe(true);
    expect(cronMatches("0 0 * * 7", at("2026-12-20T00:00:00Z"))).toBe(true); // Sunday as 7
    expect(cronMatches("30 8 1,15 * *", at("2026-12-15T08:30:00Z"))).toBe(true);
  });
  it("rejects invalid expressions", () => {
    expect(() => parseCron("* * * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/Invalid cron/);
  });
});

describe("router", () => {
  const app = defineServer({
    routes: {
      "GET /api/items/:id": (_r, { params }) => ({ id: params.id }),
      "GET /api/items/special": () => ({ special: true }),
      "POST /api/items": async (r) => Response.json(await r.json(), { status: 201 }),
      "GET /api/text": () => "plain",
      "GET /api/empty": () => null,
      "GET /api/teapot": () => {
        throw new HttpError(418, "teapot");
      },
      "GET /api/boom": () => {
        throw new Error("secret detail");
      },
      "GET /files/*": (_r, { params }) => ({ rest: params["*"] }),
      "/api/any": (r) => ({ method: r.method }),
    },
  });

  it("routes by method and path, specific paths first", async () => {
    client = createTestClient(app);
    expect(await (await client.fetch("/api/items/42")).json()).toEqual({ id: "42" });
    expect(await (await client.fetch("/api/items/special")).json()).toEqual({ special: true });
    const created = await client.fetch("/api/items", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(created.status).toBe(201);
    expect(await (await client.fetch("/api/text")).text()).toBe("plain");
    expect((await client.fetch("/api/empty")).status).toBe(204);
    expect(await (await client.fetch("/files/a/b/c.txt")).json()).toEqual({ rest: "a/b/c.txt" });
    expect(await (await client.fetch("/api/any", { method: "DELETE" })).json()).toEqual({ method: "DELETE" });
  });

  it("maps errors to status codes without leaking internals", async () => {
    client = createTestClient(app);
    expect((await client.fetch("/api/teapot")).status).toBe(418);
    const boom = await client.fetch("/api/boom");
    expect(boom.status).toBe(500);
    expect(await boom.text()).not.toContain("secret detail");
    expect((await client.fetch("/api/items", { method: "GET" })).status).toBe(405);
    expect((await client.fetch("/nope")).status).toBe(404);
  });

  it("returns 401 for requireUser without a session", async () => {
    const authApp = defineServer({ routes: { "GET /me": async (r) => auth.requireUser(r) } });
    client = createTestClient(authApp);
    expect((await client.fetch("/me")).status).toBe(401);
  });
});

describe("env", () => {
  it("parses, defaults and validates", async () => {
    const config = defineEnv({
      NAME: e.string(),
      COUNT: e.number().default(5),
      DEBUG: e.boolean().optional(),
      MODE: e.enum(["a", "b"] as const),
    });
    const app = defineServer({ env: config, routes: { "GET /": () => ({ ...config }) } });
    client = createTestClient(app, { NAME: "x", DEBUG: "true", MODE: "b" });
    expect(await (await client.fetch("/")).json()).toEqual({ NAME: "x", COUNT: 5, DEBUG: true, MODE: "b" });
  });
  it("fails loudly on missing required values", async () => {
    const config = defineEnv({ REQUIRED_KEY: e.string() });
    const app = defineServer({ env: config, routes: { "GET /": () => "ok" } });
    client = createTestClient(app, {});
    expect((await client.fetch("/")).status).toBe(500);
  });
});

describe("queue + schedule (node driver)", () => {
  it("delivers messages and retries failures with backoff", async () => {
    const seen: Array<{ n: number; attempt: number }> = [];
    const app = defineServer({
      queues: {
        work: {
          maxRetries: 2,
          handler: (body: { n: number }, { attempt }) => {
            seen.push({ n: body.n, attempt });
            if (body.n === 2 && attempt < 3) throw new Error("flaky");
          },
        },
      },
      routes: { "POST /enqueue": async () => (await queue("work").sendBatch([{ n: 1 }, { n: 2 }]), { ok: true }) },
    });
    client = createTestClient(app);
    await client.fetch("/enqueue", { method: "POST" });
    await client.drainQueues({ ignoreDelay: true });
    expect(seen.filter((s) => s.n === 1)).toEqual([{ n: 1, attempt: 1 }]);
    expect(seen.filter((s) => s.n === 2).map((s) => s.attempt)).toEqual([1, 2, 3]);
    expect(client.platform.queue.pending()).toBe(0);
  });

  it("drops messages after maxRetries", async () => {
    let calls = 0;
    const app = defineServer({
      queues: {
        bad: {
          maxRetries: 1,
          handler: () => {
            calls++;
            throw new Error("always");
          },
        },
      },
    });
    client = createTestClient(app);
    await app.fetch(new Request("http://x/"), client.platform); // activate platform
    await queue("bad").send({});
    await client.drainQueues({ ignoreDelay: true });
    expect(calls).toBe(2);
    expect(client.platform.queue.pending()).toBe(0);
  });

  it("runs schedules by cron match and by name", async () => {
    const runs: string[] = [];
    const app = defineServer({
      schedules: {
        cleanup: { cron: "0 3 * * *", run: ({ name }) => void runs.push(name) },
        often: { cron: "*/10 * * * *", run: ({ name }) => void runs.push(name) },
      },
    });
    client = createTestClient(app);
    await app.runSchedules(client.platform, { when: new Date("2026-12-17T03:00:00Z") });
    expect(runs.sort()).toEqual(["cleanup", "often"]);
    await client.runSchedule("cleanup");
    expect(runs.filter((r) => r === "cleanup")).toHaveLength(2);
  });
});

describe("rate limit", () => {
  it("builds a 429 response with standard headers", async () => {
    const app = defineServer({
      routes: {
        "GET /limited": async (r) => {
          const result = await rateLimit({ key: r.headers.get("x-ip") ?? "anon", limit: 2, window: 60 });
          return result.ok ? { ok: true } : tooManyRequests(result);
        },
      },
    });
    client = createTestClient(app);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await client.fetch("/limited", { headers: { "x-ip": "1.2.3.4" } })).status);
    expect(statuses).toEqual([200, 200, 429]);
    const res = await client.fetch("/limited", { headers: { "x-ip": "1.2.3.4" } });
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(res.headers.get("ratelimit-remaining")).toBe("0");
  });
});

describe("webhooks", () => {
  it("signs and verifies per Standard Webhooks", async () => {
    const secret = webhooks.generateSecret();
    const body = JSON.stringify({ type: "note.created", id: 1 });
    const headers = await webhooks.sign(body, secret);
    expect(headers["webhook-signature"]).toMatch(/^v1,/);
    const ok = await webhooks.verify(new Request("http://x", { method: "POST", headers, body }), secret);
    expect(ok).toEqual({ type: "note.created", id: 1 });
    await expect(
      webhooks.verify(new Request("http://x", { method: "POST", headers, body: body + " " }), secret),
    ).rejects.toThrow(/Invalid webhook signature/);
    const old = await webhooks.sign(body, secret, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    await expect(webhooks.verify(new Request("http://x", { method: "POST", headers: old, body }), secret)).rejects.toThrow(
      /tolerance/,
    );
  });

  it("matches the Standard Webhooks reference test vector", async () => {
    // From the standard-webhooks reference implementation tests.
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const headers = await webhooks.sign('{"test": 2432232314}', secret, {
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestamp: 1614265330,
    });
    expect(headers["webhook-signature"]).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("delivers queued webhooks with retries", async () => {
    const received: Request[] = [];
    let fail = true;
    const server = await import("node:http").then(({ createServer }) =>
      createServer((req, res) => {
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => {
          received.push(new Request("http://x", { method: "POST", headers: req.headers as any, body: data }));
          res.statusCode = fail ? 500 : 200;
          fail = false;
          res.end();
        });
      }),
    );
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as any).port;
    const secret = webhooks.generateSecret();
    const app = defineServer({
      routes: { "POST /emit": async () => ({ id: await webhooks.send(`http://127.0.0.1:${port}/hook`, { hello: "world" }, { secret }) }) },
    });
    client = createTestClient(app);
    await client.fetch("/emit", { method: "POST" });
    await client.drainQueues({ ignoreDelay: true });
    server.close();
    expect(received).toHaveLength(2);
    expect(await webhooks.verify(received[1]!, secret)).toEqual({ hello: "world" });
    expect(received[0]!.headers.get("webhook-id")).toBe(received[1]!.headers.get("webhook-id"));
  });
});

describe("mcp", () => {
  const app = defineServer({
    mcp: {
      name: "notes",
      version: "1.0.0",
      tools: {
        add: {
          description: "Add two numbers",
          inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
          handler: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
        },
        fail: { description: "Always fails", handler: () => Promise.reject(new Error("nope")) },
      },
    },
  });
  const rpc = (c: TestClient, body: unknown, headers: Record<string, string> = {}) =>
    c.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("speaks MCP over Streamable HTTP", async () => {
    client = createTestClient(app);
    const init = await (await rpc(client, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.serverInfo).toEqual({ name: "notes", version: "1.0.0" });
    expect((await rpc(client, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await (await rpc(client, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    expect(list.result.tools.map((t: any) => t.name)).toEqual(["add", "fail"]);
    const call = await (await rpc(client, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "add", arguments: { a: 2, b: 3 } } })).json();
    expect(call.result.structuredContent).toEqual({ sum: 5 });
    const failed = await (await rpc(client, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fail" } })).json();
    expect(failed.result.isError).toBe(true);
    const unknown = await (await rpc(client, { jsonrpc: "2.0", id: 5, method: "nope" })).json();
    expect(unknown.error.code).toBe(-32601);
  });

  it("requires the bearer token when MCP_TOKEN is set", async () => {
    client = createTestClient(app, { MCP_TOKEN: "s3cret" });
    expect((await rpc(client, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await rpc(client, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer s3cret" })).status).toBe(200);
  });
});

describe("ai gateway", () => {
  const app = defineServer({
    ai: { models: { smart: ["openai/gpt-x", "groq/llama-y"] }, timeoutMs: 1000 },
    routes: { "POST /ask": async () => (await ai.chat({ model: "smart", messages: [{ role: "user", content: "hi" }] })) as any },
  });

  it("falls back to the next target on retryable errors", async () => {
    const calls: string[] = [];
    setAiFetch(async (url, init) => {
      const body = JSON.parse(String(init!.body));
      calls.push(`${url} ${body.model} ${(init!.headers as any).authorization}`);
      if (String(url).includes("api.openai.com")) return new Response("overloaded", { status: 503 });
      return Response.json({ choices: [{ message: { role: "assistant", content: "hello" } }], usage: { total_tokens: 3 } });
    });
    client = createTestClient(app, { OPENAI_API_KEY: "k1", GROQ_API_KEY: "k2" });
    const res = await (await client.fetch("/ask", { method: "POST" })).json();
    expect(res.text).toBe("hello");
    expect(res.target).toBe("groq/llama-y");
    expect(calls).toEqual([
      "https://api.openai.com/v1/chat/completions gpt-x Bearer k1",
      "https://api.groq.com/openai/v1/chat/completions llama-y Bearer k2",
    ]);
  });

  it("skips providers without a key and stops on non-retryable errors", async () => {
    let calls = 0;
    setAiFetch(async () => {
      calls++;
      return new Response("bad request", { status: 400 });
    });
    client = createTestClient(app, { GROQ_API_KEY: "k2" });
    const res = await client.fetch("/ask", { method: "POST" });
    expect(res.status).toBe(502);
    expect(calls).toBe(1);
  });

  it("exposes an OpenAI-compatible endpoint", async () => {
    setAiFetch(async () => Response.json({ id: "x", choices: [{ message: { role: "assistant", content: "ok" } }] }));
    const gw = defineServer({ ai: { models: { default: ["openai/m"] } }, routes: { "POST /v1/chat/completions": (r) => ai.handle(r) } });
    client = createTestClient(gw, { OPENAI_API_KEY: "k" });
    const res = await client.fetch("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "x" }] }),
    });
    expect(res.headers.get("x-plinth-ai-target")).toBe("openai/m");
    expect((await res.json()).choices[0].message.content).toBe("ok");
  });
});

describe("cloudflare worker handlers", () => {
  it("routes queue batches to named queues and retries with backoff", async () => {
    const got: unknown[] = [];
    const app = defineServer({
      queues: {
        a: (b) => void got.push(b),
        b: { maxRetries: 1, handler: () => Promise.reject(new Error("x")) },
      },
    });
    const worker = createWorker(app);
    const nodePlatform = createNodePlatform({ dir: ":memory:" });
    // D1/KV are not touched by these handlers; give the platform an in-memory DB for migrations.
    const env = { PLINTH_DB: fakeD1(nodePlatform) };
    const acks: string[] = [];
    const msg = (id: string, body: unknown, attempts: number) => ({
      id,
      body,
      attempts,
      timestamp: new Date(),
      ack: () => acks.push(`ack:${id}`),
      retry: (o?: { delaySeconds?: number }) => acks.push(`retry:${id}:${o?.delaySeconds}`),
    });
    await worker.queue(
      { queue: "q", messages: [msg("1", { queue: "a", body: 7 }, 1), msg("2", { queue: "b", body: 0 }, 1), msg("3", { queue: "b", body: 0 }, 2)] } as any,
      env,
      { waitUntil() {}, passThroughOnException() {} } as any,
    );
    expect(got).toEqual([7]);
    expect(acks).toEqual(["ack:1", "retry:2:2", "ack:3"]);
    nodePlatform.close();
  });

  it("dispatches cron triggers by expression and falls back to static assets", async () => {
    const ran: string[] = [];
    const app = defineServer({
      schedules: { nightly: { cron: "0 3 * * *", run: () => void ran.push("nightly") } },
      routes: { "GET /api/ok": () => ({ ok: true }) },
    });
    const worker = createWorker(app);
    const nodePlatform = createNodePlatform({ dir: ":memory:" });
    const env = {
      PLINTH_DB: fakeD1(nodePlatform),
      ASSETS: { fetch: async () => new Response("<html>", { headers: { "content-type": "text/html" } }) },
    };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
    await worker.scheduled({ cron: "0 3 * * *", scheduledTime: Date.now(), noRetry() {} } as any, env, ctx);
    expect(ran).toEqual(["nightly"]);
    expect(await (await worker.fetch(new Request("http://x/api/ok"), env, ctx)).json()).toEqual({ ok: true });
    expect(await (await worker.fetch(new Request("http://x/"), env, ctx)).text()).toBe("<html>");
    nodePlatform.close();
  });
});

/** Minimal D1-shaped wrapper over the node SQLite driver, enough for migrations in handler tests. */
function fakeD1(p: ReturnType<typeof createNodePlatform>) {
  const stmt = (sql: string, params: any[] = []) => ({
    sql,
    params,
    bind: (...ps: any[]) => stmt(sql, ps),
    all: async () => ({ results: await p.db.all(sql, params) }),
    run: async () => {
      const r = await p.db.run(sql, params);
      return { meta: { changes: r.changes, last_row_id: r.lastRowId } };
    },
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => p.db.batch(stmts.map((s) => ({ sql: s.sql, params: s.params }))),
  };
}

// Keep imported-but-unused primitives referenced so the public surface stays type-checked here.
void [db, kv, log];
