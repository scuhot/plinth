import type { Choice, ParsedChoices } from "./choices.js";

/**
 * UI: a small, standard set of UI blocks that server code (and agents) return as
 * JSON, and that render the same way everywhere: as safe HTML on the server
 * (ui.toHtml), in the browser (plinthjs/ui/client), or in any client that reads
 * the JSON. Buttons and forms call named server actions declared in
 * defineServer({ ui: { actions } }), which return the next UI.
 *
 *   return ui.card({
 *     title: "Deploy to production?",
 *     body: [ui.text("3 commits since the last release.")],
 *     actions: [ui.button({ label: "Deploy", action: "deploy", payload: { sha } })],
 *   });
 */

export type UiNode =
  | { type: "text"; text: string; tone?: "default" | "muted" | "success" | "warning" | "danger" }
  | { type: "heading"; text: string; level?: 1 | 2 | 3 }
  | { type: "markdown"; markdown: string }
  | { type: "stack"; children: UiNode[]; direction?: "vertical" | "horizontal" }
  | { type: "card"; title?: string; subtitle?: string; body?: UiNode[]; actions?: UiButton[] }
  | { type: "list"; items: UiNode[]; ordered?: boolean }
  | { type: "table"; columns: string[]; rows: Array<Array<string | number | null>> }
  | { type: "image"; src: string; alt: string; width?: number; height?: number }
  | { type: "link"; href: string; label: string }
  | UiButton
  | { type: "form"; action: string; fields: UiField[]; submitLabel?: string; payload?: unknown }
  | { type: "progress"; value: number; max?: number; label?: string }
  | { type: "divider" }
  | { type: "code"; code: string; language?: string };

export interface UiButton {
  type: "button";
  label: string;
  action: string;
  payload?: unknown;
  style?: "primary" | "secondary" | "danger";
}

export interface UiField {
  name: string;
  label: string;
  kind: "text" | "textarea" | "number" | "email" | "url" | "select" | "checkbox" | "date";
  required?: boolean;
  placeholder?: string;
  value?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
}

export class UiValidationError extends Error {}

const NODE_TYPES = ["text", "heading", "markdown", "stack", "card", "list", "table", "image", "link", "button", "form", "progress", "divider", "code"];
const FIELD_KINDS = ["text", "textarea", "number", "email", "url", "select", "checkbox", "date"];
const ACTION_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function safeUrl(url: string, allowData = false): boolean {
  if (url.startsWith("/") && !url.startsWith("//")) return true;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:" || (allowData && u.protocol === "data:" && /^data:image\/(png|jpeg|gif|webp);/.test(url));
  } catch {
    return false;
  }
}

/** Validates a UI tree (types, required fields, action names, URL schemes). Throws UiValidationError. */
export function validate(node: unknown, path = "root", depth = 0): UiNode {
  const fail = (msg: string): never => {
    throw new UiValidationError(`${path}: ${msg}`);
  };
  if (depth > 32) fail("tree is too deep");
  if (!node || typeof node !== "object") fail("must be an object");
  const n = node as Record<string, any>;
  if (!NODE_TYPES.includes(n.type)) fail(`unknown type ${JSON.stringify(n.type)}`);
  const str = (k: string, required = true) => {
    if (n[k] === undefined && !required) return;
    if (typeof n[k] !== "string") fail(`${k} must be a string`);
  };
  const kids = (k: string, required = true) => {
    if (n[k] === undefined && !required) return;
    if (!Array.isArray(n[k])) fail(`${k} must be an array`);
    n[k].forEach((c: unknown, i: number) => validate(c, `${path}.${k}[${i}]`, depth + 1));
  };
  switch (n.type) {
    case "text":
      str("text");
      break;
    case "heading":
      str("text");
      if (n.level !== undefined && ![1, 2, 3].includes(n.level)) fail("level must be 1, 2 or 3");
      break;
    case "markdown":
      str("markdown");
      break;
    case "code":
      str("code");
      break;
    case "stack":
      kids("children");
      break;
    case "card":
      str("title", false);
      str("subtitle", false);
      kids("body", false);
      if (n.actions !== undefined) {
        if (!Array.isArray(n.actions)) fail("actions must be an array");
        n.actions.forEach((a: any, i: number) => {
          if (a?.type !== "button") throw new UiValidationError(`${path}.actions[${i}]: must be a button`);
          validate(a, `${path}.actions[${i}]`, depth + 1);
        });
      }
      break;
    case "list":
      kids("items");
      break;
    case "table":
      if (!Array.isArray(n.columns) || !n.columns.every((c: unknown) => typeof c === "string")) fail("columns must be strings");
      if (!Array.isArray(n.rows) || !n.rows.every((r: unknown) => Array.isArray(r))) fail("rows must be arrays");
      break;
    case "image":
      str("src");
      str("alt");
      if (!safeUrl(n.src, true)) fail("src must be an http(s), relative or data:image URL");
      break;
    case "link":
      str("href");
      str("label");
      if (!safeUrl(n.href)) fail("href must be an http(s), mailto or relative URL");
      break;
    case "button":
      str("label");
      str("action");
      if (!ACTION_NAME.test(n.action)) fail("action must be a simple name");
      break;
    case "form":
      str("action");
      if (!ACTION_NAME.test(n.action)) fail("action must be a simple name");
      if (!Array.isArray(n.fields)) fail("fields must be an array");
      n.fields.forEach((f: any, i: number) => {
        if (!f || typeof f.name !== "string" || typeof f.label !== "string") throw new UiValidationError(`${path}.fields[${i}]: name and label are required`);
        if (!FIELD_KINDS.includes(f.kind)) throw new UiValidationError(`${path}.fields[${i}]: unknown kind ${JSON.stringify(f.kind)}`);
        if (f.kind === "select" && !Array.isArray(f.options)) throw new UiValidationError(`${path}.fields[${i}]: select needs options`);
      });
      break;
    case "progress":
      if (typeof n.value !== "number") fail("value must be a number");
      break;
  }
  return n as UiNode;
}

