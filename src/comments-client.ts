/**
 * Drop-in comments widget: a button in the corner opens a panel with the page's
 * threads; selecting text first anchors the new comment to it. Live when the
 * server has realtime configured.
 *
 *   import { mountComments } from "plinthjs/comments/client";
 *   mountComments();
 */

interface Comment {
  id: string;
  threadId: string;
  parentId: string | null;
  anchor: { selector?: string; quote?: string } | null;
  body: string;
  author: { id: string; name: string };
  status: "open" | "resolved";
  createdAt: string;
}
interface Thread extends Comment {
  replies: Comment[];
}

export interface CommentsClientOptions {
  /** Default: location.pathname. */
  page?: string;
  /** Default "/__plinth/comments". */
  path?: string;
  /** Default "/realtime"; false disables live updates. */
  realtimePath?: string | false;
  /** Where to put the widget. Default document.body. */
  container?: HTMLElement;
}

const STYLES = `.plinth-cm-btn{position:fixed;right:20px;bottom:20px;z-index:2147483000;border:0;border-radius:999px;padding:10px 16px;background:#1d1d1f;color:#fff;font:600 14px system-ui;cursor:pointer;box-shadow:0 4px 16px #0003}
.plinth-cm-panel{position:fixed;right:20px;bottom:70px;z-index:2147483000;width:340px;max-height:70vh;overflow:auto;background:#fff;color:#1d1d1f;border:1px solid #e3e3e8;border-radius:12px;box-shadow:0 8px 32px #0003;font:14px/1.45 system-ui;padding:12px;display:none}
.plinth-cm-panel.open{display:block}.plinth-cm-thread{border-bottom:1px solid #eee;padding:8px 0}.plinth-cm-thread.resolved{opacity:.55}
.plinth-cm-meta{color:#6e6e73;font-size:12px}.plinth-cm-quote{border-left:3px solid #f5c400;padding-left:6px;color:#6e6e73;margin:4px 0}
.plinth-cm-reply{margin-left:14px}.plinth-cm-panel textarea,.plinth-cm-panel input{width:100%;box-sizing:border-box;font:inherit;border:1px solid #c7c7cc;border-radius:8px;padding:6px;margin:4px 0}
.plinth-cm-panel button{font:inherit;border:1px solid #c7c7cc;background:#fff;border-radius:8px;padding:3px 10px;cursor:pointer;margin-right:4px}
.plinth-cm-hl{background:#fff2a8}`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A reasonably stable CSS selector for an element (id, else a path of tags with :nth-of-type). */
export function selectorFor(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node.nodeType === 1 && node !== document.body && parts.length < 8) {
    if (node.id) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      break;
    }
    const tag = node.tagName.toLowerCase();
    const parent: Element | null = node.parentElement;
    const same = parent ? [...parent.children].filter((c) => c.tagName === node!.tagName) : [];
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(node) + 1})` : tag);
    node = parent;
  }
  return parts.join(" > ");
}

export function mountComments(options: CommentsClientOptions = {}): { refresh(): Promise<void>; destroy(): void } {
  const page = options.page ?? location.pathname;
  const base = (options.path ?? "/__plinth/comments").replace(/\/$/, "");
  const style = document.createElement("style");
  style.textContent = STYLES;
  document.head.appendChild(style);
  const button = document.createElement("button");
  button.className = "plinth-cm-btn";
  button.textContent = "Comments";
  const panel = document.createElement("div");
  panel.className = "plinth-cm-panel";
  const root = options.container ?? document.body;
  root.appendChild(button);
  root.appendChild(panel);

  let threads: Thread[] = [];
  let me: { id: string; name: string; anonymous?: boolean } | null = null;
  let canComment = false;
  let anchor: { selector?: string; quote?: string } | null = null;
  let socket: WebSocket | null = null;
  let destroyed = false;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? String(res.status));
    return res.status === 204 ? null : res.json();
  };

  const comment = (c: Comment, reply = false) =>
    `<div class="${reply ? "plinth-cm-reply" : ""}"><div class="plinth-cm-meta">${esc(c.author.name)} \u00b7 ${new Date(c.createdAt).toLocaleString()}</div>` +
    (c.anchor?.quote ? `<div class="plinth-cm-quote">${esc(c.anchor.quote)}</div>` : "") +
    `<div>${esc(c.body).replace(/\n/g, "<br>")}</div>` +
    (me && c.author.id === me.id ? `<button data-del="${c.id}">Delete</button>` : "") +
    `</div>`;

  function render() {
    const open = threads.filter((t) => t.status === "open").length;
    button.textContent = open ? `Comments (${open})` : "Comments";
    panel.innerHTML =
      threads
        .map(
          (t) =>
            `<div class="plinth-cm-thread ${t.status}" data-thread="${t.id}">${comment(t)}${t.replies.map((r) => comment(r, true)).join("")}` +
            (canComment
              ? `<div><button data-reply="${t.id}">Reply</button><button data-status="${t.id}">${t.status === "open" ? "Resolve" : "Reopen"}</button></div>`
              : "") +
            `</div>`,
        )
        .join("") +
      (canComment
        ? `<form class="plinth-cm-new">${anchor?.quote ? `<div class="plinth-cm-quote">${esc(anchor.quote)}</div>` : ""}` +
          (me?.anonymous || !me ? `<input name="name" placeholder="Your name" maxlength="60">` : "") +
          `<textarea name="body" rows="3" placeholder="${anchor ? "Comment on the selection" : "Add a comment (select text first to anchor it)"}" required></textarea><button type="submit">Post</button></form>`
        : `<p class="plinth-cm-meta">Sign in to comment.</p>`);
  }

  async function refresh() {
    const data = (await api("GET", `?page=${encodeURIComponent(page)}`)) as { threads: Thread[]; me: typeof me; room: string | null; canComment: boolean };
    threads = data.threads;
    me = data.me;
    canComment = data.canComment;
    render();
    highlight();
    if (data.room && options.realtimePath !== false && !socket && !destroyed) live(data.room);
  }

  function live(room: string) {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${proto}://${location.host}${options.realtimePath || "/realtime"}/${room}`);
    socket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.data?.type === "comments") void refresh();
      } catch {
        /* ignore */
      }
    };
    socket.onclose = () => {
      socket = null;
      if (!destroyed) setTimeout(() => live(room), 5000);
    };
  }

  function highlight() {
    document.querySelectorAll(".plinth-cm-hl").forEach((el) => el.classList.remove("plinth-cm-hl"));
    for (const t of threads) {
      if (t.status !== "open" || !t.anchor?.selector) continue;
      try {
        document.querySelector(t.anchor.selector)?.classList.add("plinth-cm-hl");
      } catch {
        /* invalid selector */
      }
    }
  }

  button.addEventListener("click", () => {
    const sel = window.getSelection();
    const text = sel?.toString().trim();
    if (text && sel?.anchorNode) {
      const el = sel.anchorNode.nodeType === 1 ? (sel.anchorNode as Element) : sel.anchorNode.parentElement;
      if (el && !panel.contains(el)) anchor = { quote: text.slice(0, 500), selector: selectorFor(el) };
    }
    panel.classList.toggle("open");
    render();
  });

  panel.addEventListener("click", async (ev) => {
    const t = ev.target as HTMLElement;
    try {
      if (t.dataset.del) {
        await api("DELETE", `/${t.dataset.del}`);
        await refresh();
      } else if (t.dataset.status) {
        const th = threads.find((x) => x.id === t.dataset.status);
        await api("PATCH", `/${t.dataset.status}`, { status: th?.status === "open" ? "resolved" : "open" });
        await refresh();
      } else if (t.dataset.reply) {
        const body = prompt("Reply");
        if (body) {
          await api("POST", "", { page, body, parentId: t.dataset.reply, name: (panel.querySelector("input[name=name]") as HTMLInputElement | null)?.value });
          await refresh();
        }
      }
    } catch (err) {
      alert((err as Error).message);
    }
  });

  panel.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    try {
      await api("POST", "", { page, body: fd.get("body"), name: fd.get("name") ?? undefined, anchor });
      anchor = null;
      await refresh();
    } catch (err) {
      alert((err as Error).message);
    }
  });

  void refresh();
  return {
    refresh,
    destroy() {
      destroyed = true;
      socket?.close();
      button.remove();
      panel.remove();
      style.remove();
    },
  };
}
