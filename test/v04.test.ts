/**
 * 0.4 primitives: Workspace, Shell, Sandbox, Content / Source, Browser, Choices, UI, Forge.
 * Browser tests run when PLINTH_TEST_CDP_URL points at a Chrome DevTools endpoint.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import {
  defineServer,
  workspace,
  shell,
  sandbox,
  content,
  source,
  browser,
  choices,
  ui,
  forge,
  db,
  sql,
  auth,
  WorkspacePathError,
  type UiNode,
} from "../src/index.js";
import { createTestClient, type TestClient } from "../src/testing.js";
import { setPlatform } from "../src/runtime/platform.js";
import { setLogSink } from "../src/primitives/log.js";
import { setAiFetch } from "../src/primitives/ai.js";
import { setForgeFetch } from "../src/primitives/forge.js";
import { parse as parseShell } from "../src/primitives/shell.js";
import { chunkText, ftsQuery } from "../src/primitives/content.js";

setLogSink(() => {});

function serve(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void) {
  return new Promise<{ url: string; server: Server }>((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as any).port}`, server }));
  });
}

/** Activates a fresh in-memory platform so primitives can be called directly. */
function usePlatform(app = defineServer({}), env: Record<string, string> = {}) {
  let client: TestClient;
  beforeEach(async () => {
    client = createTestClient(app, env);
    app.activate(client.platform);
  });
  afterAll(() => {
    client?.close();
    setPlatform(null);
  });
  return () => client;
}

describe("workspace", () => {
  usePlatform();

  it("writes, reads, lists, globs, copies, moves and deletes", async () => {
    const ws = workspace("w1");
    await ws.write("docs/a.md", "# A");
    await ws.write("docs/deep/b.md", "# B");
    await ws.write("data.json", '{"x":1}');
    expect(await ws.read("./docs//a.md")).toBe("# A");
    expect(await ws.read("missing.txt")).toBeNull();
    expect((await ws.list()).map((e) => e.path)).toEqual(["data.json", "docs"]);
    expect((await ws.list("docs")).map((e) => `${e.type}:${e.path}`)).toEqual(["file:docs/a.md", "dir:docs/deep"]);
    expect(await ws.glob("docs/**/*.md")).toEqual(["docs/a.md", "docs/deep/b.md"]);
    expect(await ws.glob("*.{json,md}")).toEqual(["data.json"]);
    expect((await ws.stat("docs"))?.type).toBe("dir");
    await ws.copy("docs", "backup");
    await ws.move("docs/deep", "deeper");
    expect(await ws.read("deeper/b.md")).toBe("# B");
    expect(await ws.exists("docs/deep/b.md")).toBe(false);
    expect(await ws.read("backup/deep/b.md")).toBe("# B");
    await expect(ws.delete("backup")).rejects.toThrow(/directory/);
    expect(await ws.delete("backup", { recursive: true })).toBe(2);
    await ws.append("log.txt", "one\n");
    await ws.append("log.txt", "two\n");
    expect(await ws.read("log.txt")).toBe("one\ntwo\n");
    expect(Object.keys(await ws.files({ glob: "**/*.md" }))).toEqual(["deeper/b.md", "docs/a.md"]);
  });

  it("keeps workspaces apart and rejects paths that escape", async () => {
    await workspace("a").write("x.txt", "a");
    expect(await workspace("b").read("x.txt")).toBeNull();
    await expect(workspace("a").write("../b/x.txt", "evil")).rejects.toBeInstanceOf(WorkspacePathError);
    await expect(workspace("a").write("", "x")).rejects.toBeInstanceOf(WorkspacePathError);
    expect(() => workspace("a/b")).toThrow(WorkspacePathError);
    // Absolute paths are relative to the workspace root.
    await workspace("a").write("/etc/passwd", "inside");
    expect(await workspace("a").read("etc/passwd")).toBe("inside");
  });
});