// ---------------------------------------------------------------------------
// HTML rendering
// ---------------------------------------------------------------------------

export const escapeHtml = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Minimal, safe Markdown (paragraphs, headings, lists, emphasis, code, links). Raw HTML is escaped. */
export function markdownToHtml(md: string): string {
  const inline = (s: string) =>
    escapeHtml(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, text: string, href: string) => {
        const raw = href.replace(/&amp;/g, "&");
        return safeUrl(raw) ? `<a href="${escapeHtml(raw)}" rel="noopener noreferrer">${text}</a>` : text;
      });
  const out: string[] = [];
  const blocks = md.replace(/\r\n/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    if (b.startsWith("```")) {
      out.push(`<pre><code>${escapeHtml(b.replace(/^```\w*\n?/, "").replace(/\n?```$/, ""))}</code></pre>`);
    } else if (/^#{1,6} /.test(b)) {
      const level = Math.min(6, b.indexOf(" "));
      out.push(`<h${level}>${inline(b.slice(level + 1))}</h${level}>`);
    } else if (b.split("\n").every((l) => /^\s*[-*] /.test(l))) {
      out.push(`<ul>${b.split("\n").map((l) => `<li>${inline(l.replace(/^\s*[-*] /, ""))}</li>`).join("")}</ul>`);
    } else if (b.split("\n").every((l) => /^\s*\d+[.)] /.test(l))) {
      out.push(`<ol>${b.split("\n").map((l) => `<li>${inline(l.replace(/^\s*\d+[.)] /, ""))}</li>`).join("")}</ol>`);
    } else {
      out.push(`<p>${b.split("\n").map(inline).join("<br>")}</p>`);
    }
  }
  return out.join("\n");
}

const attrJson = (v: unknown) => escapeHtml(JSON.stringify(v ?? null));

