import { getPlatform } from "../runtime/platform.js";
import { content, type ParsedContent } from "./content.js";

/**
 * Browser: drive a real headless browser over the Chrome DevTools Protocol.
 *
 * Plinth speaks CDP directly over a WebSocket, so the same code works against a
 * local Chrome (`--remote-debugging-port=9222`) during development and a hosted
 * browser in production (Browserless, Browserbase, Steel, or any CDP endpoint),
 * on every adapter. Set BROWSER_CDP_URL to an http(s)://host:port or ws(s):// URL.
 *
 *   const b = await browser.connect();
 *   const page = await b.newPage();
 *   await page.goto("https://example.com");
 *   const md = await page.markdown();
 *   await b.close();
 *
 *   await browser.read("https://example.com")   // open, render, extract, close
 */

export class BrowserError extends Error {}

interface Pending {
  resolve(v: any): void;
  reject(e: Error): void;
  method: string;
}

type Listener = (params: any, sessionId?: string) => void;

interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: any) => void): void;
  readyState: number;
}

async function openSocket(url: string): Promise<SocketLike> {
  const WS = (globalThis as any).WebSocket;
  if (typeof WS === "function") {
    try {
      const ws: SocketLike = new WS(url);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve());
        ws.addEventListener("error", () => reject(new BrowserError(`Could not connect to ${url}`)));
      });
      return ws;
    } catch (err) {
      if (err instanceof BrowserError) throw err;
      // Fall through to fetch-upgrade (Cloudflare Workers).
    }
  }
  const res = await fetch(url.replace(/^ws/, "http"), { headers: { upgrade: "websocket" } });
  const ws = (res as any).webSocket;
  if (!ws) throw new BrowserError(`WebSocket upgrade to ${url} failed (${res.status})`);
  ws.accept();
  return ws;
}

class Cdp {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<Listener>>();
  closed = false;

  constructor(
    private ws: SocketLike,
    private timeoutMs: number,
  ) {
    ws.addEventListener("message", (ev: { data: unknown }) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new BrowserError(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params, msg.sessionId);
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new BrowserError("Browser connection closed"));
      this.pending.clear();
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new BrowserError("Browser connection closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method: string, fn: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

export interface GotoOptions {
  /** "load" (default), "domcontentloaded" or "networkidle" (no requests for 500 ms). */
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
}

export interface Page {
  readonly targetId: string;
  goto(url: string, options?: GotoOptions): Promise<{ url: string; status: number | null }>;
  url(): Promise<string>;
  title(): Promise<string>;
  html(): Promise<string>;
  text(): Promise<string>;
  /** Rendered page as clean Markdown (via Content). */
  markdown(): Promise<ParsedContent>;
  /** Evaluates an expression, or a function called with `arg`, in the page. Result is JSON. */
  evaluate<T = unknown>(fn: string | ((arg: any) => unknown), arg?: unknown): Promise<T>;
  waitFor(selector: string, options?: { timeoutMs?: number; visible?: boolean }): Promise<void>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string, options?: { clear?: boolean }): Promise<void>;
  press(key: "Enter" | "Tab" | "Escape" | "Backspace" | "ArrowDown" | "ArrowUp"): Promise<void>;
  select(selector: string, value: string): Promise<void>;
  links(): Promise<Array<{ text: string; url: string }>>;
  screenshot(options?: { fullPage?: boolean; format?: "png" | "jpeg"; quality?: number }): Promise<Uint8Array>;
  pdf(): Promise<Uint8Array>;
  setViewport(width: number, height: number): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserSession {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

const b64ToBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
};

async function resolveEndpoint(endpoint: string): Promise<string> {
  if (/^wss?:\/\//.test(endpoint)) return endpoint;
  const res = await fetch(endpoint.replace(/\/$/, "") + "/json/version");
  if (!res.ok) throw new BrowserError(`Could not reach the browser at ${endpoint} (${res.status})`);
  const info = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) throw new BrowserError(`${endpoint} did not return a webSocketDebuggerUrl`);
  return info.webSocketDebuggerUrl;
}

export interface ConnectOptions {
  /** CDP endpoint; defaults to the BROWSER_CDP_URL env var. */
  endpoint?: string;
  /** Per-command timeout. Default 30000 ms. */
  timeoutMs?: number;
}

async function connect(options: ConnectOptions = {}): Promise<BrowserSession> {
  const endpoint = options.endpoint ?? getPlatform().env.BROWSER_CDP_URL;
  if (!endpoint) throw new BrowserError("No browser configured: set BROWSER_CDP_URL (or pass { endpoint }).");
  const timeoutMs = options.timeoutMs ?? 30_000;
  const cdp = new Cdp(await openSocket(await resolveEndpoint(endpoint)), timeoutMs);
  const pages = new Set<string>();

  async function newPage(): Promise<Page> {
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    pages.add(targetId);
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const send = <T = any>(method: string, params: Record<string, unknown> = {}, t?: number) => cdp.send<T>(method, params, sessionId, t);
    await Promise.all([send("Page.enable"), send("Runtime.enable"), send("Network.enable")]);

    let inflight = 0;
    let lastNetwork = Date.now();
    const offs = [
      cdp.on("Network.requestWillBeSent", (_p, s) => s === sessionId && (inflight++, (lastNetwork = Date.now()))),
      cdp.on("Network.loadingFinished", (_p, s) => s === sessionId && ((inflight = Math.max(0, inflight - 1)), (lastNetwork = Date.now()))),
      cdp.on("Network.loadingFailed", (_p, s) => s === sessionId && ((inflight = Math.max(0, inflight - 1)), (lastNetwork = Date.now()))),
    ];
    const waitEvent = (method: string, t: number) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          off();
          reject(new BrowserError(`Timed out waiting for ${method}`));
        }, t);
        const off = cdp.on(method, (params, s) => {
          if (s !== sessionId) return;
          clearTimeout(timer);
          off();
          resolve(params);
        });
      });

