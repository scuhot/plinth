import { describe, it, expect, afterEach, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { defineServer, workflow, daemon, realtime } from "../src/index.js";
import { createTestClient, type TestClient } from "../src/testing.js";
import { setLogSink } from "../src/primitives/log.js";
import { serve } from "../src/adapters/node/server.js";
import { startBackground, createNodePlatform } from "../src/adapters/node/platform.js";

setLogSink(() => {});
let client: TestClient | null = null;
afterEach(() => {
  client?.close();
  client = null;
  vi.useRealTimers();
});

const HOUR = 3_600_000;

describe("workflow", () => {
  it("journals steps, sleeps durably and completes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const calls: string[] = [];
    const app = defineServer({
      workflows: {
        onboard: async (input: { email: string }, step) => {
          const user = await step.do("create-user", async () => (calls.push("create"), { id: "u1", email: input.email }));
          await step.sleep("cool-off", 3600);
          await step.do("send-welcome", async () => void calls.push(`welcome:${user.email}`));
          return { userId: user.id };
        },
      },
    });
    client = createTestClient(app);
    await client.fetch("/"); // activate the platform
    const wf = workflow<{ email: string }, { userId: string }>("onboard");
    const id = await wf.start({ email: "ada@example.com" });
    await client.drainQueues();
    expect((await wf.get(id))!.status).toBe("sleeping");
    expect(calls).toEqual(["create"]);

    vi.setSystemTime(new Date(Date.now() + HOUR + 1000));
    await client.drainQueues();
    const done = await wf.get(id);
    expect(done!.status).toBe("completed");
    expect(done!.output).toEqual({ userId: "u1" });
    expect(calls).toEqual(["create", "welcome:ada@example.com"]); // create ran once despite replay
    expect(done!.steps.map((s) => s.name)).toEqual(["create-user", "sleep:cool-off", "send-welcome"]);
  });

  it("waits for events and times out to null", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const app = defineServer({
      workflows: {
        approval: async (_input: null, step) => {
          const decision = await step.waitForEvent<{ ok: boolean }>("decision", { timeout: 600 });
          return decision === null ? "timed-out" : decision.payload.ok ? "approved" : "rejected";
        },
      },
    });
    client = createTestClient(app);
    await client.fetch("/");
    const wf = workflow("approval");

    const a = await wf.start(null);
    await client.drainQueues();
    expect((await wf.get(a))!.status).toBe("waiting");
    await wf.sendEvent(a, "decision", { ok: true });
    await client.drainQueues();
    expect((await wf.get(a))!.output).toBe("approved");

    const b = await wf.start(null);
    await client.drainQueues();
    vi.setSystemTime(new Date(Date.now() + 601_000));
    await client.drainQueues();
    expect((await wf.get(b))!.output).toBe("timed-out");
    expect(client.platform.queue.pending()).toBe(0);
  });

  it("retries failing steps with backoff, then fails the instance", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    let flaky = 0;
    const app = defineServer({
      workflows: {
        flaky: async (_i: null, step) => step.do("call", async () => (++flaky < 3 ? Promise.reject(new Error("503")) : "ok")),
        broken: async (_i: null, step) => step.do("call", () => Promise.reject(new Error("always")), { retries: 1 }),
      },
    });
    client = createTestClient(app);
    await client.fetch("/");
    const ok = await workflow("flaky").start(null);
    const bad = await workflow("broken").start(null);
    for (let i = 0; i < 5; i++) {
      await client.drainQueues();
      vi.setSystemTime(new Date(Date.now() + 60_000));
    }
    expect(await workflow("flaky").get(ok)).toMatchObject({ status: "completed", output: "ok" });
    expect(flaky).toBe(3);
    const failed = await workflow("broken").get(bad);
    expect(failed!.status).toBe("failed");
    expect(failed!.error).toMatch(/failed after 2 attempts/);
  });

  it("is idempotent for a caller-supplied id and supports cancel", async () => {
    const app = defineServer({ workflows: { w: async (_i: null, step) => (await step.sleep("s", 60), "done") } });
    client = createTestClient(app);
    await client.fetch("/");
    const wf = workflow("w");
    expect(await wf.start(null, { id: "order-42" })).toBe("order-42");
    await wf.start(null, { id: "order-42" });
    expect(await wf.list()).toHaveLength(1);
    await client.drainQueues();
    await wf.cancel("order-42");
    expect((await wf.get("order-42"))!.status).toBe("cancelled");
  });

  it("rejects duplicate step names in one run", async () => {
    const app = defineServer({
      workflows: { dup: async (_i: null, step) => (await step.do("x", () => 1), await step.do("x", () => 2)) },
    });
    client = createTestClient(app);
    await client.fetch("/");
    const id = await workflow("dup").start(null);
    await client.drainQueues();
    expect((await workflow("dup").get(id))!.error).toMatch(/used twice/);
  });
});

