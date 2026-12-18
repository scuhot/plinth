import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { auth } from "./auth.js";
import { realtime } from "./realtime.js";
import { rateLimit } from "./rate-limit.js";
import { log } from "./log.js";

/**
 * Comments: live feedback on pages. Visitors (signed in, or anonymous when allowed)
 * leave comments on a page, optionally anchored to an element or a quoted piece of
 * text, reply in threads and resolve them. With realtime configured, everyone on
 * the page sees changes as they happen. The drop-in widget is plinthjs/comments/client.
 *
 *   defineServer({ comments: {}, realtime: {} })
 *   // in the browser
 *   import { mountComments } from "plinthjs/comments/client";
 *   mountComments();
 */

registerInternalMigration({
  name: "_plinth_011_comments",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_comments (
    id TEXT PRIMARY KEY,
    page TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    parent_id TEXT,
    anchor TEXT,
    body TEXT NOT NULL,
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_comments_page ON _plinth_comments (page, created_at)`,
});

export interface CommentAnchor {
  /** CSS selector of the element the comment is about. */
  selector?: string;
  /** Text the commenter selected, to show and to find again. */
  quote?: string;
  /** Position within the element as fractions (0..1), for pins. */
  x?: number;
  y?: number;
}

export interface Comment {
  id: string;
  page: string;
  threadId: string;
  parentId: string | null;
  anchor: CommentAnchor | null;
  body: string;
  author: { id: string; name: string };
  status: "open" | "resolved";
  createdAt: string;
  updatedAt: string;
}

export interface Thread extends Comment {
  replies: Comment[];
}

export interface Commenter {
  id: string;
  name: string;
  /** May resolve, edit or delete anyone's comments. */
  moderator?: boolean;
}

export interface CommentsConfig {
  /** Who is commenting. Default: the signed-in Auth user (name from user.data.name or the email). Return null to refuse. */
  identify?: (request: Request) => Commenter | null | Promise<Commenter | null>;
  /** Let visitors who are not signed in comment with a name they type. Default false. */
  allowAnonymous?: boolean;
  /** Route prefix. Default "/__plinth/comments". */
  path?: string;
  /** Maximum comment length. Default 5000. */
  maxLength?: number;
  /** Comments per minute per commenter. Default 20. */
  rateLimit?: number;
}

export class CommentsError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

let config: CommentsConfig | null = null;

export function setCommentsConfig(next: CommentsConfig | undefined): void {
  config = next ?? null;
}

/** Normalizes a page key: path only, no query or hash, no trailing slash. */
export function pageKey(page: string): string {
  let p = page;
  try {
    p = new URL(page, "http://x").pathname;
  } catch {
    /* keep as is */
  }
  p = p.replace(/\/+$/, "") || "/";
  if (p.length > 512) throw new CommentsError("Page is too long");
  return p;
}

/** Realtime room for a page (room names are limited, so long pages are hashed). */
export async function pageRoom(page: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pageKey(page))));
  return "comments-" + [...bytes.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const toComment = (r: any): Comment => ({
  id: r.id,
  page: r.page,
  threadId: r.thread_id,
  parentId: r.parent_id ?? null,
  anchor: r.anchor ? JSON.parse(r.anchor) : null,
  body: r.body,
  author: { id: r.author_id, name: r.author_name },
  status: r.status,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function cleanAnchor(a: unknown): CommentAnchor | null {
  if (!a || typeof a !== "object") return null;
  const x = a as Record<string, unknown>;
  const out: CommentAnchor = {};
  if (typeof x.selector === "string" && x.selector.length <= 500) out.selector = x.selector;
  if (typeof x.quote === "string") out.quote = x.quote.slice(0, 500);
  if (typeof x.x === "number" && x.x >= 0 && x.x <= 1) out.x = x.x;
  if (typeof x.y === "number" && x.y >= 0 && x.y <= 1) out.y = x.y;
  return Object.keys(out).length ? out : null;
}

async function publish(page: string, event: Record<string, unknown>): Promise<void> {
  if (!getPlatform().realtime) return;
  await realtime.publish(await pageRoom(page), { type: "comments", ...event }).catch((err) => log.warn("comments publish failed", { error: err }));
}

export const comments = {
  /** Threads on a page, oldest first, each with its replies. */
  async list(page: string, options: { status?: "open" | "resolved" } = {}): Promise<Thread[]> {
    const rows = (await db.query(sql`SELECT * FROM _plinth_comments WHERE page = ${pageKey(page)} ORDER BY created_at, id`)).map(toComment);
    const threads = new Map<string, Thread>();
    for (const c of rows) if (!c.parentId) threads.set(c.id, { ...c, replies: [] });
    for (const c of rows) if (c.parentId) threads.get(c.threadId)?.replies.push(c);
    return [...threads.values()].filter((t) => !options.status || t.status === options.status);
  },

  async get(id: string): Promise<Comment | null> {
    const r = await db.first(sql`SELECT * FROM _plinth_comments WHERE id = ${id}`);
    return r ? toComment(r) : null;
  },

  async add(input: { page: string; body: string; author: Commenter; anchor?: CommentAnchor | null; parentId?: string | null }): Promise<Comment> {
    const body = input.body?.trim();
    const max = config?.maxLength ?? 5000;
    if (!body) throw new CommentsError("A comment needs text");
    if (body.length > max) throw new CommentsError(`Comments are limited to ${max} characters`);
    const page = pageKey(input.page);
    let threadId: string;
    const id = `cm_${crypto.randomUUID().replace(/-/g, "")}`;
    if (input.parentId) {
      const parent = await comments.get(input.parentId);
      if (!parent || parent.page !== page) throw new CommentsError("Unknown parent comment", 404);
      threadId = parent.threadId;
    } else threadId = id;
    const now = new Date().toISOString();
    const anchor = input.parentId ? null : cleanAnchor(input.anchor);
    await db.run(sql`INSERT INTO _plinth_comments (id, page, thread_id, parent_id, anchor, body, author_id, author_name, status, created_at, updated_at)
      VALUES (${id}, ${page}, ${threadId}, ${input.parentId ?? null}, ${anchor ? JSON.stringify(anchor) : null}, ${body},
              ${input.author.id}, ${input.author.name.slice(0, 100)}, 'open', ${now}, ${now})`);
    if (input.parentId) await db.run(sql`UPDATE _plinth_comments SET status = 'open', updated_at = ${now} WHERE id = ${threadId}`);
    const comment = (await comments.get(id))!;
    await publish(page, { event: "added", comment });
    return comment;
  },

  async update(id: string, by: Commenter, patch: { body?: string; status?: "open" | "resolved" }): Promise<Comment> {
    const c = await comments.get(id);
    if (!c) throw new CommentsError("Comment not found", 404);
    const now = new Date().toISOString();
    if (patch.body !== undefined) {
      if (c.author.id !== by.id && !by.moderator) throw new CommentsError("Only the author can edit a comment", 403);
      const body = patch.body.trim();
      if (!body || body.length > (config?.maxLength ?? 5000)) throw new CommentsError("Invalid comment text");
      await db.run(sql`UPDATE _plinth_comments SET body = ${body}, updated_at = ${now} WHERE id = ${id}`);
    }
    if (patch.status !== undefined) {
      if (patch.status !== "open" && patch.status !== "resolved") throw new CommentsError("Invalid status");
      // Anyone who can comment may resolve or reopen a thread.
      await db.run(sql`UPDATE _plinth_comments SET status = ${patch.status}, updated_at = ${now} WHERE id = ${c.threadId}`);
    }
    const updated = (await comments.get(id))!;
    await publish(c.page, { event: "updated", comment: updated });
    return updated;
  },

  async delete(id: string, by: Commenter): Promise<void> {
    const c = await comments.get(id);
    if (!c) throw new CommentsError("Comment not found", 404);
    if (c.author.id !== by.id && !by.moderator) throw new CommentsError("Only the author can delete a comment", 403);
    if (c.parentId) await db.run(sql`DELETE FROM _plinth_comments WHERE id = ${id}`);
    else await db.run(sql`DELETE FROM _plinth_comments WHERE thread_id = ${id}`);
    await publish(c.page, { event: "deleted", id, threadId: c.threadId });
  },

  pageRoom,
};

async function identify(request: Request, typedName?: unknown): Promise<Commenter | null> {
  if (config?.identify) return config.identify(request);
  const user = await auth.getUser(request);
  if (user) {
    const name = typeof user.data.name === "string" && user.data.name ? user.data.name : user.email.split("@")[0]!;
    return { id: user.id, name };
  }
  if (!config?.allowAnonymous) return null;
  // Anonymous commenters are identified by a random id kept in a cookie.
  const cookie = request.headers.get("cookie") ?? "";
  const anon = /(?:^|;\s*)plinth_commenter=([A-Za-z0-9_-]{16,64})/.exec(cookie)?.[1];
  const name = typeof typedName === "string" && typedName.trim() ? typedName.trim().slice(0, 60) : "Guest";
  return { id: `anon:${anon ?? crypto.randomUUID().replace(/-/g, "")}`, name };
}

/** Routes: GET ?page=, POST, PATCH /:id, DELETE /:id under the comments path. */
export async function handleCommentsRoute(request: Request): Promise<Response | null> {
  if (!config) return null;
  const prefix = (config.path ?? "/__plinth/comments").replace(/\/$/, "");
  const url = new URL(request.url);
  if (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) return null;
  const id = url.pathname.slice(prefix.length + 1) || null;
  try {
    if (request.method === "GET" && !id) {
      const page = url.searchParams.get("page");
      if (!page) throw new CommentsError("page is required");
      const me = await identify(request);
      return Response.json({
        threads: await comments.list(page),
        me: me && !me.id.startsWith("anon:") ? me : me ? { id: me.id, name: me.name, anonymous: true } : null,
        room: getPlatform().realtime ? await pageRoom(page) : null,
        canComment: !!me || !!config.allowAnonymous,
      });
    }
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) throw new CommentsError("Cross-site requests are not allowed", 403);
    const body = request.method === "DELETE" ? {} : ((await request.json().catch(() => ({}))) as Record<string, unknown>);
    const me = await identify(request, body.name);
    if (!me) throw new CommentsError("Sign in to comment", 401);
    const rl = await rateLimit({ key: `comments:${me.id}`, limit: config.rateLimit ?? 20, window: 60 });
    if (!rl.ok) throw new CommentsError("Too many comments, slow down", 429);
    if (request.method === "POST" && !id) {
      const comment = await comments.add({
        page: String(body.page ?? ""),
        body: String(body.body ?? ""),
        anchor: body.anchor as CommentAnchor,
        parentId: (body.parentId as string) ?? null,
        author: me,
      });
      const headers: Record<string, string> = {};
      if (me.id.startsWith("anon:") && !/plinth_commenter=/.test(request.headers.get("cookie") ?? "")) {
        headers["set-cookie"] = `plinth_commenter=${me.id.slice(5)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${url.protocol === "https:" ? "; Secure" : ""}`;
      }
      return Response.json(comment, { status: 201, headers });
    }
    if (request.method === "PATCH" && id) {
      return Response.json(await comments.update(id, me, { body: body.body as string | undefined, status: body.status as "open" | "resolved" | undefined }));
    }
    if (request.method === "DELETE" && id) {
      await comments.delete(id, me);
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  } catch (err) {
    if (err instanceof CommentsError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
