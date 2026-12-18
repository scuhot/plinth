import { getPlatform, type DbStatement, type Row, type RunResult, type SqlValue } from "../runtime/platform.js";

/** A SQL query built with the `sql` tagged template. Values are always bound, never interpolated. */
export interface SqlQuery extends DbStatement {
  readonly __sql: true;
}

export function sql(strings: TemplateStringsArray, ...values: SqlValue[]): SqlQuery {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) text += "?" + (strings[i + 1] ?? "");
  return { sql: text, params: values.map(normalize), __sql: true };
}

function normalize(value: SqlValue): SqlValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function toStatement(query: SqlQuery | string, params?: SqlValue[]): DbStatement {
  if (typeof query === "string") return { sql: query, params: (params ?? []).map(normalize) };
  return query;
}

/**
 * Relational database. SQLite dialect on every adapter (node:sqlite locally and on Node,
 * D1 on Cloudflare), so the same SQL runs everywhere.
 */
export const db = {
  async query<T = Row>(query: SqlQuery | string, params?: SqlValue[]): Promise<T[]> {
    await ensureMigrated();
    const s = toStatement(query, params);
    return (await getPlatform().db.all(s.sql, s.params)) as T[];
  },
  async first<T = Row>(query: SqlQuery | string, params?: SqlValue[]): Promise<T | null> {
    const rows = await db.query<T>(query, params);
    return rows[0] ?? null;
  },
  async run(query: SqlQuery | string, params?: SqlValue[]): Promise<RunResult> {
    await ensureMigrated();
    const s = toStatement(query, params);
    return getPlatform().db.run(s.sql, s.params);
  },
  /** Runs several statements atomically. */
  async batch(queries: Array<SqlQuery | DbStatement>): Promise<void> {
    await ensureMigrated();
    await getPlatform().db.batch(queries.map((q) => ({ sql: q.sql, params: (q.params ?? []).map(normalize) })));
  },
};

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

export interface Migration {
  /** Unique, ordered name, e.g. "001_create_notes". */
  name: string;
  sql: string;
}

const internalMigrations: Migration[] = [];
let appMigrations: Migration[] = [];
let migrated: Promise<void> | null = null;

/** Used by built-in primitives (auth, rate limit, ...) to register their own tables. */
export function registerInternalMigration(migration: Migration): void {
  if (!internalMigrations.some((m) => m.name === migration.name)) internalMigrations.push(migration);
}

export function setAppMigrations(migrations: Migration[]): void {
  if (migrations === appMigrations) return;
  appMigrations = migrations;
  migrated = null;
}

export function resetMigrationState(): void {
  migrated = null;
}

function splitStatements(text: string): string[] {
  return text
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^--[^\n]*$/.test(s));
}

export function ensureMigrated(): Promise<void> {
  if (!migrated) {
    migrated = runMigrations().catch((err) => {
      migrated = null;
      throw err;
    });
  }
  return migrated;
}

async function runMigrations(): Promise<void> {
  const driver = getPlatform().db;
  await driver.run(
    "CREATE TABLE IF NOT EXISTS _plinth_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const done = new Set((await driver.all("SELECT name FROM _plinth_migrations")).map((r) => String(r.name)));
  const all = [...internalMigrations, ...appMigrations];
  for (const m of all) {
    if (done.has(m.name)) continue;
    const statements: DbStatement[] = splitStatements(m.sql).map((s) => ({ sql: s, params: [] }));
    statements.push({
      sql: "INSERT INTO _plinth_migrations (name, applied_at) VALUES (?, ?)",
      params: [m.name, new Date().toISOString()],
    });
    await driver.batch(statements);
  }
}