describe("daemon", () => {
  it("persists state between ticks and records errors without stopping", async () => {
    let fail = false;
    const app = defineServer({
      daemons: {
        counter: {
          every: 1,
          initialState: { n: 0 },
          tick: ({ state }: { state: { n: number } }) => {
            if (fail) throw new Error("boom");
            return { n: state.n + 1 };
          },
        },
      },
    });
    client = createTestClient(app);
    await app.runDaemon("counter", client.platform);
    await app.runDaemon("counter", client.platform);
    expect(await daemon("counter").status()).toMatchObject({ state: { n: 2 }, ticks: 2, lastError: null });
    fail = true;
    await app.runDaemon("counter", client.platform);
    expect(await daemon("counter").status()).toMatchObject({ state: { n: 2 }, ticks: 3, lastError: "boom" });
  });

  it("is driven by the Node background loop", async () => {
    const app = defineServer({ daemons: { beat: { every: 1, tick: ({ tick }) => ({ tick }) } } });
    const platform = createNodePlatform({ dir: ":memory:" });
    const stop = startBackground(platform, () => app);
    await new Promise((r) => setTimeout(r, 1400));
    await stop();
    app.activate(platform);
    const status = await daemon("beat").status();
    expect(status!.ticks).toBeGreaterThanOrEqual(2);
    platform.close();
  });

  it("rejects intervals under one second", () => {
    expect(() => defineServer({ daemons: { x: { every: 0.5, tick: () => {} } } })).toThrow(/at least 1 second/);
  });
});

describe("compress", () => {
  const big = { items: Array.from({ length: 200 }, (_, i) => ({ i, text: "lorem ipsum dolor sit amet" })) };
  const app = defineServer({ routes: { "GET /big": () => big, "GET /small": () => ({ ok: true }) } });

  it("gzips large compressible responses when accepted", async () => {
    client = createTestClient(app);
    const res = await client.fetch("/big", { headers: { "accept-encoding": "gzip, br" } });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toMatch(/Accept-Encoding/);
    expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString())).toEqual(big);
  });

  it("skips small bodies, clients without gzip and edge-compressing platforms", async () => {
    client = createTestClient(app);
    expect((await client.fetch("/small", { headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding")).toBeNull();
    expect((await client.fetch("/big")).headers.get("content-encoding")).toBeNull();
    client.platform.edgeCompression = true;
    expect((await client.fetch("/big", { headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding")).toBeNull();
  });

  it("can be disabled", async () => {
    const off = defineServer({ compress: false, routes: { "GET /big": () => big } });
    client = createTestClient(off);
    expect((await client.fetch("/big", { headers: { "accept-encoding": "gzip" } })).headers.get("content-encoding")).toBeNull();
  });
});

describe("realtime (node)", () => {
  it("broadcasts between members, tracks presence, publishes from routes and enforces authorize", async () => {
    const app = defineServer({
      realtime: {
        authorize: (request) => {
          const name = new URL(request.url).searchParams.get("name");
          return name === "mallory" ? null : { name };
        },
      },
      routes: {
        "POST /announce/:room": async (_r, { params }) => {
          await realtime.publish(params.room!, { text: "server says hi" });
          return { members: (await realtime.members(params.room!)).map((m) => m.identity.name) };
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "plinth-rt-"));
    const { server, close } = serve({ app, clientDir: dir, port: 0, host: "127.0.0.1", dataDir: join(dir, "data") });
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;

    const connect = (name: string) =>
      new Promise<{ ws: WebSocket; inbox: any[] }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime/lobby?name=${name}`);
        const inbox: any[] = [];
        ws.on("message", (m) => inbox.push(JSON.parse(m.toString())));
        ws.once("open", () => resolve({ ws, inbox }));
        ws.once("error", reject);
      });
    const settle = () => new Promise((r) => setTimeout(r, 80));

    const ada = await connect("ada");
    await settle();
    const lin = await connect("lin");
    await settle();
    expect(ada.inbox[0].type).toBe("welcome");
    expect(ada.inbox[1]).toMatchObject({ type: "join", member: { identity: { name: "lin" } } });
    expect(lin.inbox[0].members.map((m: any) => m.identity.name).sort()).toEqual(["ada", "lin"]);

    ada.ws.send(JSON.stringify({ text: "hello" }));
    await settle();
    expect(lin.inbox.at(-1)).toMatchObject({ type: "message", from: { identity: { name: "ada" } }, data: { text: "hello" } });
    expect(ada.inbox.some((m) => m.type === "message")).toBe(false); // sender is excluded

    const res = await fetch(`http://127.0.0.1:${port}/announce/lobby`, { method: "POST" });
    expect((await res.json()).members.sort()).toEqual(["ada", "lin"]);
    await settle();
    expect(ada.inbox.at(-1)).toEqual({ type: "message", from: null, data: { text: "server says hi" } });

    lin.ws.close();
    await settle();
    expect(ada.inbox.at(-1)).toMatchObject({ type: "leave", member: { identity: { name: "lin" } } });

    await expect(connect("mallory")).rejects.toThrow(/403/);
    ada.ws.close();
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
});