    const evaluate = async <T>(fn: string | ((arg: any) => unknown), arg?: unknown): Promise<T> => {
      const expression = typeof fn === "string" ? fn : `(${fn.toString()})(${JSON.stringify(arg ?? null)})`;
      const r = await send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
      );
      if (r.exceptionDetails) throw new BrowserError(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value as T;
    };

    const waitFor = async (selector: string, opts: { timeoutMs?: number; visible?: boolean } = {}) => {
      const deadline = Date.now() + (opts.timeoutMs ?? timeoutMs);
      for (;;) {
        const ok = await evaluate<boolean>(
          ({ selector, visible }: { selector: string; visible: boolean }) => {
            const el = document.querySelector(selector) as HTMLElement | null;
            if (!el) return false;
            if (!visible) return true;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
          },
          { selector, visible: !!opts.visible },
        );
        if (ok) return;
        if (Date.now() > deadline) throw new BrowserError(`Timed out waiting for ${selector}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };

    const page: Page = {
      targetId,
      async goto(url, opts = {}) {
        const t = opts.timeoutMs ?? timeoutMs;
        const until = opts.waitUntil ?? "load";
        let status: number | null = null;
        const offResponse = cdp.on("Network.responseReceived", (p, s) => {
          if (s === sessionId && p.type === "Document" && status === null) status = p.response.status;
        });
        try {
          const loaded = waitEvent(until === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired", t);
          const nav = await send<{ errorText?: string }>("Page.navigate", { url }, t);
          if (nav.errorText) {
            loaded.catch(() => {});
            throw new BrowserError(`Navigation to ${url} failed: ${nav.errorText}`);
          }
          await loaded;
          if (until === "networkidle") {
            const deadline = Date.now() + t;
            while (inflight > 0 || Date.now() - lastNetwork < 500) {
              if (Date.now() > deadline) break;
              await new Promise((r) => setTimeout(r, 100));
            }
          }
        } finally {
          offResponse();
        }
        return { url: await page.url(), status };
      },
      url: () => evaluate<string>("location.href"),
      title: () => evaluate<string>("document.title"),
      html: () => evaluate<string>("document.documentElement.outerHTML"),
      text: () => evaluate<string>("document.body ? document.body.innerText : ''"),
      async markdown() {
        const [html, url] = await Promise.all([page.html(), page.url()]);
        return content.parse(html, { url });
      },
      evaluate,
      waitFor,
      async click(selector) {
        await waitFor(selector, { visible: true });
        const box = await evaluate<{ x: number; y: number }>((sel: string) => {
          const el = document.querySelector(sel) as HTMLElement;
          el.scrollIntoView({ block: "center", inline: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, selector);
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
        }
      },
      async type(selector, text, opts = {}) {
        await waitFor(selector);
        await evaluate(
          ({ sel, clear }: { sel: string; clear: boolean }) => {
            const el = document.querySelector(sel) as HTMLInputElement;
            el.focus();
            if (clear && "value" in el) el.value = "";
          },
          { sel: selector, clear: !!opts.clear },
        );
        await send("Input.insertText", { text });
      },
      async press(key) {
        const k = KEYS[key];
        if (!k) throw new BrowserError(`Unsupported key ${key}`);
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, ...(k.text ? { text: k.text } : {}) });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode });
      },
      async select(selector, value) {
        await waitFor(selector);
        await evaluate(
          ({ sel, value }: { sel: string; value: string }) => {
            const el = document.querySelector(sel) as unknown as HTMLSelectElement;
            el.value = value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          },
          { sel: selector, value },
        );
      },
      links: () =>
        evaluate<Array<{ text: string; url: string }>>(() =>
          [...document.querySelectorAll("a[href]")]
            .map((a) => ({ text: (a as HTMLElement).innerText.trim(), url: (a as HTMLAnchorElement).href }))
            .filter((l) => l.url.startsWith("http")),
        ),
      async screenshot(opts = {}) {
        const r = await send<{ data: string }>("Page.captureScreenshot", {
          format: opts.format ?? "png",
          ...(opts.quality ? { quality: opts.quality } : {}),
          captureBeyondViewport: !!opts.fullPage,
        });
        return b64ToBytes(r.data);
      },
      async pdf() {
        const r = await send<{ data: string }>("Page.printToPDF", { printBackground: true });
        return b64ToBytes(r.data);
      },
      async setViewport(width, height) {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      },
      async close() {
        offs.forEach((off) => off());
        if (!pages.delete(targetId)) return;
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      },
    };
    return page;
  }

  return {
    newPage,
    async close() {
      for (const id of [...pages]) await cdp.send("Target.closeTarget", { targetId: id }).catch(() => {});
      pages.clear();
      cdp.close();
    },
  };
}

/** Opens a page, renders it, returns clean Markdown, and closes the page. */
async function read(url: string, options: ConnectOptions & GotoOptions = {}): Promise<ParsedContent & { status: number | null }> {
  const session = await connect(options);
  try {
    const page = await session.newPage();
    const { status } = await page.goto(url, { waitUntil: options.waitUntil ?? "networkidle", timeoutMs: options.timeoutMs });
    return { ...(await page.markdown()), status };
  } finally {
    await session.close();
  }
}

export const browser = { connect, read };
