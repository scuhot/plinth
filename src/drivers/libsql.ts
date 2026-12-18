import type { DbDriver, DbStatement, Row, SqlValue } from "../runtime/platform.js";

/**
 * Database driver for libSQL / Turso over HTTP (Hrana v2 pipeline protocol).
 * Plain fetch, no client library, so it runs on any serverless runtime. SQLite
 * dialect, which keeps queries and migrations identical to the Node and
 * Cloudflare adapters.
 */

export interface LibsqlOptions {
  /** libsql://, https:// or http:// URL of the database. */
  url: string;
  authToken?: string;
  fetch?: typeof fetch;
}

type HranaValue =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

interface HranaStmt {
  sql: string;
  args: HranaValue[];
  want_rows?: boolean;
}

interface ExecuteResult {
  cols: Array<{ name: string | null }>;
  rows: HranaValue[][];
  affected_row_count: number;
  last_insert_rowid: string | null;
}

const toB64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

function encodeValue(v: SqlValue): HranaValue {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  if (typeof v === "bigint") return { type: "integer", value: v.toString() };
  if (typeof v === "number") return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  if (v instanceof Uint8Array) return { type: "blob", base64: toB64(v) };
  return { type: "text", value: String(v) };
}

function decodeValue(v: HranaValue): unknown {
  switch (v.type) {
    case "null":
      return null;
    case "integer": {
      const n = BigInt(v.value);
      return n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(n) : n;
    }
    case "float":
      return v.value;
    case "text":
      return v.value;
    case "blob":
      return Uint8Array.from(atob(v.base64), (c) => c.charCodeAt(0));
  }
}

function toRows(r: ExecuteResult): Row[] {
  return r.rows.map((row) => {
    const out: Row = {};
    r.cols.forEach((c, i) => (out[c.name ?? String(i)] = decodeValue(row[i]!)));
    return out;
  });
}

export function libsqlDb(options: LibsqlOptions): DbDriver {
  const base = options.url.replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const stmt = (s: DbStatement): HranaStmt => ({ sql: s.sql, args: (s.params ?? []).map(encodeValue), want_rows: true });

  async function pipeline(requests: unknown[]): Promise<any[]> {
    const res = await doFetch(`${base}/v2/pipeline`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.authToken ? { authorization: `Bearer ${options.authToken}` } : {}),
      },
      body: JSON.stringify({ requests: [...requests, { type: "close" }] }),
    });
    if (!res.ok) throw new Error(`[plinth] libSQL HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { results: any[] };
    return body.results;
  }

  async function execute(s: DbStatement): Promise<ExecuteResult> {
    const [r] = await pipeline([{ type: "execute", stmt: stmt(s) }]);
    if (r.type === "error") throw new Error(r.error?.message ?? "libSQL error");
    return r.response.result as ExecuteResult;
  }

  return {
    async all(sql, params) {
      return toRows(await execute({ sql, params }));
    },
    async run(sql, params) {
      const r = await execute({ sql, params });
      return { changes: r.affected_row_count, lastRowId: r.last_insert_rowid == null ? null : Number(r.last_insert_rowid) };
    },
    async batch(statements) {
      if (!statements.length) return;
      // One atomic Hrana batch: BEGIN, each statement only if the previous succeeded,
      // COMMIT if all succeeded, otherwise ROLLBACK.
      const steps: any[] = [{ stmt: { sql: "BEGIN", args: [] } }];
      statements.forEach((s, i) => steps.push({ condition: { type: "ok", step: i }, stmt: stmt(s) }));
      const last = steps.length - 1;
      steps.push({ condition: { type: "ok", step: last }, stmt: { sql: "COMMIT", args: [] } });
      const commit = steps.length - 1;
      steps.push({ condition: { type: "not", cond: { type: "ok", step: commit } }, stmt: { sql: "ROLLBACK", args: [] } });
      const [r] = await pipeline([{ type: "batch", batch: { steps } }]);
      if (r.type === "error") throw new Error(r.error?.message ?? "libSQL batch error");
      const errors: Array<{ message: string } | null> = r.response.result.step_errors ?? [];
      const firstError = errors.find((e, i) => e && i > 0 && i <= statements.length);
      if (firstError) throw new Error(firstError.message);
      if (errors[commit]) throw new Error(errors[commit]!.message);
    },
  };
}