function render(node: UiNode): string {
  switch (node.type) {
    case "text":
      return `<p class="plinth-text${node.tone && node.tone !== "default" ? ` plinth-${node.tone}` : ""}">${escapeHtml(node.text)}</p>`;
    case "heading": {
      const l = (node.level ?? 2) + 1;
      return `<h${l} class="plinth-heading">${escapeHtml(node.text)}</h${l}>`;
    }
    case "markdown":
      return `<div class="plinth-markdown">${markdownToHtml(node.markdown)}</div>`;
    case "code":
      return `<pre class="plinth-code"${node.language ? ` data-language="${escapeHtml(node.language)}"` : ""}><code>${escapeHtml(node.code)}</code></pre>`;
    case "stack":
      return `<div class="plinth-stack plinth-${node.direction ?? "vertical"}">${node.children.map(render).join("")}</div>`;
    case "card":
      return (
        `<section class="plinth-card">` +
        (node.title ? `<h3 class="plinth-card-title">${escapeHtml(node.title)}</h3>` : "") +
        (node.subtitle ? `<p class="plinth-card-subtitle">${escapeHtml(node.subtitle)}</p>` : "") +
        (node.body ?? []).map(render).join("") +
        (node.actions?.length ? `<div class="plinth-actions">${node.actions.map(render).join("")}</div>` : "") +
        `</section>`
      );
    case "list": {
      const tag = node.ordered ? "ol" : "ul";
      return `<${tag} class="plinth-list">${node.items.map((i) => `<li>${render(i)}</li>`).join("")}</${tag}>`;
    }
    case "table":
      return (
        `<table class="plinth-table"><thead><tr>${node.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>` +
        `<tbody>${node.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      );
    case "image":
      return `<img class="plinth-image" src="${escapeHtml(node.src)}" alt="${escapeHtml(node.alt)}"${node.width ? ` width="${node.width}"` : ""}${node.height ? ` height="${node.height}"` : ""}>`;
    case "link":
      return `<a class="plinth-link" href="${escapeHtml(node.href)}" rel="noopener noreferrer">${escapeHtml(node.label)}</a>`;
    case "button":
      return `<button type="button" class="plinth-button plinth-${node.style ?? "secondary"}" data-plinth-action="${escapeHtml(node.action)}" data-plinth-payload="${attrJson(node.payload)}">${escapeHtml(node.label)}</button>`;
    case "form":
      return (
        `<form class="plinth-form" data-plinth-action="${escapeHtml(node.action)}" data-plinth-payload="${attrJson(node.payload)}">` +
        node.fields
          .map((f) => {
            const id = `plinth-${escapeHtml(node.action)}-${escapeHtml(f.name)}`;
            const common = `id="${id}" name="${escapeHtml(f.name)}"${f.required ? " required" : ""}${f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : ""}`;
            let control: string;
            if (f.kind === "textarea") control = `<textarea ${common}>${escapeHtml(f.value ?? "")}</textarea>`;
            else if (f.kind === "select")
              control = `<select ${common}>${(f.options ?? []).map((o) => `<option value="${escapeHtml(o.value)}"${String(f.value) === o.value ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("")}</select>`;
            else if (f.kind === "checkbox") control = `<input type="checkbox" ${common}${f.value ? " checked" : ""}>`;
            else control = `<input type="${f.kind}" ${common}${f.value !== undefined ? ` value="${escapeHtml(f.value)}"` : ""}>`;
            return `<label class="plinth-field" for="${id}"><span>${escapeHtml(f.label)}</span>${control}</label>`;
          })
          .join("") +
        `<button type="submit" class="plinth-button plinth-primary">${escapeHtml(node.submitLabel ?? "Submit")}</button></form>`
      );
    case "progress": {
      const max = node.max ?? 100;
      return `<div class="plinth-progress">${node.label ? `<span>${escapeHtml(node.label)}</span>` : ""}<progress value="${Number(node.value)}" max="${Number(max)}"></progress></div>`;
    }
    case "divider":
      return `<hr class="plinth-divider">`;
  }
}

/** Default styles for rendered UI (scoped to .plinth-ui). */
export const UI_CSS = `.plinth-ui{font:15px/1.5 system-ui,sans-serif;color:#1d1d1f;display:flex;flex-direction:column;gap:12px}
.plinth-ui .plinth-card{border:1px solid #e3e3e8;border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:8px}
.plinth-ui .plinth-card-title{margin:0;font-size:17px}.plinth-ui .plinth-card-subtitle,.plinth-ui .plinth-muted{color:#6e6e73;margin:0}
.plinth-ui .plinth-stack{display:flex;gap:8px}.plinth-ui .plinth-vertical{flex-direction:column}.plinth-ui .plinth-horizontal{flex-direction:row;flex-wrap:wrap}
.plinth-ui .plinth-actions{display:flex;gap:8px;flex-wrap:wrap}.plinth-ui .plinth-button{border-radius:8px;padding:6px 14px;border:1px solid #c7c7cc;background:#fff;cursor:pointer;font:inherit}
.plinth-ui .plinth-primary{background:#1d1d1f;color:#fff;border-color:#1d1d1f}.plinth-ui .plinth-danger{color:#c00;border-color:#c00}
.plinth-ui .plinth-success{color:#1a7f37}.plinth-ui .plinth-warning{color:#9a6700}.plinth-ui .plinth-text{margin:0}
.plinth-ui .plinth-table{border-collapse:collapse}.plinth-ui .plinth-table td,.plinth-ui .plinth-table th{border-bottom:1px solid #e3e3e8;padding:4px 8px;text-align:left}
.plinth-ui .plinth-form{display:flex;flex-direction:column;gap:8px}.plinth-ui .plinth-field{display:flex;flex-direction:column;gap:2px}
.plinth-ui .plinth-image{max-width:100%;border-radius:8px}.plinth-ui pre{background:#f5f5f7;padding:8px;border-radius:8px;overflow:auto}`;