describe("shell (virtual)", () => {
  usePlatform();
  let sh: ReturnType<typeof shell>;
  beforeEach(async () => {
    const ws = workspace(`sh-${Math.random()}`);
    await ws.write("src/app.ts", "import x from 'x';\nconst answer = 42;\nexport default answer;\n");
    await ws.write("src/util.ts", "export const two = 2;\n");
    await ws.write("notes.txt", "banana\napple\ncherry\napple\n");
    sh = shell({ workspace: ws, env: { NAME: "plinth" } });
  });

  it("parses quoting, variables and operators", () => {
    const seq = parseShell(`echo "hi $NAME" 'a b' c\\ d | wc -l > out.txt && true || false; ls`, { NAME: "x" });
    expect(seq.items).toHaveLength(4);
    expect(seq.items[0]!.pipeline.commands[0]!.argv.map((w) => w.text)).toEqual(["echo", "hi x", "a b", "c d"]);
    expect(seq.items[0]!.pipeline.commands[1]!.redirects).toEqual([{ op: ">", target: "out.txt" }]);
    expect(() => parseShell("echo $(rm -rf /)")).toThrow(/not supported/);
    expect(() => parseShell("sleep 1 &")).toThrow(/not supported/);
  });

  it("runs pipelines, redirects, globs and conditionals", async () => {
    expect((await sh.exec("sort notes.txt | uniq -c | sort -rn | head -1")).stdout).toBe("      2 apple\n");
    expect((await sh.exec("ls src/*.ts")).stdout).toBe("src/app.ts\nsrc/util.ts\n");
    expect((await sh.exec("grep -rn const src")).stdout).toBe("src/app.ts:2:const answer = 42;\nsrc/util.ts:1:export const two = 2;\n");
    expect((await sh.exec("grep -c apple notes.txt")).stdout).toBe("2\n");
    expect((await sh.exec("echo $NAME > name.txt && cat name.txt")).stdout).toBe("plinth\n");
    expect((await sh.exec("echo more >> name.txt; wc -l < name.txt")).stdout).toBe("2\n");
    expect((await sh.exec("cat missing.txt || echo fallback")).stdout).toBe("fallback\n");
    expect((await sh.exec("false && echo never")).exitCode).toBe(1);
    expect((await sh.exec("sed 's/apple/pear/g' notes.txt | grep -c pear")).stdout).toBe("2\n");
    expect((await sh.exec("find . -name '*.ts'")).stdout).toBe("./src/app.ts\n./src/util.ts\n");
    expect((await sh.exec("find src -type d")).stdout).toBe("src\n");
  });

  it("keeps the working directory and changes files", async () => {
    await sh.exec("mkdir build && cd build");
    expect(sh.cwd).toBe("/build");
    await sh.exec("echo ok > status.txt && cp ../notes.txt . && mv status.txt done.txt");
    expect((await sh.exec("ls")).stdout).toBe("done.txt\nnotes.txt\n");
    expect((await sh.exec("rm -r /src && ls /")).stdout).toBe("build/\nnotes.txt\n");
    const bad = await sh.exec("rm /");
    expect(bad.exitCode).toBe(1);
    expect((await sh.exec("curl https://example.com")).exitCode).toBe(127);
    expect((await sh.exec("cat ../../../etc/passwd")).exitCode).toBe(1);
  });
});

describe("shell.host", () => {
  const app = defineServer({ shell: { allow: ["echo", "cat", "sleep", "sh"], timeoutMs: 300, passEnv: ["PATH"] } });
  usePlatform(app);

  it("runs allowed commands without a shell, pipes between them, and enforces limits", async () => {
    const host = shell.host();
    expect(await host.exec("echo hello | cat")).toMatchObject({ stdout: "hello\n", exitCode: 0 });
    expect(await host.exec(["echo", "$HOME; rm -rf /"])).toMatchObject({ stdout: "$HOME; rm -rf /\n" });
    const denied = await host.exec("rm -rf /tmp/x");
    expect(denied.exitCode).toBe(126);
    expect(denied.stderr).toMatch(/not allowed/);
    const slow = await host.exec("sleep 5");
    expect(slow).toMatchObject({ exitCode: 124, timedOut: true });
    expect((await host.exec("cat", { stdin: "piped" })).stdout).toBe("piped");
  });

  it("is unavailable unless defineServer lists the commands", () => {
    defineServer({}).activate(createTestClient(defineServer({})).platform);
    expect(() => shell.host()).toThrow(/allow/);
  });
});

