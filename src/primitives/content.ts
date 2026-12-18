import { db, sql, registerInternalMigration } from "./db.js";

/**
 * Content and Sources: read-only content access for agents.
 *
 * content.fetch(url)   Fetches a page or document and returns clean Markdown, the
 *                      title, links and metadata (HTML, Markdown, text and JSON).
 * content.parse(html)  Same conversion for HTML you already have (e.g. from Browser).
 * source(name)         A searchable, read-only collection of documents: add or ingest
 *                      documents, then search them with ranked full-text search
 *                      (SQLite FTS5 on every adapter: node:sqlite, D1, libSQL).
 */

registerInternalMigration({
  name: "_plinth_006_sources",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_source_docs (
    source TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT,
    text TEXT NOT NULL,
    metadata TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source, id)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS _plinth_source_chunks USING fts5(
    source UNINDEXED, doc_id UNINDEXED, chunk UNINDEXED, title, text, tokenize = 'porter unicode61'
  )`,
});

// ---------------------------------------------------------------------------
// HTML -> Markdown
// ---------------------------------------------------------------------------

interface Node {
  tag: string;
  attrs: Record<string, string>;
  children: Array<Node | string>;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title", "noscript", "template", "svg"]);
const DROP = new Set(["script", "style", "noscript", "template", "svg", "iframe", "form", "button", "nav", "footer", "aside", "header", "dialog", "canvas", "select", "input"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "table", "tr", "hr", "figure", "figcaption", "dl", "dt", "dd", "body", "html"]);
// Implicitly closed by a following sibling of these tags.
const AUTO_CLOSE: Record<string, string[]> = { p: [...BLOCK], li: ["li"], dt: ["dt", "dd"], dd: ["dt", "dd"], tr: ["tr"], td: ["td", "th", "tr"], th: ["td", "th", "tr"], option: ["option"] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", laquo: "\u00ab", raquo: "\u00bb", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", middot: "\u00b7", bull: "\u2022" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function parseHtml(html: string): Node {
  const root: Node = { tag: "#root", attrs: {}, children: [] };
  const stack: Node[] = [root];
  const top = () => stack[stack.length - 1]!;
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m.index > last) top().children.push(decodeEntities(html.slice(last, m.index)));
    last = re.lastIndex;
    const tagName = m[1]?.toLowerCase();
    if (!tagName) continue; // comment / doctype
    if (m[0][1] === "/") {
      const idx = stack.map((n) => n.tag).lastIndexOf(tagName);
      if (idx > 0) stack.length = idx;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of (m[2] ?? "").matchAll(/([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attrs[a[1]!.toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    }
    while (stack.length > 1 && AUTO_CLOSE[top().tag]?.includes(tagName)) stack.pop();
    const node: Node = { tag: tagName, attrs, children: [] };
    top().children.push(node);
    if (RAW.has(tagName)) {
      const close = html.toLowerCase().indexOf(`</${tagName}`, last);
      const end = close === -1 ? html.length : close;
      node.children.push(html.slice(last, end));
      const gt = html.indexOf(">", end);
      re.lastIndex = last = gt === -1 ? html.length : gt + 1;
      continue;
    }
    if (!VOID.has(tagName) && !m[3]) stack.push(node);
  }
  if (last < html.length) top().children.push(decodeEntities(html.slice(last)));
  return root;
}

function find(node: Node, pred: (n: Node) => boolean): Node | null {
  for (const c of node.children) {
    if (typeof c === "string") continue;
    if (pred(c)) return c;
    const f = find(c, pred);
    if (f) return f;
  }
  return null;
}

function textOf(node: Node | string): string {
  if (typeof node === "string") return node;
  if (RAW.has(node.tag) && node.tag !== "title") return "";
  return node.children.map(textOf).join("");
}

function resolveUrl(href: string, base?: string): string {
  try {
    return base ? new URL(href, base).href : href;
  } catch {
    return href;
  }
}

/** Picks the main content: <main>, <article>, [role=main], else the element with the most paragraph text. */
function mainContent(root: Node): Node {
  const explicit = find(root, (n) => n.tag === "main" || n.attrs.role === "main") ?? find(root, (n) => n.tag === "article");
  if (explicit) return explicit;
  const body = find(root, (n) => n.tag === "body") ?? root;
  let best: { node: Node; score: number } = { node: body, score: 0 };
  const visit = (n: Node) => {
    if (DROP.has(n.tag)) return;
    const own = n.children
      .filter((c): c is Node => typeof c !== "string" && c.tag === "p")
      .reduce((sum, p) => sum + textOf(p).trim().length, 0);
    if (own > best.score) best = { node: n, score: own };
    for (const c of n.children) if (typeof c !== "string") visit(c);
  };
  visit(body);
  return best.score > 200 ? best.node : body;
}

function toMarkdown(node: Node, base: string | undefined, links: Array<{ text: string; url: string }>): string {
  const inline = (n: Node | string): string => {
    if (typeof n === "string") return n.replace(/\s+/g, " ");
    if (DROP.has(n.tag)) return "";
    const kids = () => n.children.map(inline).join("");
    switch (n.tag) {
      case "br":
        return "  \n";
      case "strong":
      case "b": {
        const t = kids().trim();
        return t ? `**${t}**` : "";
      }
      case "em":
      case "i": {
        const t = kids().trim();
        return t ? `*${t}*` : "";
      }
      case "code":
        return "`" + textOf(n).replace(/`/g, "\\`") + "`";
      case "a": {
        const t = kids().trim();
        const href = n.attrs.href;
        if (!href || href.startsWith("javascript:") || !t) return t;
        const url = resolveUrl(href, base);
        links.push({ text: t, url });
        return `[${t}](${url})`;
      }
      case "img":
        return n.attrs.alt ? `![${n.attrs.alt}](${resolveUrl(n.attrs.src ?? "", base)})` : "";
      default:
        return BLOCK.has(n.tag) ? "\n\n" + block(n) + "\n\n" : kids();
    }
  };
  const block = (n: Node, depth = 0): string => {
    if (DROP.has(n.tag)) return "";
    switch (n.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const t = n.children.map(inline).join("").trim();
        return t ? `${"#".repeat(Number(n.tag[1]))} ${t}` : "";
      }
      case "hr":
        return "---";
      case "pre":
        return "```\n" + textOf(n).replace(/\n$/, "") + "\n```";
      case "blockquote":
        return children(n, depth)
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">"))
          .join("\n");
      case "ul":
      case "ol": {
        let i = 0;
        return n.children
          .filter((c): c is Node => typeof c !== "string" && c.tag === "li")
          .map((li) => {
            const marker = n.tag === "ol" ? `${++i}.` : "-";
            const body = children(li, depth + 1).trim().replace(/\n{2,}/g, "\n");
            return `${"  ".repeat(depth)}${marker} ${body.split("\n").join("\n" + "  ".repeat(depth + 1))}`;
          })
          .join("\n");
      }
      case "table": {
        const rows: string[][] = [];
        const collect = (x: Node) => {
          for (const c of x.children) {
            if (typeof c === "string") continue;
            if (c.tag === "tr") rows.push(c.children.filter((d): d is Node => typeof d !== "string" && (d.tag === "td" || d.tag === "th")).map((d) => d.children.map(inline).join("").trim().replace(/\|/g, "\\|")));
            else collect(c);
          }
        };
        collect(n);
        if (!rows.length) return "";
        const width = Math.max(...rows.map((r) => r.length));
        const line = (r: string[]) => "| " + Array.from({ length: width }, (_, k) => r[k] ?? "").join(" | ") + " |";
        return [line(rows[0]!), "| " + Array(width).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
      }
      default:
        return children(n, depth);
    }
  };
  const children = (n: Node, depth: number): string => {
    let out = "";
    let buf = "";
    const flush = () => {
      const t = buf.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
      if (t) out += t + "\n\n";
      buf = "";
    };
    for (const c of n.children) {
      if (typeof c !== "string" && (BLOCK.has(c.tag) || ["ul", "ol", "pre", "table"].includes(c.tag))) {
        flush();
        const b = block(c, depth).trim();
        if (b) out += b + "\n\n";
      } else buf += inline(c);
    }
    flush();
    return out.trim();
  };
  return block(node);
}

