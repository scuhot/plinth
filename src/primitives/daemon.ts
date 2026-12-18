import { db, registerInternalMigration } from "./db.js";
import { log } from "./log.js";

/**
 * Daemons: long-lived background loops with durable state. A daemon is a `tick`
 * function the platform keeps calling every `every` seconds for as long as the app
 * is deployed, with sub-minute precision (cron is per minute). Its state is
 * persisted between ticks, so it survives restarts, deploys and Durable Object
 * eviction.
 *
 * Node: an in-process timer. Cloudflare: one Durable Object per daemon driven by
 * alarms. Use it for pollers, watchers, heartbeats and sync loops. For persistent
 * client connections use Realtime.
 */

registerInternalMigration({
  name: "_plinth_004_daemons",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_daemons (
    name TEXT PRIMARY KEY,
    state TEXT,
    ticks INTEGER NOT NULL DEFAULT 0,
    last_tick_at TEXT,
    last_error TEXT
  )`,
});

export interface DaemonContext<S> {
  name: string;
  /** State returned by the previous tick (or `initialState`). */
  state: S;
  /** How many ticks completed before this one. */
  tick: number;
}

export interface DaemonDefinition<S = any> {
  /** Seconds between ticks. Minimum 1. */
  every: number;
  initialState?: S;
  /** Return the next state, or undefined to keep the current one. Errors are logged and the loop continues. */
  tick: (ctx: DaemonContext<S>) => S | void | Promise<S | void>;
}

export interface DaemonStatus {
  name: string;
  state: unknown;
  ticks: number;
  lastTickAt: string | null;
  lastError: string | null;
}

/** Runs one tick and persists the result. Called by the adapters. */
export async function runDaemonTick(name: string, def: DaemonDefinition): Promise<void> {
  const row = await db.first<{ state: string | null; ticks: number }>(`SELECT state, ticks FROM _plinth_daemons WHERE name = ?`, [name]);
  const state = row?.state != null ? JSON.parse(row.state) : (def.initialState ?? null);
  const ticks = Number(row?.ticks ?? 0);
  let next = state;
  let error: string | null = null;
  try {
    const result = await def.tick({ name, state, tick: ticks });
    if (result !== undefined) next = result;
  } catch (err) {
    error = String((err as Error)?.message ?? err);
    log.error("daemon tick failed", { daemon: name, error: err });
  }
  await db.run(
    `INSERT INTO _plinth_daemons (name, state, ticks, last_tick_at, last_error) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET state = excluded.state, ticks = excluded.ticks,
     last_tick_at = excluded.last_tick_at, last_error = excluded.last_error`,
    [name, JSON.stringify(next ?? null), ticks + 1, new Date().toISOString(), error],
  );
}

export function daemon(name: string) {
  return {
    async status(): Promise<DaemonStatus | null> {
      const row = await db.first(`SELECT * FROM _plinth_daemons WHERE name = ?`, [name]);
      if (!row) return null;
      return {
        name,
        state: row.state == null ? null : JSON.parse(String(row.state)),
        ticks: Number(row.ticks),
        lastTickAt: (row.last_tick_at as string | null) ?? null,
        lastError: (row.last_error as string | null) ?? null,
      };
    },
    /** Replace the persisted state (picked up by the next tick). */
    async setState(state: unknown): Promise<void> {
      await db.run(
        `INSERT INTO _plinth_daemons (name, state) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET state = excluded.state`,
        [name, JSON.stringify(state ?? null)],
      );
    },
  };
}