describe("sandbox", () => {
  it("returns values and logs, and isolates the host", async () => {
    const r = await sandbox.run("console.log('x', [1]); input.a * 2", { input: { a: 21 } });
    expect(r).toMatchObject({ ok: true, value: 42, logs: [{ level: "log", message: "x [1]" }] });
    const globals = await sandbox.run("[typeof fetch, typeof require, typeof process, typeof setTimeout, typeof WebAssembly].join()");
    expect(globals.value).toBe("undefined,undefined,undefined,undefined,undefined");
  });

  it("enforces time and memory limits", async () => {
    expect((await sandbox.run("for(;;){}", { timeoutMs: 100 })).error?.name).toBe("TimeoutError");
    expect((await sandbox.run("const a=[]; for(;;) a.push(new Array(1000).fill(1))", { memoryMb: 8, timeoutMs: 5000 })).error?.name).toBe("MemoryError");
  });

  it("supports modules, async host tools and errors", async () => {
    const r = await sandbox.run("const [a, b] = await Promise.all([tools.add(1, 2), tools.add(3, 4)]); export default a + b + files['x.txt'].length", {
      module: true,
      files: { "x.txt": "abc" },
      tools: { add: async (a: number, b: number) => a + b },
    });
    expect(r).toMatchObject({ ok: true, value: 13 });
    const failed = await sandbox.run("export default await tools.fail()", { module: true, tools: { fail: () => Promise.reject(new Error("nope")) } });
    expect(failed.error).toMatchObject({ name: "ToolError", message: "nope" });
    expect((await sandbox.run("throw new RangeError('bad')")).error).toMatchObject({ name: "RangeError", message: "bad" });
    expect((await sandbox.run("files.x = 1; Object.keys(files).length", { files: {} })).value).toBe(0);
  });
});