export interface ParsedContent {
  url: string | null;
  title: string;
  description: string | null;
  /** Clean Markdown of the main content. */
  markdown: string;
  /** Plain text (Markdown without link targets and emphasis). */
  text: string;
  links: Array<{ text: string; url: string }>;
  contentType: string;
}

function plain(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|\*|`)/g, "")
    .replace(/^#+ /gm, "")
    .trim();
}

function parse(html: string, options: { url?: string } = {}): ParsedContent {
  const root = parseHtml(html);
  const head = find(root, (n) => n.tag === "head") ?? root;
  const meta = (name: string) =>
    find(head, (n) => n.tag === "meta" && (n.attrs.name === name || n.attrs.property === name))?.attrs.content ?? null;
  const base = find(head, (n) => n.tag === "base")?.attrs.href ?? options.url;
  const titleNode = find(root, (n) => n.tag === "title");
  const h1 = find(root, (n) => n.tag === "h1");
  const title = (meta("og:title") ?? (titleNode ? textOf(titleNode) : h1 ? textOf(h1) : "")).trim().replace(/\s+/g, " ");
  const links: ParsedContent["links"] = [];
  const markdown = toMarkdown(mainContent(root), base, links).replace(/\n{3,}/g, "\n\n").trim();
  return {
    url: options.url ?? null,
    title,
    description: meta("description") ?? meta("og:description"),
    markdown,
    text: plain(markdown),
    links,
    contentType: "text/html",
  };
}

export class ContentError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function fetchContent(
  url: string,
  options: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number; fetch?: typeof fetch } = {},
): Promise<ParsedContent> {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ContentError(`Unsupported protocol ${u.protocol}`);
  const res = await (options.fetch ?? fetch)(url, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; Plinth/0.4; +https://github.com/scuhot/plinth)", accept: "text/html,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5", ...options.headers },
    redirect: "follow",
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  if (!res.ok) throw new ContentError(`Fetching ${url} failed with ${res.status}`, res.status);
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const max = options.maxBytes ?? 5_000_000;
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > max) throw new ContentError(`Document is larger than ${max} bytes`);
  const body = new TextDecoder().decode(buf);
  const finalUrl = res.url || url;
  if (type === "text/html" || type === "application/xhtml+xml" || (!type && /^\s*</.test(body))) return parse(body, { url: finalUrl });
  if (type === "application/json" || type.endsWith("+json")) {
    const markdown = "```json\n" + JSON.stringify(JSON.parse(body), null, 2) + "\n```";
    return { url: finalUrl, title: u.pathname.split("/").pop() || u.host, description: null, markdown, text: body, links: [], contentType: type };
  }
  if (type.startsWith("text/")) {
    const title = type === "text/markdown" ? (/^#\s+(.+)$/m.exec(body)?.[1] ?? "") : u.pathname.split("/").pop() || u.host;
    return { url: finalUrl, title: title.trim(), description: null, markdown: body.trim(), text: plain(body), links: [], contentType: type };
  }
  throw new ContentError(`Unsupported content type "${type}"`);
}

export const content = { fetch: fetchContent, parse };

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export interface SourceDocument {
  id: string;
  title: string;
  text: string;
  url?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SourceHit {
  id: string;
  title: string;
  url: string | null;
  /** Excerpt around the match, with matches wrapped in ** **. */
  snippet: string;
  /** Lower is better (BM25). */
  score: number;
  metadata: Record<string, unknown>;
}

/** Splits text into ~maxChars chunks on paragraph boundaries, so hits point at a passage. */
export function chunkText(text: string, maxChars = 1500): string[] {
  const paras = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > maxChars) {
      chunks.push(cur);
      cur = "";
    }
    if (p.length > maxChars) {
      for (let i = 0; i < p.length; i += maxChars) chunks.push(p.slice(i, i + maxChars));
      continue;
    }
    cur = cur ? cur + "\n\n" + p : p;
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [""];
}

/** Turns free text into a safe FTS5 query: every word must appear (prefix match on the last). */
export function ftsQuery(q: string, mode: "all" | "any" = "all"): string {
  const words = q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (!words.length) return '""';
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(mode === "all" ? " AND " : " OR ");
}

export interface Source {
  readonly name: string;
  add(doc: SourceDocument): Promise<void>;
  /** Fetches a URL with content.fetch and adds it (id defaults to the URL). */
  ingest(url: string, options?: { id?: string; metadata?: Record<string, unknown> }): Promise<SourceDocument>;
  get(id: string): Promise<(SourceDocument & { updatedAt: string }) | null>;
  remove(id: string): Promise<void>;
  list(options?: { limit?: number; offset?: number }): Promise<Array<{ id: string; title: string; url: string | null; updatedAt: string }>>;
  search(query: string, options?: { limit?: number; mode?: "all" | "any" }): Promise<SourceHit[]>;
  count(): Promise<number>;
}

export function source(name: string): Source {
  const src: Source = {
    name,
    async add(doc) {
      if (!doc.id) throw new TypeError("[plinth] source.add: id is required");
      const now = new Date().toISOString();
      const chunks = chunkText(doc.text);
      await db.batch([
        sql`INSERT INTO _plinth_source_docs (source, id, title, url, text, metadata, updated_at)
            VALUES (${name}, ${doc.id}, ${doc.title}, ${doc.url ?? null}, ${doc.text}, ${JSON.stringify(doc.metadata ?? {})}, ${now})
            ON CONFLICT(source, id) DO UPDATE SET title = excluded.title, url = excluded.url, text = excluded.text,
              metadata = excluded.metadata, updated_at = excluded.updated_at`,
        sql`DELETE FROM _plinth_source_chunks WHERE source = ${name} AND doc_id = ${doc.id}`,
        ...chunks.map(
          (chunk, i) =>
            sql`INSERT INTO _plinth_source_chunks (source, doc_id, chunk, title, text) VALUES (${name}, ${doc.id}, ${i}, ${doc.title}, ${chunk})`,
        ),
      ]);
    },
    async ingest(url, options = {}) {
      const c = await fetchContent(url);
      const doc: SourceDocument = {
        id: options.id ?? url,
        title: c.title || url,
        text: c.markdown,
        url: c.url ?? url,
        metadata: { ...(c.description ? { description: c.description } : {}), ...options.metadata },
      };
      await src.add(doc);
      return doc;
    },
    async get(id) {
      const row = await db.first<{ id: string; title: string; url: string | null; text: string; metadata: string; updated_at: string }>(
        sql`SELECT id, title, url, text, metadata, updated_at FROM _plinth_source_docs WHERE source = ${name} AND id = ${id}`,
      );
      return row ? { id: row.id, title: row.title, url: row.url, text: row.text, metadata: JSON.parse(row.metadata), updatedAt: row.updated_at } : null;
    },
    async remove(id) {
      await db.batch([
        sql`DELETE FROM _plinth_source_docs WHERE source = ${name} AND id = ${id}`,
        sql`DELETE FROM _plinth_source_chunks WHERE source = ${name} AND doc_id = ${id}`,
      ]);
    },
    async list(options = {}) {
      const rows = await db.query<{ id: string; title: string; url: string | null; updated_at: string }>(
        sql`SELECT id, title, url, updated_at FROM _plinth_source_docs WHERE source = ${name} ORDER BY updated_at DESC, id
            LIMIT ${options.limit ?? 100} OFFSET ${options.offset ?? 0}`,
      );
      return rows.map((r) => ({ id: r.id, title: r.title, url: r.url, updatedAt: r.updated_at }));
    },
    async count() {
      const r = await db.first<{ n: number }>(sql`SELECT COUNT(*) AS n FROM _plinth_source_docs WHERE source = ${name}`);
      return Number(r?.n ?? 0);
    },
    async search(query, options = {}) {
      const limit = Math.min(options.limit ?? 10, 50);
      const rows = await db.query<{ doc_id: string; snippet: string; score: number; title: string; url: string | null; metadata: string }>(
        sql`SELECT c.doc_id, snippet(_plinth_source_chunks, 4, '**', '**', ' ... ', 24) AS snippet,
                   bm25(_plinth_source_chunks, 0, 0, 0, 5.0, 1.0) AS score, d.title, d.url, d.metadata
            FROM _plinth_source_chunks c
            JOIN _plinth_source_docs d ON d.source = c.source AND d.id = c.doc_id
            WHERE _plinth_source_chunks MATCH ${ftsQuery(query, options.mode)} AND c.source = ${name}
            ORDER BY score LIMIT ${limit * 3}`,
      );
      // Best chunk per document.
      const seen = new Set<string>();
      const hits: SourceHit[] = [];
      for (const r of rows) {
        if (seen.has(r.doc_id)) continue;
        seen.add(r.doc_id);
        hits.push({ id: r.doc_id, title: r.title, url: r.url, snippet: r.snippet, score: Number(r.score), metadata: JSON.parse(r.metadata) });
        if (hits.length >= limit) break;
      }
      return hits;
    },
  };
  return src;
}
