import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";

/**
 * Workspace: a persistent file tree, typically one per agent, task or user.
 * File contents live in Blob storage and a small index in the database makes
 * directory listings, globbing and stats cheap. Works on every adapter.
 *
 *   const ws = workspace("task-42");
 *   await ws.write("notes/plan.md", "# Plan");
 *   await ws.list("notes");            // [{ path: "notes/plan.md", ... }]
 *   await ws.glob("**\/*.md");
 */

registerInternalMigration({
  name: "_plinth_005_workspaces",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_workspace_files (
    workspace TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace, path)
  )`,
});

export interface WorkspaceEntry {
  path: string;
  type: "file" | "dir";
  size: number;
  updatedAt: string | null;
}

export class WorkspacePathError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Normalizes a relative path ("./a//b/../c" -> "a/c"); rejects escapes and absolute paths. */
export function normalizePath(input: string): string {
  const raw = input.replace(/\\/g, "/");
  if (raw.startsWith("/")) return normalizePath(raw.slice(1));
  const out: string[] = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) throw new WorkspacePathError(`Path escapes the workspace: ${input}`);
      out.pop();
      continue;
    }
    if (seg.includes("\0")) throw new WorkspacePathError("Invalid path");
    out.push(seg);
  }
  return out.join("/");
}

/** Glob to RegExp: "*" within a segment, "**" across segments, "?" one char, "{a,b}" alternatives. */
export function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const slash = pattern[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = pattern.indexOf("}", i);
      if (end === -1) re += "\\{";
      else {
        re += "(?:" + pattern.slice(i + 1, end).split(",").map((p) => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|") + ")";
        i = end;
      }
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  tsx: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
};

function guessType(path: string, data: string | Uint8Array): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[ext] ?? (typeof data === "string" ? "text/plain; charset=utf-8" : "application/octet-stream");
}

export interface Workspace {
  readonly id: string;
  write(path: string, data: string | Uint8Array, options?: { contentType?: string }): Promise<WorkspaceEntry>;
  append(path: string, text: string): Promise<WorkspaceEntry>;
  read(path: string): Promise<string | null>;
  readBytes(path: string): Promise<Uint8Array | null>;
  stat(path: string): Promise<WorkspaceEntry | null>;
  exists(path: string): Promise<boolean>;
  /** Direct children of a directory ("" for the root), or every file below it with recursive. */
  list(dir?: string, options?: { recursive?: boolean }): Promise<WorkspaceEntry[]>;
  glob(pattern: string): Promise<string[]>;
  delete(path: string, options?: { recursive?: boolean }): Promise<number>;
  move(from: string, to: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  /** Every file as text (binary files are skipped), e.g. to hand to a sandbox. */
  files(options?: { glob?: string; maxBytes?: number }): Promise<Record<string, string>>;
  /** Deletes every file in the workspace. */
  clear(): Promise<void>;
}

const blobKey = (ws: string, path: string) => `_workspaces/${encodeURIComponent(ws)}/${path}`;

export function workspace(id: string): Workspace {
  if (!id || /[\0/]/.test(id)) throw new WorkspacePathError("Workspace id must be a non-empty string without '/'");

  const fileRow = async (path: string) =>
    db.first<{ path: string; size: number; content_type: string; updated_at: string }>(
      sql`SELECT path, size, content_type, updated_at FROM _plinth_workspace_files WHERE workspace = ${id} AND path = ${path}`,
    );
  const toEntry = (r: { path: string; size: number; updated_at: string }): WorkspaceEntry => ({
    path: r.path,
    type: "file",
    size: Number(r.size),
    updatedAt: r.updated_at,
  });
  const filesUnder = async (dir: string) => {
    const prefix = dir ? dir + "/" : "";
    return db.query<{ path: string; size: number; content_type: string; updated_at: string }>(
      sql`SELECT path, size, content_type, updated_at FROM _plinth_workspace_files
          WHERE workspace = ${id} AND substr(path, 1, ${prefix.length}) = ${prefix} ORDER BY path`,
    );
  };

  const ws: Workspace = {
    id,
    async write(path, data, options = {}) {
      const p = normalizePath(path);
      if (!p) throw new WorkspacePathError("Cannot write to the workspace root");
      const existingDir = await filesUnder(p);
      if (existingDir.length) throw new WorkspacePathError(`"${p}" is a directory`);
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      const contentType = options.contentType ?? guessType(p, data);
      await getPlatform().blob.put(blobKey(id, p), bytes, { contentType, metadata: {} });
      const updatedAt = new Date().toISOString();
      await db.run(sql`INSERT INTO _plinth_workspace_files (workspace, path, size, content_type, updated_at)
        VALUES (${id}, ${p}, ${bytes.byteLength}, ${contentType}, ${updatedAt})
        ON CONFLICT(workspace, path) DO UPDATE SET size = excluded.size, content_type = excluded.content_type, updated_at = excluded.updated_at`);
      return { path: p, type: "file", size: bytes.byteLength, updatedAt };
    },
    async append(path, text) {
      return ws.write(path, ((await ws.read(path)) ?? "") + text);
    },
    async readBytes(path) {
      const p = normalizePath(path);
      if (!(await fileRow(p))) return null;
      const got = await getPlatform().blob.get(blobKey(id, p));
      return got ? got.data : null;
    },
    async read(path) {
      const bytes = await ws.readBytes(path);
      return bytes ? decoder.decode(bytes) : null;
    },
    async stat(path) {
      const p = normalizePath(path);
      if (!p) return { path: "", type: "dir", size: 0, updatedAt: null };
      const row = await fileRow(p);
      if (row) return toEntry(row);
      return (await filesUnder(p)).length ? { path: p, type: "dir", size: 0, updatedAt: null } : null;
    },
    async exists(path) {
      return (await ws.stat(path)) !== null;
    },
    async list(dir = "", options = {}) {
      const d = normalizePath(dir);
      const rows = await filesUnder(d);
      if (options.recursive) return rows.map(toEntry);
      const prefix = d ? d + "/" : "";
      const out = new Map<string, WorkspaceEntry>();
      for (const r of rows) {
        const rest = r.path.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) out.set(r.path, toEntry(r));
        else {
          const sub = prefix + rest.slice(0, slash);
          if (!out.has(sub)) out.set(sub, { path: sub, type: "dir", size: 0, updatedAt: null });
        }
      }
      return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
    },
    async glob(pattern) {
      const re = globToRegExp(normalizePath(pattern) || "**");
      return (await filesUnder("")).map((r) => r.path).filter((p) => re.test(p));
    },
    async delete(path, options = {}) {
      const p = normalizePath(path);
      const targets = (await fileRow(p)) ? [p] : options.recursive ? (await filesUnder(p)).map((r) => r.path) : [];
      if (!targets.length && !(await fileRow(p)) && (await filesUnder(p)).length) {
        throw new WorkspacePathError(`"${p}" is a directory; pass { recursive: true }`);
      }
      for (const t of targets) {
        await getPlatform().blob.delete(blobKey(id, t));
        await db.run(sql`DELETE FROM _plinth_workspace_files WHERE workspace = ${id} AND path = ${t}`);
      }
      return targets.length;
    },
    async copy(from, to) {
      const src = normalizePath(from);
      const dst = normalizePath(to);
      const row = await fileRow(src);
      if (row) {
        const data = await ws.readBytes(src);
        await ws.write(dst, data!, { contentType: row.content_type });
        return;
      }
      const rows = await filesUnder(src);
      if (!rows.length) throw new WorkspacePathError(`No such file or directory: ${src}`);
      for (const r of rows) {
        const data = await ws.readBytes(r.path);
        await ws.write(dst + r.path.slice(src.length), data!, { contentType: r.content_type });
      }
    },
    async move(from, to) {
      const src = normalizePath(from);
      const dst = normalizePath(to);
      if (src === dst) return;
      if (dst.startsWith(src + "/")) throw new WorkspacePathError("Cannot move a directory into itself");
      await ws.copy(src, dst);
      await ws.delete(src, { recursive: true });
    },
    async files(options = {}) {
      const re = options.glob ? globToRegExp(normalizePath(options.glob)) : null;
      const max = options.maxBytes ?? 1_000_000;
      const out: Record<string, string> = {};
      let total = 0;
      for (const r of await filesUnder("")) {
        if (re && !re.test(r.path)) continue;
        if (!/^(text\/|application\/(json|javascript|xml))|svg/.test(r.content_type)) continue;
        if (total + Number(r.size) > max) break;
        const text = await ws.read(r.path);
        if (text === null) continue;
        out[r.path] = text;
        total += Number(r.size);
      }
      return out;
    },
    async clear() {
      await ws.delete("", { recursive: true });
    },
  };
  return ws;
}