describe("content and sources", () => {
  usePlatform();
  const html = `<!doctype html><html><head><title>Ignored</title><meta property="og:title" content="Plinth &amp; friends">
    <meta name="description" content="A test page"></head><body>
    <nav><a href="/home">Home</a></nav>
    <main><h1>Hello <em>world</em></h1><p>First paragraph with a <a href="/docs?a=1&amp;b=2">link</a> and <code>code</code>.</p>
    <ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul>
    <pre>const x = 1 &lt; 2;</pre>
    <table><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>1</td></tr></table>
    <script>alert("x")</script><blockquote><p>Quoted</p></blockquote>
    <img src="/i.png" alt="Diagram"></main><footer>Footer text</footer></body></html>`;

  it("converts HTML to clean Markdown", () => {
    const c = content.parse(html, { url: "https://site.test/page" });
    expect(c.title).toBe("Plinth & friends");
    expect(c.description).toBe("A test page");
    expect(c.markdown).toBe(
      [
        "# Hello *world*",
        "First paragraph with a [link](https://site.test/docs?a=1&b=2) and `code`.",
        "- One\n- Two\n  - Nested",
        "```\nconst x = 1 < 2;\n```",
        "| Name | Value |\n| --- | --- |\n| a | 1 |",
        "> Quoted",
        "![Diagram](https://site.test/i.png)",
      ].join("\n\n"),
    );
    expect(c.links).toEqual([{ text: "link", url: "https://site.test/docs?a=1&b=2" }]);
    expect(c.markdown).not.toContain("alert");
    expect(c.markdown).not.toContain("Footer");
  });

  it("fetches pages, text and JSON", async () => {
    const { url, server } = await serve((req, res) => {
      if (req.url === "/page") return res.writeHead(200, { "content-type": "text/html" }).end(html);
      if (req.url === "/data") return res.writeHead(200, { "content-type": "application/json" }).end('{"a":1}');
      if (req.url === "/readme.md") return res.writeHead(200, { "content-type": "text/markdown" }).end("# Readme\n\nText");
      res.writeHead(404).end();
    });
    try {
      expect((await content.fetch(`${url}/page`)).title).toBe("Plinth & friends");
      expect((await content.fetch(`${url}/data`)).markdown).toBe('```json\n{\n  "a": 1\n}\n```');
      expect((await content.fetch(`${url}/readme.md`)).title).toBe("Readme");
      await expect(content.fetch(`${url}/missing`)).rejects.toThrow(/404/);
      await expect(content.fetch("file:///etc/passwd")).rejects.toThrow(/protocol/);
    } finally {
      server.close();
    }
  });

  it("chunks text and builds safe FTS queries", () => {
    expect(chunkText("a".repeat(10) + "\n\n" + "b".repeat(10), 15)).toEqual(["a".repeat(10), "b".repeat(10)]);
    expect(ftsQuery(`he said "drop" OR table; --`)).toBe(`"he" AND "said" AND "drop" AND "or" AND "table"*`);
  });

  it("ingests and searches a source", async () => {
    const { url, server } = await serve((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(html));
    try {
      const docs = source("docs");
      await docs.ingest(`${url}/page`, { metadata: { team: "core" } });
      await docs.add({ id: "other", title: "Other", text: "Nothing relevant here." });
      const hits = await docs.search("nested paragraph");
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ id: `${url}/page`, title: "Plinth & friends", metadata: { team: "core", description: "A test page" } });
      expect(await source("elsewhere").search("nested")).toEqual([]);
      expect((await docs.list()).map((d) => d.id).sort()).toEqual([`${url}/page`, "other"].sort());
    } finally {
      server.close();
    }
  });
});