/** Renders a UI tree to safe HTML (validated first). */
export function toHtml(node: UiNode | UiNode[]): string {
  const nodes = Array.isArray(node) ? node : [node];
  return `<div class="plinth-ui">${nodes.map((n) => render(validate(n))).join("")}</div>`;
}

export interface UiActionContext {
  request: Request;
  /** Form values (forms) or {} (buttons). */
  values: Record<string, string | boolean>;
}

export type UiActionHandler = (payload: any, ctx: UiActionContext) => UiNode | UiNode[] | void | Promise<UiNode | UiNode[] | void>;

export interface UiConfig {
  actions?: Record<string, UiActionHandler>;
  /** Path prefix for action calls. Default "/__plinth/ui". */
  path?: string;
}

export const ui = {
  text: (text: string, tone?: Extract<UiNode, { type: "text" }>["tone"]): UiNode => ({ type: "text", text, ...(tone ? { tone } : {}) }),
  heading: (text: string, level: 1 | 2 | 3 = 2): UiNode => ({ type: "heading", text, level }),
  markdown: (markdown: string): UiNode => ({ type: "markdown", markdown }),
  code: (code: string, language?: string): UiNode => ({ type: "code", code, ...(language ? { language } : {}) }),
  stack: (children: UiNode[], direction: "vertical" | "horizontal" = "vertical"): UiNode => ({ type: "stack", children, direction }),
  card: (card: Omit<Extract<UiNode, { type: "card" }>, "type">): UiNode => ({ type: "card", ...card }),
  list: (items: Array<UiNode | string>, ordered = false): UiNode => ({ type: "list", items: items.map((i) => (typeof i === "string" ? ui.text(i) : i)), ordered }),
  table: (columns: string[], rows: Array<Array<string | number | null>>): UiNode => ({ type: "table", columns, rows }),
  image: (src: string, alt: string): UiNode => ({ type: "image", src, alt }),
  link: (href: string, label: string): UiNode => ({ type: "link", href, label }),
  button: (b: Omit<UiButton, "type">): UiButton => ({ type: "button", ...b }),
  form: (f: Omit<Extract<UiNode, { type: "form" }>, "type">): UiNode => ({ type: "form", ...f }),
  progress: (value: number, max = 100, label?: string): UiNode => ({ type: "progress", value, max, ...(label ? { label } : {}) }),
  divider: (): UiNode => ({ type: "divider" }),
  /** Buttons for a set of choices (e.g. from choices.parse); each calls `action` with { choice: id }. */
  choices: (input: ParsedChoices | Choice[], action: string, extra: Record<string, unknown> = {}): UiNode => {
    const list = Array.isArray(input) ? input : input.choices;
    const question = Array.isArray(input) ? undefined : (input.question ?? undefined);
    return {
      type: "card",
      ...(question ? { title: question } : {}),
      actions: list.map((c) => ({ type: "button", label: c.label, action, payload: { ...extra, choice: c.id } })),
    };
  },
  validate,
  toHtml,
  css: UI_CSS,
};

/** Handles POST {path}/actions/:name. Returns null when the path does not match. */
export async function handleUiAction(config: UiConfig, request: Request): Promise<Response | null> {
  const prefix = (config.path ?? "/__plinth/ui").replace(/\/$/, "");
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/actions/")) return null;
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const name = decodeURIComponent(url.pathname.slice(prefix.length + "/actions/".length));
  const handler = config.actions?.[name];
  if (!handler) return Response.json({ error: "unknown_action" }, { status: 404 });
  let body: { payload?: unknown; values?: Record<string, string | boolean> };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const result = await handler(body.payload ?? null, { request, values: body.values ?? {} });
  if (!result) return new Response(null, { status: 204 });
  const nodes = Array.isArray(result) ? result : [result];
  nodes.forEach((n, i) => validate(n, `result[${i}]`));
  return Response.json({ ui: result });
}
