/**
 * 0.5 primitives: Email, Channels, Forms, Comments, Sync, Device, i18n.
 * Browser tests (the client libraries) run when PLINTH_TEST_CDP_URL is set.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll } from "vitest";
import { createServer, type Server } from "node:http";
import {
  defineServer,
  email,
  channel,
  inbox,
  form,
  comments,
  sync,
  device,
  i18n,
  createI18n,
  auth,
  webhooks,
  browser,
  type ServerApp,
} from "../src/index.js";
import { createTestClient, type TestClient } from "../src/testing.js";
import { setPlatform } from "../src/runtime/platform.js";
import { setLogSink } from "../src/primitives/log.js";
import { setEmailFetch, renderTemplate, htmlToText } from "../src/primitives/email.js";
import { setChannelsFetch } from "../src/primitives/channels.js";
import { setFormsFetch } from "../src/primitives/forms.js";
import { parseMessage, negotiate, parseAcceptLanguage } from "../src/i18n.js";
import { toWebRequest, sendWebResponse } from "../src/adapters/node/http.js";

setLogSink(() => {});

type Call = { url: string; init: RequestInit };
function recorder(respond: (url: string, init: RequestInit) => Response = () => Response.json({ id: "prov_1" })) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return respond(String(input), init);
  }) as typeof fetch;
  return { calls, f };
}
const json = (c: Call) => JSON.parse(String(c.init.body));
const realFetch: typeof fetch = (...a) => fetch(...a);

describe("email", () => {
  const app = defineServer({
    email: {
      from: "Acme <hello@acme.test>",
      templates: {
        welcome: { subject: "Welcome, {{name}}", html: "<p>Hi {{name}}, your plan is {{{plan}}}. <a href=\"https://acme.test/start\">Start</a></p>" },
      },
    },
  });
  let client: TestClient;
  beforeEach(() => {
    client = createTestClient(app);
    app.activate(client.platform);
  });
  afterEach(() => {
    setEmailFetch(realFetch);
    client.close();
  });

  it("renders templates safely and validates messages", () => {
    expect(renderTemplate("Hi {{user.name}} {{missing}}", { user: { name: "<Ada>" } }, true)).toBe("Hi &lt;Ada&gt; ");
    expect(renderTemplate("Hi {{{raw}}}", { raw: "<b>" }, true)).toBe("Hi <b>");
    expect(htmlToText('<p>Hello</p><ul><li>One</li></ul><a href="https://x.test">Go</a>')).toBe("Hello\n- One\nGo (https://x.test)");
    const r = email.render({ to: "ada@x.test", template: "welcome", data: { name: "<Ada>", plan: "<b>Pro</b>" } });
    expect(r.subject).toBe("Welcome, <Ada>");
    expect(r.html).toContain("Hi &lt;Ada&gt;, your plan is <b>Pro</b>");
    expect(r.text).toContain("Start (https://acme.test/start)");
    expect(() => email.render({ to: "not-an-address", subject: "x", text: "y" })).toThrow(/Invalid email/);
    expect(() => email.render({ to: "a@x.test", text: "y" })).toThrow(/subject/);
    expect(() => email.render({ to: "a@x.test", template: "nope" })).toThrow(/Unknown email template/);
  });

  it("queues to the outbox when no provider is configured", async () => {
    const id = await email.send({ to: "ada@x.test", subject: "Hi", text: "Hello" });
    expect((await email.get(id))?.status).toBe("queued");
    await client.drainQueues();
    expect((await email.get(id))?.status).toBe("sent");
    const [m] = await email.outbox({ to: "ada@x.test" });
    expect(m).toMatchObject({ id, subject: "Hi", text: "Hello", from: "Acme <hello@acme.test>" });
  });

  it("sends through each provider's API", async () => {
    const cases: Array<[Record<string, string>, string, (c: Call) => void]> = [
      [{ RESEND_API_KEY: "re_1" }, "https://api.resend.com/emails", (c) => {
        expect((c.init.headers as Record<string, string>).authorization).toBe("Bearer re_1");
        expect(json(c)).toMatchObject({ from: "Acme <hello@acme.test>", to: ["ada@x.test"], subject: "Hi", text: "Hello" });
      }],
      [{ POSTMARK_SERVER_TOKEN: "pm" }, "https://api.postmarkapp.com/email", (c) => expect(json(c)).toMatchObject({ To: "ada@x.test", TextBody: "Hello", MessageStream: "outbound" })],
      [{ SENDGRID_API_KEY: "sg" }, "https://api.sendgrid.com/v3/mail/send", (c) => expect(json(c)).toMatchObject({ from: { email: "hello@acme.test", name: "Acme" }, personalizations: [{ to: [{ email: "ada@x.test" }] }] })],
      [{ MAILGUN_API_KEY: "mg", MAILGUN_DOMAIN: "mg.acme.test" }, "https://api.mailgun.net/v3/mg.acme.test/messages", (c) => {
        expect((c.init.body as URLSearchParams).get("to")).toBe("ada@x.test");
        expect((c.init.headers as Record<string, string>).authorization).toBe(`Basic ${btoa("api:mg")}`);
      }],
      [{ SES_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" }, "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails", (c) => {
        expect((c.init.headers as Record<string, string>).authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/ses\/aws4_request/);
        expect(json(c)).toMatchObject({ FromEmailAddress: "Acme <hello@acme.test>", Destination: { ToAddresses: ["ada@x.test"] } });
      }],
    ];
    for (const [env, url, check] of cases) {
      const c = createTestClient(app, env);
      app.activate(c.platform);
      const rec = recorder(() => Response.json({ id: "re_x", MessageID: "pm_x", MessageId: "ses_x" }));
      setEmailFetch(rec.f);
      const sent = await email.sendNow({ to: "ada@x.test", subject: "Hi", text: "Hello" });
      expect(sent.status).toBe("sent");
      expect(rec.calls[0]!.url).toBe(url);
      check(rec.calls[0]!);
      c.close();
    }
  });

  it("retries provider outages and gives up on rejected messages", async () => {
    const c = createTestClient(app, { RESEND_API_KEY: "re_1" });
    app.activate(c.platform);
    let n = 0;
    setEmailFetch(recorder(() => (++n < 3 ? new Response("busy", { status: 503 }) : Response.json({ id: "ok" }))).f);
    const id = await email.send({ to: "ada@x.test", subject: "Hi", text: "Hello" });
    await c.drainQueues({ ignoreDelay: true });
    expect(await email.get(id)).toMatchObject({ status: "sent", attempts: 3, providerId: "ok" });

    setEmailFetch(recorder(() => Response.json({ message: "Invalid `to` field" }, { status: 422 })).f);
    const bad = await email.send({ to: "ada@x.test", subject: "Hi", text: "Hello" });
    await c.drainQueues({ ignoreDelay: true });
    expect(await email.get(bad)).toMatchObject({ status: "failed", attempts: 1 });
    expect((await email.get(bad))!.error).toMatch(/422/);
    c.close();
  });
});

describe("channels", () => {
  const app = defineServer({
    email: { from: "bot@acme.test" },
    channels: {
      ops: { kind: "slack" },
      dev: { kind: "discord", url: "https://discord.test/hook" },
      phone: { kind: "telegram", chatId: "42" },
      team: { kind: "teams", urlEnv: "TEAMS_URL" },
      partner: { kind: "webhook" },
      admins: { kind: "email", to: ["admin@acme.test"] },
    },
  });
  const env = {
    OPS_WEBHOOK_URL: "https://hooks.slack.test/T1",
    TELEGRAM_BOT_TOKEN: "123:abc",
    TEAMS_URL: "https://teams.test/hook",
    PARTNER_WEBHOOK_URL: "https://partner.test/in",
    PARTNER_WEBHOOK_SECRET: "whsec_dGVzdHNlY3JldHRlc3RzZWNyZXQ=",
  };
  let client: TestClient;
  beforeEach(() => {
    client = createTestClient(app, env);
    app.activate(client.platform);
  });
  afterEach(() => {
    setChannelsFetch(realFetch);
    client.close();
  });

  it("formats and delivers to each kind", async () => {
    const rec = recorder(() => new Response("ok"));
    setChannelsFetch(rec.f);
    const msg = { title: "Deploy done", text: "v1.2 is live", level: "success" as const, url: "https://acme.test/r/1", fields: { env: "prod" } };
    for (const name of ["ops", "dev", "phone", "team", "partner", "admins"]) await channel(name).send(msg);
    await client.drainQueues();
    const by = (prefix: string) => rec.calls.find((c) => c.url.startsWith(prefix))!;
    expect(json(by("https://hooks.slack.test")).blocks[0].text.text).toContain("Deploy done");
    expect(json(by("https://discord.test")).embeds[0]).toMatchObject({ title: "Deploy done", color: 0x1a7f37, fields: [{ name: "env", value: "prod", inline: true }] });
    const tg = by("https://api.telegram.org/bot123:abc/sendMessage");
    expect(json(tg)).toMatchObject({ chat_id: "42", parse_mode: "MarkdownV2" });
    expect(json(tg).text).toContain("v1\\.2 is live");
    expect(json(by("https://teams.test")).attachments[0].content.type).toBe("AdaptiveCard");
    const hook = by("https://partner.test");
    const verified = await webhooks.verify(new Request("https://x/", { method: "POST", headers: hook.init.headers as Record<string, string>, body: String(hook.init.body) }), env.PARTNER_WEBHOOK_SECRET);
    expect(verified).toMatchObject({ channel: "partner", title: "Deploy done", level: "success" });
    const [mail] = await email.outbox({ to: "admin@acme.test" });
    expect(mail).toMatchObject({ subject: "Deploy done" });
    expect(mail!.text).toContain("env: prod");
  });

  it("retries failed deliveries and fails fast on configuration mistakes", async () => {
    let n = 0;
    setChannelsFetch(recorder(() => (++n < 2 ? new Response("", { status: 500 }) : new Response("ok"))).f);
    await channel("ops").send({ text: "hello" });
    await client.drainQueues({ ignoreDelay: true });
    expect(n).toBe(2);
    const noUrl = createTestClient(app, {});
    app.activate(noUrl.platform);
    await expect(channel("ops").send({ text: "x" })).rejects.toThrow(/OPS_WEBHOOK_URL/);
    await expect(channel("nope").send({ text: "x" })).rejects.toThrow(/Unknown channel/);
    await expect(channel("dev").send({ text: "x", url: "javascript:alert(1)" })).rejects.toThrow(/url/);
    noUrl.close();
  });

  it("keeps an in-app inbox per recipient", async () => {
    await channel("inbox").send({ to: "u1", title: "Export ready", text: "Your CSV is ready", url: "/exports/1" });
    await channel("inbox").send({ to: "u1", text: "Second" });
    await channel("inbox").send({ to: "u2", text: "Other user" });
    await expect(channel("inbox").send({ text: "no recipient" })).rejects.toThrow(/to/);
    const box = inbox("u1");
    expect(await box.unreadCount()).toBe(2);
    const items = await box.list();
    expect(items.map((i) => i.text)).toEqual(["Second", "Your CSV is ready"]);
    expect(await box.markRead(items[1]!.id)).toBe(1);
    expect((await box.list({ unread: true })).map((i) => i.text)).toEqual(["Second"]);
    expect(await box.markRead()).toBe(1);
    expect(await box.unreadCount()).toBe(0);
    expect(await inbox("u2").unreadCount()).toBe(1);
  });
});

describe("forms", () => {
  const app = defineServer({
    email: { from: "forms@acme.test" },
    channels: { team: { kind: "email", to: ["lead@acme.test"] } },
    forms: {
      contact: {
        fields: {
          name: { type: "text", required: true, max: 50 },
          email: { type: "email", required: true },
          topic: { type: "select", options: ["sales", "support"] },
          message: { type: "textarea", required: true },
          subscribe: { type: "checkbox" },
        },
        notify: { channel: "team", email: "team@acme.test" },
        rateLimit: { limit: 3, window: 60 },
        origins: ["https://static.acme.test"],
      },
      signup: { fields: { email: { type: "email", required: true } }, turnstile: true, redirect: "/thanks", rateLimit: false },
    },
  });
  let client: TestClient;
  beforeEach(() => {
    client = createTestClient(app, { TURNSTILE_SECRET_KEY: "ts" });
  });
  afterEach(() => {
    setFormsFetch(realFetch);
    client.close();
  });
  const post = (name: string, body: string | object, headers: Record<string, string> = {}) =>
    client.fetch(`/__plinth/forms/${name}`, {
      method: "POST",
      headers: typeof body === "string" ? { "content-type": "application/x-www-form-urlencoded", accept: "text/html", ...headers } : { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("accepts HTML form posts and redirects back", async () => {
    const res = await post("contact", "name=Ada&email=ada%40x.test&message=Hello&subscribe=on&topic=sales", { referer: "http://test.local/contact?x=1", "x-real-ip": "1.1.1.1" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/contact?x=1&submitted=contact");
    app.activate(client.platform);
    const [s] = await form("contact").list();
    expect(s).toMatchObject({ status: "new", data: { name: "Ada", email: "ada@x.test", subscribe: true, topic: "sales" }, meta: { ip: "1.1.1.1" } });
    await client.drainQueues();
    const [mail] = await email.outbox({ to: "team@acme.test" });
    expect(mail).toMatchObject({ subject: 'New "contact" submission', replyTo: "ada@x.test" });
    expect((await email.outbox({ to: "lead@acme.test" }))[0]?.text).toContain("name: Ada");
  });

  it("validates, filters spam, limits rates and checks origins", async () => {
    const bad = await post("contact", { name: "x".repeat(60), email: "nope", topic: "other" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).errors).toEqual({ name: "Must be at most 50 characters", email: "Must be an email address", topic: "Not one of the options", message: "Required" });
    const spam = await post("contact", { name: "Bot", email: "b@x.test", message: "buy", _gotcha: "http://spam" }, { "x-real-ip": "2.2.2.2" });
    expect(await spam.json()).toMatchObject({ ok: true });
    app.activate(client.platform);
    expect(await form("contact").count("spam")).toBe(1);
    expect(await form("contact").count("new")).toBe(0);
    for (let i = 0; i < 2; i++) await post("contact", { name: "A", email: "a@x.test", message: "m" }, { "x-real-ip": "2.2.2.2" });
    expect((await post("contact", { name: "A", email: "a@x.test", message: "m" }, { "x-real-ip": "2.2.2.2" })).status).toBe(429);
    expect((await post("contact", { name: "A", email: "a@x.test", message: "m" }, { origin: "https://evil.test" })).status).toBe(403);
    const cross = await post("contact", { name: "A", email: "a@x.test", message: "m" }, { origin: "https://static.acme.test", "x-real-ip": "3.3.3.3" });
    expect(cross.status).toBe(200);
    expect(cross.headers.get("access-control-allow-origin")).toBe("https://static.acme.test");
    expect((await client.fetch("/__plinth/forms/missing", { method: "POST" })).status).toBe(404);
  });

  it("verifies Turnstile tokens and manages submissions", async () => {
    setFormsFetch(recorder((_u, init) => Response.json({ success: (init.body as URLSearchParams).get("response") === "good" })).f);
    expect((await post("signup", "email=a%40x.test&cf-turnstile-response=bad")).headers.get("location")).toContain("form_error=captcha_failed");
    const ok = await post("signup", "email=a%40x.test&cf-turnstile-response=good");
    expect(ok.headers.get("location")).toBe("/thanks");
    app.activate(client.platform);
    const [s] = await form("signup").list();
    expect(await form("signup").setStatus(s!.id, "archived")).toBe(true);
    expect((await form("signup").get(s!.id))?.status).toBe("archived");
    expect(await form("signup").delete(s!.id)).toBe(true);
  });
});

describe("comments", () => {
  const make = (allowAnonymous: boolean) => defineServer({ comments: { allowAnonymous } });
  let client: TestClient;
  let app: ServerApp;
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    client.fetch(`/__plinth/comments${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  afterEach(() => client.close());

  it("threads, replies, resolves and enforces authorship", async () => {
    app = make(false);
    client = createTestClient(app);
    app.activate(client.platform);
    const ada = await auth.signUp({ email: "ada@x.test", password: "password123", data: { name: "Ada" } });
    const bob = await auth.signUp({ email: "bob@x.test", password: "password123" });
    const A = { authorization: `Bearer ${ada.token}` };
    const B = { authorization: `Bearer ${bob.token}` };
    expect((await call("POST", "", { page: "/docs", body: "hi" })).status).toBe(401);
    const created = await call("POST", "", { page: "/docs/?x=1#top", body: "Typo here", anchor: { selector: "#intro p", quote: "teh", x: 5, evil: 1 } }, A);
    expect(created.status).toBe(201);
    const c = (await created.json()) as any;
    expect(c).toMatchObject({ page: "/docs", author: { name: "Ada" }, anchor: { selector: "#intro p", quote: "teh" }, status: "open" });
    expect(c.anchor.x).toBeUndefined();
    const reply = (await (await call("POST", "", { page: "/docs", body: "Fixed", parentId: c.id }, B)).json()) as any;
    expect(reply.threadId).toBe(c.id);
    expect((await call("PATCH", `/${c.id}`, { body: "edited" }, B)).status).toBe(403);
    expect((await call("PATCH", `/${c.id}`, { status: "resolved" }, B)).status).toBe(200);
    const list = (await (await call("GET", "?page=/docs", undefined, A)).json()) as any;
    expect(list.threads).toHaveLength(1);
    expect(list.threads[0]).toMatchObject({ status: "resolved", replies: [{ body: "Fixed", author: { name: "bob" } }] });
    expect(list.me).toMatchObject({ name: "Ada" });
    expect((await call("DELETE", `/${c.id}`, undefined, B)).status).toBe(403);
    expect((await call("DELETE", `/${c.id}`, undefined, A)).status).toBe(204);
    expect(await comments.list("/docs")).toEqual([]);
    expect((await call("POST", "", { page: "/docs", body: "x" }, { ...A, origin: "https://evil.test" })).status).toBe(403);
    expect((await call("POST", "", { page: "/docs", body: "" }, A)).status).toBe(400);
  });

  it("lets anonymous visitors comment when allowed", async () => {
    app = make(true);
    client = createTestClient(app);
    const res = await call("POST", "", { page: "/", body: "Love it", name: "Visitor" });
    expect(res.status).toBe(201);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const c = (await res.json()) as any;
    expect(c.author.name).toBe("Visitor");
    expect(c.author.id).toBe(`anon:${cookie.split("=")[1]}`);
    expect((await call("DELETE", `/${c.id}`, undefined, { cookie: "plinth_commenter=someoneelse1234567890" })).status).toBe(403);
    expect((await call("DELETE", `/${c.id}`, undefined, { cookie })).status).toBe(204);
  });
});

describe("sync", () => {
  const app = defineServer({
    sync: {
      collections: {
        todos: {
          scope: async (request) => (await auth.getUser(request))?.id ?? null,
          validate: (doc) => {
            if (typeof doc.title !== "string") throw new Error("title is required");
          },
        },
        notes: { scope: () => "shared", conflict: "merge" },
        drafts: { scope: () => "shared", conflict: "client-wins" },
      },
    },
  });
  let client: TestClient;
  let H: Record<string, string>;
  beforeEach(async () => {
    client = createTestClient(app);
    app.activate(client.platform);
    const s = await auth.signUp({ email: `u${Math.random()}@x.test`, password: "password123" });
    H = { authorization: `Bearer ${s.token}`, "content-type": "application/json" };
  });
  afterEach(() => client.close());
  const push = async (collection: string, body: unknown, headers = H) => {
    const res = await client.fetch(`/__plinth/sync/${collection}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };

  it("pushes, pulls and versions documents per scope", async () => {
    const a = await push("todos", { since: 0, changes: [{ id: "t1", data: { title: "Milk" } }, { id: "t2", data: { title: "Eggs" } }] });
    expect(a.status).toBe(200);
    expect(a.body.changes.map((c: any) => [c.id, c.version])).toEqual([["t1", 1], ["t2", 2]]);
    expect(a.body.cursor).toBe(2);
    const b = await push("todos", { since: 2, changes: [{ id: "t1", data: null, base: 1 }] });
    expect(b.body.changes).toEqual([expect.objectContaining({ id: "t1", data: null, version: 3 })]);
    expect((await push("todos", { since: 0 })).body.changes.map((c: any) => c.id)).toEqual(["t2", "t1"]);
    // Another user sees nothing.
    const other = await auth.signUp({ email: "other@x.test", password: "password123" });
    expect((await push("todos", { since: 0 }, { ...H, authorization: `Bearer ${other.token}` })).body.changes).toEqual([]);
    expect((await push("todos", { since: 0 }, { "content-type": "application/json" })).status).toBe(401);
    expect((await push("todos", { since: 0, changes: [{ id: "bad id!", data: { title: "x" } }] })).status).toBe(400);
    expect(((await push("todos", { since: 0, changes: [{ id: "t3", data: { nope: 1 } }] })).status)).toBe(500);
  });

  it("detects conflicts and resolves them by the collection's rule", async () => {
    await push("todos", { since: 0, changes: [{ id: "t1", data: { title: "Milk" } }] });
    // Server-side write (e.g. a job) bumps the version.
    const me = (await (await client.fetch("/__plinth/sync/todos", { method: "POST", headers: H, body: "{}" })).json()) as any;
    expect(me.cursor).toBe(1);
    const user = (await auth.getUser(new Request("http://x", { headers: H })))!;
    await sync("todos").scope(user.id).put("t1", { title: "Milk (2 l)" });
    // Client edits from version 1: server wins by default.
    const r = await push("todos", { since: 1, changes: [{ id: "t1", data: { title: "Oat milk" }, base: 1 }] });
    expect(r.body.conflicts).toEqual(["t1"]);
    expect(r.body.changes).toEqual([expect.objectContaining({ id: "t1", data: { title: "Milk (2 l)" }, version: 2 })]);

    await push("notes", { since: 0, changes: [{ id: "n1", data: { title: "A", body: "x", tags: ["a"] } }] });
    await sync("notes").scope("shared").put("n1", { title: "A", body: "server body", tags: ["a"] });
    const merged = await push("notes", { since: 1, changes: [{ id: "n1", data: { title: "Client title", body: "x", tags: ["a"] }, base: 1 }], base: { n1: { title: "A", body: "x", tags: ["a"] } } });
    expect(merged.body.changes.at(-1).data).toEqual({ title: "Client title", body: "server body", tags: ["a"] });

    await push("drafts", { since: 0, changes: [{ id: "d1", data: { v: 1 } }] });
    await sync("drafts").scope("shared").put("d1", { v: 2 });
    const cw = await push("drafts", { since: 0, changes: [{ id: "d1", data: { v: 3 }, base: 1 }] });
    expect(cw.body.changes.at(-1)).toMatchObject({ id: "d1", data: { v: 3 } });
  });
});

describe("device", () => {
  const app = defineServer({ device: true, routes: { "GET /theme": async (request) => ({ theme: (await device.get(request, "theme")) ?? "light" }) } });
  let client: TestClient;
  beforeEach(() => (client = createTestClient(app)));
  afterEach(() => client.close());

  it("stores per-browser state that server code can read", async () => {
    expect(await (await client.fetch("/__plinth/device")).json()).toEqual({ state: {} });
    const set = await client.fetch("/__plinth/device", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme: "dark", banner: true }) });
    const cookie = set.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookie).toMatch(/^plinth_device=[A-Za-z0-9_-]{24}$/);
    expect(await (await client.fetch("/theme", { headers: { cookie } })).json()).toEqual({ theme: "dark" });
    const upd = await client.fetch("/__plinth/device", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ banner: null, __proto__: { x: 1 } }) });
    expect(upd.headers.get("set-cookie")).toBeNull();
    expect(await upd.json()).toEqual({ state: { theme: "dark" } });
    const big = await client.fetch("/__plinth/device", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ blob: "x".repeat(20_000) }) });
    expect(big.status).toBe(413);
    expect((await client.fetch("/__plinth/device", { method: "DELETE", headers: { cookie } })).status).toBe(204);
    expect(await (await client.fetch("/theme", { headers: { cookie } })).json()).toEqual({ theme: "light" });
    expect(await (await client.fetch("/theme", { headers: { cookie: "plinth_device=../../etc" } })).json()).toEqual({ theme: "light" });
  });
});

describe("i18n", () => {
  const messages = {
    en: {
      greeting: "Hello {name}",
      cart: { items: "{count, plural, =0 {Your cart is empty} one {# item} other {# items}}" },
      role: "{role, select, admin {Administrator} other {Member}}",
      place: "You finished {n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}",
      total: "Total: {amount, number, currency}",
      quoted: "Use '{braces}' like '{this}'",
      only_en: "English only",
    },
    "fr-CA": { greeting: "Bonjour {name}", cart: { items: "{count, plural, =0 {Votre panier est vide} one {# article} other {# articles}}" } },
    ru: { cart: { items: "{count, plural, one {# товар} few {# товара} many {# товаров} other {# товара}}" } },
  };
  const missing: string[] = [];
  const i = createI18n({ defaultLocale: "en", messages, onMissing: (k, l) => missing.push(`${l}:${k}`) });

  it("formats messages with plurals, selects, numbers and fallbacks", () => {
    const en = i.translator("en");
    expect(en("greeting", { name: "Ada" })).toBe("Hello Ada");
    expect([0, 1, 2].map((count) => en("cart.items", { count }))).toEqual(["Your cart is empty", "1 item", "2 items"]);
    expect(en("cart.items", { count: 1234 })).toBe("1,234 items");
    expect(en("role", { role: "admin" })).toBe("Administrator");
    expect(en("role", { role: "x" })).toBe("Member");
    expect([1, 2, 3, 11].map((n) => en("place", { n }))).toEqual(["You finished 1st", "You finished 2nd", "You finished 3rd", "You finished 11th"]);
    expect(en("total", { amount: 12.5 })).toBe("Total: $12.50");
    expect(en("quoted")).toBe("Use {braces} like {this}");
    const ru = i.translator("ru-RU");
    expect([1, 3, 5, 21].map((count) => ru("cart.items", { count }))).toEqual(["1 товар", "3 товара", "5 товаров", "21 товар"]);
    const fr = i.translator("fr-CA");
    expect(fr("greeting", { name: "Ada" })).toBe("Bonjour Ada");
    expect([0, 1, 2].map((count) => fr("cart.items", { count }))).toEqual(["Votre panier est vide", "1 article", "2 articles"]);
    expect(fr("only_en")).toBe("English only");
    expect(fr("nope.missing")).toBe("nope.missing");
    expect(missing).toEqual(["fr-CA:nope.missing"]);
    expect(i.translator("en").number(1234.5)).toBe("1,234.5");
    expect(en.list(["a", "b", "c"])).toBe("a, b, and c");
    expect(() => parseMessage("{count, plural, one {x}}")).toThrow(/other/);
    expect(() => parseMessage("Hello {name")).toThrow();
  });

  it("negotiates locales", () => {
    expect(parseAcceptLanguage("fr-CH, fr;q=0.9, en;q=0.8, *;q=0.5")).toEqual(["fr-CH", "fr", "en"]);
    expect(negotiate(["zh-Hant-TW"], ["en", "zh-TW"], "en")).toBe("zh-TW");
    expect(negotiate(["zh-TW"], ["en", "zh-TW"], "en")).toBe("zh-TW");
    expect(negotiate(["zh"], ["en", "zh-TW"], "en")).toBe("zh-TW");
    expect(negotiate(["de"], ["en", "zh-TW"], "en")).toBe("en");
  });

  it("picks the request's locale and serves bundles", async () => {
    const app = defineServer({
      i18n: { defaultLocale: "en", messages },
      routes: { "GET /hi": (request) => ({ text: i18n.from(request)("greeting", { name: "Ada" }), locale: i18n.locale(request) }) },
    });
    const client = createTestClient(app);
    expect(await (await client.fetch("/hi", { headers: { "accept-language": "fr-CA,fr;q=0.9" } })).json()).toEqual({ text: "Bonjour Ada", locale: "fr-CA" });
    expect(((await (await client.fetch("/hi?lang=en", { headers: { "accept-language": "fr-CA" } })).json()) as any).locale).toBe("en");
    expect(((await (await client.fetch("/hi", { headers: { cookie: "plinth_locale=ru" } })).json()) as any).locale).toBe("ru");
    const bundle = (await (await client.fetch("/__plinth/i18n/fr")).json()) as any;
    expect(bundle.locale).toBe("fr-CA");
    expect(bundle.messages.greeting).toBe("Bonjour {name}");
    expect(bundle.messages.only_en).toBe("English only");
    app.activate(client.platform);
    expect(i18n.for("fr").locale).toBe("fr-CA");
    expect(i18n.cookie("fr-Latn-CA")).toMatch(/^plinth_locale=fr-CA;/);
    client.close();
  });
});

describe.skipIf(!process.env.PLINTH_TEST_CDP_URL)("client libraries in a real browser", () => {
  let server: Server;
  let base: string;
  let client: TestClient;
  const bundles: Record<string, string> = {};

  beforeAll(async () => {
    const { build } = await import("esbuild");
    for (const [name, file] of Object.entries({ device: "device-client", sync: "sync-client", comments: "comments-client", i18n: "i18n" })) {
      const out = await build({ entryPoints: [new URL(`../src/${file}.ts`, import.meta.url).pathname], bundle: true, format: "iife", globalName: `Plinth_${name}`, write: false });
      bundles[name] = out.outputFiles[0]!.text;
    }
    const page = (scripts: string[], body = "") =>
      new Response(`<html><body>${body}${scripts.map((s) => `<script>${bundles[s]}</script>`).join("")}</body></html>`, { headers: { "content-type": "text/html" } });
    const app = defineServer({
      device: true,
      comments: { allowAnonymous: true },
      i18n: { defaultLocale: "en", messages: { en: { hi: "Hi {name}" }, de: { hi: "Hallo {name}" } } },
      sync: { collections: { todos: { scope: () => "everyone" } } },
      routes: {
        "GET /device": () => page(["device"]),
        "GET /sync": () => page(["sync"]),
        "GET /i18n": () => page(["i18n"]),
        "GET /article": () => page(["comments"], `<main><p id="intro">The quick brown fox jumps over the lazy dog.</p></main>`),
        "GET /theme": async (request) => ({ theme: (await device.get(request, "theme")) ?? null }),
      },
    });
    client = createTestClient(app);
    server = createServer(async (req, res) => {
      const response = (await app.fetch(toWebRequest(req), client.platform)) ?? new Response("not found", { status: 404 });
      await sendWebResponse(res, response);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(() => {
    server?.close();
    client?.close();
    setPlatform(null);
  });

  it("device, i18n, sync and comments clients work against the server", async () => {
    const session = await browser.connect({ endpoint: process.env.PLINTH_TEST_CDP_URL });
    try {
      const page = await session.newPage();
      await page.goto(`${base}/device`);
      const state = await page.evaluate(`(async () => {
        const d = Plinth_device.createDevice({ debounceMs: 10 });
        await d.ready;
        d.set("theme", "dark");
        await d.flush();
        const r = await fetch("/theme").then((r) => r.json());
        return { theme: r.theme, env: d.get("env").timezone.length > 0, local: d.get("theme") };
      })()`);
      expect(state).toEqual({ theme: "dark", env: true, local: "dark" });

      await page.goto(`${base}/i18n`);
      expect(await page.evaluate(`Plinth_i18n.loadI18n({ locale: "de-AT" }).then((t) => t("hi", { name: "Ada" }))`)).toBe("Hallo Ada");

      await page.goto(`${base}/sync`);
      const synced = await page.evaluate(`(async () => {
        localStorage.clear();
        const a = Plinth_sync.createSyncStore("todos", { storage: sessionStorage, intervalMs: 0, debounceMs: 10 });
        const mem = new Map();
        const b = Plinth_sync.createSyncStore("todos", { storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) }, intervalMs: 0 });
        a.put("t1", { title: "Milk", done: false });
        await a.sync();
        await b.sync();
        b.update("t1", { done: true });
        await b.sync();
        await a.sync();
        a.close(); b.close();
        return { a: a.get("t1"), b: b.list().length, pending: a.status.pending };
      })()`);
      expect(synced).toEqual({ a: { title: "Milk", done: true, id: "t1" }, b: 1, pending: 0 });

      await page.goto(`${base}/article`);
      await page.evaluate(`window.__cm = Plinth_comments.mountComments()`);
      await page.waitFor(".plinth-cm-btn");
      await page.click(".plinth-cm-btn");
      await page.waitFor(".plinth-cm-new textarea", { visible: true });
      await page.type(".plinth-cm-new input[name=name]", "Visitor");
      await page.type(".plinth-cm-new textarea", "Nice <b>fox</b>");
      await page.click(".plinth-cm-new button[type=submit]");
      await page.waitFor(".plinth-cm-thread");
      expect(await page.evaluate(`document.querySelector(".plinth-cm-thread").textContent`)).toContain("Nice <b>fox</b>");
      expect(await page.evaluate(`document.querySelector(".plinth-cm-btn").textContent`)).toBe("Comments (1)");
    } finally {
      await session.close();
    }
  }, 30_000);
});