describe.skipIf(!process.env.PLINTH_TEST_CDP_URL)("browser (CDP)", () => {
  usePlatform(defineServer({}), { BROWSER_CDP_URL: process.env.PLINTH_TEST_CDP_URL ?? "" });
  let site: { url: string; server: Server };
  beforeAll(async () => {
    site = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url === "/app")
        return res.end(`<html><head><title>App</title></head><body><main><h1>Counter</h1>
          <p id="count">0</p><button id="inc" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">+1</button>
          <input id="name"><button id="greet" onclick="document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value">Greet</button><p id="out"></p>
          <select id="pick"><option value="a">A</option><option value="b">B</option></select>
          <script>setTimeout(() => { const p = document.createElement('p'); p.id = 'late'; p.textContent = 'Rendered by JavaScript, with plenty of words to count as the main content of this page for extraction purposes.'; document.querySelector('main').appendChild(p); }, 150)</script>
          </main></body></html>`);
      res.end("<html><body>ok</body></html>");
    });
  });
  afterAll(() => site.server.close());

  it("navigates, clicks, types and reads the rendered page", async () => {
    const session = await browser.connect();
    try {
      const page = await session.newPage();
      const nav = await page.goto(`${site.url}/app`);
      expect(nav.status).toBe(200);
      expect(await page.title()).toBe("App");
      await page.click("#inc");
      await page.click("#inc");
      expect(await page.evaluate("document.getElementById('count').textContent")).toBe("2");
      await page.type("#name", "Plinth");
      await page.click("#greet");
      expect(await page.evaluate((sel: string) => document.querySelector(sel)!.textContent, "#out")).toBe("Hi Plinth");
      await page.select("#pick", "b");
      expect(await page.evaluate("document.getElementById('pick').value")).toBe("b");
      await page.waitFor("#late");
      expect((await page.markdown()).markdown).toContain("Rendered by JavaScript");
      const png = await page.screenshot();
      expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(String.fromCharCode(...(await page.pdf()).slice(0, 4))).toBe("%PDF");
      await expect(page.waitFor("#never", { timeoutMs: 300 })).rejects.toThrow(/Timed out/);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("ui/client renders UI trees and calls actions in a real browser", async () => {
    const { build } = await import("esbuild");
    const bundle = await build({
      entryPoints: [new URL("../src/ui-client.ts", import.meta.url).pathname],
      bundle: true,
      format: "iife",
      globalName: "PlinthUi",
      write: false,
    });
    const js = bundle.outputFiles[0]!.text;
    const uiSite = await serve(async (req, res) => {
      if (req.url === "/__plinth/ui/actions/save") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { payload, values } = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ui: ui.text(`saved ${values.title} for ${payload.list}`, "success") }));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><body><div id="root"></div><script>${js}</script><script>
        PlinthUi.mountUi(document.getElementById("root"), ${JSON.stringify(
          ui.form({ action: "save", payload: { list: "inbox" }, fields: [{ name: "title", label: "Title", kind: "text" }] }),
        )});
      </script></body></html>`);
    });
    const session = await browser.connect();
    try {
      const page = await session.newPage();
      await page.goto(uiSite.url);
      await page.type("input[name=title]", "Milk <b>");
      await page.click("button[type=submit]");
      await page.waitFor(".plinth-success");
      expect(await page.evaluate("document.querySelector('.plinth-success').textContent")).toBe("saved Milk <b> for inbox");
    } finally {
      await session.close();
      uiSite.server.close();
    }
  }, 30_000);

  it("reads a JavaScript-rendered page in one call", async () => {
    const page = await browser.read(`${site.url}/app`);
    expect(page.markdown).toContain("Rendered by JavaScript");
    expect(page.title).toBe("App");
  }, 30_000);
});

describe("choices", () => {
  it("parses lists, yes/no and either/or questions", () => {
    expect(choices.parse("Pick one:\n1. **Fast**: ship today\n2) Careful - review first\n3. Later")).toEqual({
      question: "Pick one:",
      kind: "list",
      choices: [
        { id: "fast", label: "Fast", description: "ship today" },
        { id: "careful", label: "Careful", description: "review first" },
        { id: "later", label: "Later" },
      ],
    });
    expect(choices.parse("I found the bug. Should I open a pull request?").kind).toBe("yes-no");
    expect(choices.parse("Do you want tea or coffee?").choices.map((c) => c.label)).toEqual(["tea", "coffee"]);
    expect(choices.parse("All done.").kind).toBe("none");
  });

  it("classifies with the AI gateway and validates the answer", async () => {
    const app = defineServer({ ai: { providers: { mock: { baseURL: "http://mock.test/v1" } } } });
    const client = createTestClient(app);
    app.activate(client.platform);
    const replies = ['{"choices": ["unknown"], "confidence": 0.9, "reason": "x"}', 'Sure! {"choices": ["billing"], "confidence": 0.8, "reason": "mentions an invoice"}'];
    let calls = 0;
    setAiFetch(async () => Response.json({ choices: [{ message: { role: "assistant", content: replies[calls++] } }] }));
    try {
      const r = await choices.pick("My invoice is wrong", ["billing", "bug", { id: "other", description: "anything else" }], { model: "mock/m" });
      expect(r).toMatchObject({ choice: "billing", confidence: 0.8, reason: "mentions an invoice" });
      expect(calls).toBe(2);
      calls = 0;
      replies[0] = "no idea";
      replies[1] = "still no idea";
      const fb = await choices.pick("???", ["billing", "other"], { model: "mock/m", fallback: "other" });
      expect(fb).toMatchObject({ choice: "other", confidence: 0 });
    } finally {
      setAiFetch((...a) => fetch(...a));
      client.close();
    }
  });
});

describe("ui", () => {
  it("validates trees and renders safe HTML", () => {
    const tree = ui.card({
      title: "<b>Deploy</b>",
      body: [ui.markdown("Ship **now**? [docs](https://x.test) [bad](javascript:alert(1))"), ui.table(["a"], [["<i>"]])],
      actions: [ui.button({ label: "Go", action: "deploy", payload: { sha: `"'<>` } })],
    });
    const html = ui.toHtml(tree);
    expect(html).toContain("&lt;b&gt;Deploy&lt;/b&gt;");
    expect(html).toContain("<strong>now</strong>");
    expect(html).toContain('<a href="https://x.test"');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&lt;i&gt;");
    expect(html).toContain('data-plinth-payload="{&quot;sha&quot;:&quot;\\&quot;&#39;&lt;&gt;&quot;}"');
    expect(() => ui.validate({ type: "link", href: "javascript:alert(1)", label: "x" })).toThrow(/href/);
    expect(() => ui.validate({ type: "button", label: "x", action: "a b" })).toThrow(/action/);
    expect(() => ui.validate({ type: "script" })).toThrow(/unknown type/);
  });

  it("routes UI actions and validates what they return", async () => {
    const app = defineServer({
      ui: {
        actions: {
          echo: (payload, { values }) => ui.text(`${payload.n} ${values.name}`),
          broken: () => ({ type: "link", href: "javascript:x", label: "x" }) as UiNode,
          nothing: () => undefined,
        },
      },
    });
    const client = createTestClient(app);
    const post = (name: string, body: unknown) =>
      client.fetch(`/__plinth/ui/actions/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await (await post("echo", { payload: { n: 1 }, values: { name: "x" } })).json()).toEqual({ ui: { type: "text", text: "1 x" } });
    expect((await post("broken", {})).status).toBe(500);
    expect((await post("nothing", {})).status).toBe(204);
    expect((await post("missing", {})).status).toBe(404);
    expect((await client.fetch("/__plinth/ui/actions/echo")).status).toBe(405);
    client.close();
  });
});

describe("forge", () => {
  const env = { GITHUB_CLIENT_ID: "cid", GITHUB_CLIENT_SECRET: "csecret", PLINTH_SECRET: "a-very-long-test-secret" };
  const app = defineServer({
    forge: { providers: { github: { baseUrl: "https://gh.test", apiUrl: "https://api.gh.test" } }, redirectTo: "/home" },
    routes: { "GET /me": async (request) => ({ user: await auth.getUser(request) }) },
  });
  let client: TestClient;
  let tokenCalls: URLSearchParams[] = [];
  let profile = { id: 7, login: "octo", name: "Octo Cat", email: "octo@example.com", verified: true };

  beforeEach(() => {
    client = createTestClient(app, env);
    tokenCalls = [];
    profile = { id: 7, login: "octo", name: "Octo Cat", email: "octo@example.com", verified: true };
    setForgeFetch(async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.authorization;
      if (url === "https://gh.test/login/oauth/access_token") {
        const body = new URLSearchParams(String(init!.body));
        tokenCalls.push(body);
        if (body.get("code") !== "good") return Response.json({ error: "bad_verification_code" });
        return Response.json({ access_token: "gho_secret_token", scope: "read:user,user:email" });
      }
      if (auth !== "Bearer gho_secret_token") return new Response("unauthorized", { status: 401 });
      if (url === "https://api.gh.test/user") return Response.json({ id: profile.id, login: profile.login, name: profile.name, avatar_url: "https://a.test/o.png" });
      if (url === "https://api.gh.test/user/emails") return Response.json([{ email: profile.email, primary: true, verified: profile.verified }]);
      if (url === "https://api.gh.test/user/repos") return Response.json([{ name: "plinth" }]);
      return new Response("not found", { status: 404 });
    });
  });

  async function signIn(headers: Record<string, string> = {}) {
    const start = await client.fetch("/__plinth/forge/github/start?redirect=/after", { headers });
    expect(start.status).toBe(302);
    const location = new URL(start.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://gh.test/login/oauth/authorize");
    expect(location.searchParams.get("client_id")).toBe("cid");
    expect(location.searchParams.get("redirect_uri")).toBe("http://test.local/__plinth/forge/github/callback");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const state = location.searchParams.get("state")!;
    return client.fetch(`/__plinth/forge/github/callback?code=good&state=${state}`);
  }

  it("signs in, creates and reuses the user, and stores the token encrypted", async () => {
    const res = await signIn();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/after");
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const me = (await (await client.fetch("/me", { headers: { cookie } })).json()) as { user: { id: string; email: string } };
    expect(me.user.email).toBe("octo@example.com");
    expect(tokenCalls[0]!.get("code_verifier")).toBeTruthy();

    app.activate(client.platform);
    const [row] = await db.query<{ access_token: string }>(sql`SELECT access_token FROM _plinth_forge_accounts`);
    expect(row!.access_token).not.toContain("gho_secret_token");
    const gh = await forge.client(me.user.id, "github");
    expect(await gh.json("/user/repos")).toEqual([{ name: "plinth" }]);
    await expect(gh.json("https://evil.test/steal")).rejects.toThrow(/Refusing/);
    expect((await forge.accounts(me.user.id))[0]).toMatchObject({ provider: "github", login: "octo", scopes: ["read:user", "user:email"] });

    // Same forge account again: same user.
    const again = await signIn();
    const me2 = (await (await client.fetch("/me", { headers: { cookie: again.headers.get("set-cookie")!.split(";")[0]! } })).json()) as { user: { id: string } };
    expect(me2.user.id).toBe(me.user.id);
    expect(await forge.unlink(me.user.id, "github")).toBe(true);
    client.close();
  });

  it("links to the signed-in user, never by unverified email, and rejects bad state", async () => {
    app.activate(client.platform);
    const existing = await auth.signUp({ email: "octo@example.com", password: "password123" });
    // Signed in: links to the current user.
    const linked = await signIn({ authorization: `Bearer ${existing.token}` });
    expect(linked.status).toBe(302);
    expect((await forge.accounts(existing.user.id)).map((a) => a.login)).toEqual(["octo"]);

    // A different forge account with an unverified copy of someone's email gets its own user.
    profile = { id: 8, login: "mallory", name: "M", email: "octo@example.com", verified: false };
    const other = await signIn();
    const me = (await (await client.fetch("/me", { headers: { cookie: other.headers.get("set-cookie")!.split(";")[0]! } })).json()) as { user: { id: string; email: string } };
    expect(me.user.id).not.toBe(existing.user.id);
    expect(me.user.email).toBe("github-8@forge.invalid");

    expect((await client.fetch("/__plinth/forge/github/callback?code=good&state=forged")).status).toBe(400);
    const start = await client.fetch("/__plinth/forge/github/start?redirect=//evil.test");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const bad = await client.fetch(`/__plinth/forge/github/callback?code=bad&state=${state}`);
    expect(bad.status).toBe(502);
    const start2 = await client.fetch("/__plinth/forge/github/start?redirect=//evil.test");
    const ok = await client.fetch(`/__plinth/forge/github/callback?code=good&state=${new URL(start2.headers.get("location")!).searchParams.get("state")}`);
    expect(ok.headers.get("location")).toBe("/home");
    expect((await client.fetch("/__plinth/forge/gitlab/start")).status).toBe(404);
    client.close();
  });

  it("explains missing configuration", async () => {
    const c = createTestClient(app, {});
    const res = await c.fetch("/__plinth/forge/github/start");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { message: string }).message).toMatch(/GITHUB_CLIENT_ID/);
    c.close();
  });
});
