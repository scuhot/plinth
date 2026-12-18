import { db, registerInternalMigration } from "./db.js";
import { queue } from "./queue.js";
import { log } from "./log.js";

/**
 * Durable workflows. A workflow is an async function whose side effects live in
 * named steps. Step results are journaled in the database; when the workflow
 * sleeps, waits for an event or a step fails and is retried, the instance is
 * suspended and resumed later through the queue, replaying from the top and
 * skipping every step that already completed.
 *
 * Built only on the Database and Queue drivers, so it behaves identically on every
 * adapter. Code outside `step.do` runs again on every resume: keep it deterministic
 * and put anything with side effects inside a step.
 */

registerInternalMigration({
  name: "_plinth_003_workflows",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT,
    error TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    next_token TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_workflows_name ON _plinth_workflows (name, status);
  CREATE TABLE IF NOT EXISTS _plinth_workflow_steps (
    instance_id TEXT NOT NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    result TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    wake_at INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (instance_id, name)
  );
  CREATE TABLE IF NOT EXISTS _plinth_workflow_events (
    instance_id TEXT NOT NULL,
    name TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (instance_id, name)
  )`,
});

export const WORKFLOW_QUEUE = "__plinth_workflows";
/** Longest single queue delay used for a resume; longer sleeps are chained. Cloudflare's limit is 12h. */
const MAX_DELAY_SECONDS = 12 * 60 * 60;
const LEASE_MS = 5 * 60 * 1000;

export type WorkflowStatus = "queued" | "running" | "sleeping" | "waiting" | "completed" | "failed" | "cancelled";

export interface StepOptions {
  /** Retries after the first failure. Default 3. */
  retries?: number;
  /** Delay before retry n (1-based), in seconds. Default exponential: 2, 4, 8 ... capped at 10 min. */
  backoff?: (retry: number) => number;
}

export interface WorkflowStep {
  /** Run `fn` once; its JSON-serializable result is journaled and returned on every replay. */
  do<T>(name: string, fn: () => Promise<T> | T, options?: StepOptions): Promise<T>;
  /** Pause for this many seconds. */
  sleep(name: string, seconds: number): Promise<void>;
  /** Pause until a point in time. */
  sleepUntil(name: string, when: Date | number): Promise<void>;
  /**
   * Wait for `workflow(name).sendEvent(id, event, payload)`. Resolves with the event
   * (`{ name, payload, receivedAt }`), or null when `timeout` seconds pass first.
   * Default timeout 7 days.
   */
  waitForEvent<T = unknown>(event: string, options?: { timeout?: number }): Promise<WorkflowEvent<T> | null>;
}

export interface WorkflowEvent<T = unknown> {
  name: string;
  payload: T;
  receivedAt: string;
}

export interface WorkflowContext {
  id: string;
  name: string;
}

export type WorkflowHandler<I = any, O = any> = (input: I, step: WorkflowStep, ctx: WorkflowContext) => Promise<O>;

export interface WorkflowInstance<O = unknown> {
  id: string;
  name: string;
  status: WorkflowStatus;
  input: unknown;
  output: O | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  steps: Array<{ name: string; state: string; attempts: number }>;
}

class Suspend {
  constructor(
    readonly delaySeconds: number,
    readonly status: "sleeping" | "waiting",
  ) {}
}

class StepFailed extends Error {}

const now = () => Date.now();
const iso = () => new Date().toISOString();

/**
 * Resume messages carry a token. A suspended instance only accepts the token it
 * issued when it suspended (stale timers are dropped), while "*" (start, events,
 * lease contention) is always accepted; any replay issues a fresh token, so
 * duplicate deliveries collapse back into a single resume chain.
 */
async function resume(id: string, delaySeconds = 0, token = "*"): Promise<void> {
  await queue<{ id: string; token: string }>(WORKFLOW_QUEUE).send(
    { id, token },
    { delay: Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.ceil(delaySeconds))) },
  );
}

/** Handle for starting and inspecting instances of a workflow defined in `defineServer({ workflows })`. */
export function workflow<I = unknown, O = unknown>(name: string) {
  return {
    name,
    async start(input: I, options: { id?: string } = {}): Promise<string> {
      const id = options.id ?? crypto.randomUUID();
      const r = await db.run(
        `INSERT INTO _plinth_workflows (id, name, status, input, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [id, name, JSON.stringify(input ?? null), iso(), iso()],
      );
      // Starting with an existing id is idempotent: the first instance wins.
      if (r.changes > 0) await resume(id);
      return id;
    },
    async get(id: string): Promise<WorkflowInstance<O> | null> {
      const row = await db.first(`SELECT * FROM _plinth_workflows WHERE id = ? AND name = ?`, [id, name]);
      if (!row) return null;
      const steps = await db.query<{ name: string; state: string; attempts: number }>(
        `SELECT name, state, attempts FROM _plinth_workflow_steps WHERE instance_id = ? ORDER BY rowid`,
        [id],
      );
      return {
        id,
        name,
        status: row.status as WorkflowStatus,
        input: JSON.parse(String(row.input)),
        output: row.output == null ? null : (JSON.parse(String(row.output)) as O),
        error: (row.error as string | null) ?? null,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        steps: steps.map((s) => ({ name: s.name, state: s.state, attempts: Number(s.attempts) })),
      };
    },
    /** Deliver an event to a waiting (or future) `step.waitForEvent(event)`. Each event name is delivered once. */
    async sendEvent(id: string, event: string, payload: unknown = null): Promise<void> {
      await db.run(
        `INSERT INTO _plinth_workflow_events (instance_id, name, payload, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(instance_id, name) DO NOTHING`,
        [id, event, JSON.stringify(payload), iso()],
      );
      await resume(id);
    },
    async cancel(id: string): Promise<void> {
      await db.run(
        `UPDATE _plinth_workflows SET status = 'cancelled', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'failed')`,
        [iso(), id],
      );
    },
    async list(options: { status?: WorkflowStatus; limit?: number } = {}) {
      const limit = Math.min(options.limit ?? 50, 500);
      return options.status
        ? db.query(`SELECT id, status, created_at, updated_at FROM _plinth_workflows WHERE name = ? AND status = ? ORDER BY created_at DESC LIMIT ?`, [name, options.status, limit])
        : db.query(`SELECT id, status, created_at, updated_at FROM _plinth_workflows WHERE name = ? ORDER BY created_at DESC LIMIT ?`, [name, limit]);
    },
  };
}

interface StepRow {
  state: string;
  result: string | null;
  attempts: number;
  wake_at: number | null;
}

function makeStep(instanceId: string): WorkflowStep {
  const seen = new Set<string>();
  const claim = (key: string) => {
    if (seen.has(key)) throw new StepFailed(`Step name "${key}" is used twice in one run; step names must be unique`);
    seen.add(key);
  };
  const getRow = (key: string) =>
    db.first<StepRow>(`SELECT state, result, attempts, wake_at FROM _plinth_workflow_steps WHERE instance_id = ? AND name = ?`, [
      instanceId,
      key,
    ]);
  const upsert = (key: string, state: string, result: unknown, attempts: number, wakeAt: number | null) =>
    db.run(
      `INSERT INTO _plinth_workflow_steps (instance_id, name, state, result, attempts, wake_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance_id, name) DO UPDATE SET state = excluded.state, result = excluded.result, attempts = excluded.attempts,
       wake_at = excluded.wake_at, updated_at = excluded.updated_at`,
      [instanceId, key, state, result === undefined ? null : JSON.stringify(result), attempts, wakeAt, iso()],
    );

  const sleepUntil = async (name: string, when: number) => {
    const key = `sleep:${name}`;
    claim(key);
    const row = await getRow(key);
    if (row?.state === "done") return;
    const wakeAt = row?.wake_at ?? when;
    if (!row) await upsert(key, "sleeping", undefined, 0, wakeAt);
    if (now() >= wakeAt) {
      await upsert(key, "done", null, 0, wakeAt);
      return;
    }
    throw new Suspend((wakeAt - now()) / 1000, "sleeping");
  };

  return {
    async do<T>(name: string, fn: () => Promise<T> | T, options: StepOptions = {}): Promise<T> {
      claim(name);
      const row = await getRow(name);
      if (row?.state === "done") return (row.result == null ? undefined : JSON.parse(row.result)) as T;
      if (row?.state === "retrying" && row.wake_at && now() < row.wake_at) {
        throw new Suspend((row.wake_at - now()) / 1000, "sleeping");
      }
      const attempts = (row?.attempts ?? 0) + 1;
      try {
        const value = await fn();
        await upsert(name, "done", value, attempts, null);
        return value;
      } catch (err) {
        if (err instanceof Suspend) throw err;
        const retries = options.retries ?? 3;
        if (attempts > retries) {
          await upsert(name, "failed", { error: String((err as Error)?.message ?? err) }, attempts, null);
          throw new StepFailed(`Step "${name}" failed after ${attempts} attempts: ${(err as Error)?.message ?? err}`);
        }
        const delay = options.backoff ? options.backoff(attempts) : Math.min(600, 2 ** attempts);
        await upsert(name, "retrying", { error: String((err as Error)?.message ?? err) }, attempts, now() + delay * 1000);
        log.warn("workflow step failed, retrying", { instanceId, step: name, attempt: attempts, error: err });
        throw new Suspend(delay, "sleeping");
      }
    },

    sleep: (name, seconds) => sleepUntil(name, now() + seconds * 1000),
    sleepUntil: (name, when) => sleepUntil(name, typeof when === "number" ? when : when.getTime()),

    async waitForEvent<T>(event: string, options: { timeout?: number } = {}): Promise<WorkflowEvent<T> | null> {
      const key = `event:${event}`;
      claim(key);
      const row = await getRow(key);
      if (row?.state === "done") return (row.result == null ? null : JSON.parse(row.result)) as WorkflowEvent<T> | null;
      const deadline = row?.wake_at ?? now() + (options.timeout ?? 7 * 86_400) * 1000;
      if (!row) await upsert(key, "waiting", undefined, 0, deadline);
      const ev = await db.first<{ payload: string; created_at: string }>(
        `SELECT payload, created_at FROM _plinth_workflow_events WHERE instance_id = ? AND name = ?`,
        [instanceId, event],
      );
      if (ev) {
        const received: WorkflowEvent<T> = { name: event, payload: JSON.parse(ev.payload) as T, receivedAt: ev.created_at };
        await upsert(key, "done", received, 0, deadline);
        return received;
      }
      if (now() >= deadline) {
        await upsert(key, "done", null, 0, deadline);
        return null;
      }
      throw new Suspend((deadline - now()) / 1000, "waiting");
    },
  };
}

/** Internal queue consumer: runs (or resumes) one instance. Registered by defineServer. */
export async function runWorkflowInstance(
  definitions: Map<string, WorkflowHandler>,
  message: { id: string; token?: string },
): Promise<void> {
  const id = message.id;
  const token = message.token ?? "*";
  const leased = await db.first<{ name: string; input: string }>(
    `UPDATE _plinth_workflows SET status = 'running', lease_until = ?, updated_at = ?
     WHERE id = ? AND lease_until < ? AND status NOT IN ('completed', 'failed', 'cancelled')
       AND (? = '*' OR next_token IS NULL OR next_token = ?)
     RETURNING name, input`,
    [now() + LEASE_MS, iso(), id, now(), token, token],
  );
  if (!leased) {
    const row = await db.first<{ status: string; next_token: string | null }>(
      `SELECT status, next_token FROM _plinth_workflows WHERE id = ?`,
      [id],
    );
    if (!row || ["completed", "failed", "cancelled"].includes(row.status)) return;
    if (token !== "*" && row.next_token && row.next_token !== token) return; // stale timer
    // Another delivery holds the lease: try again shortly.
    await resume(id, 5, token);
    return;
  }
  const handler = definitions.get(leased.name);
  const finish = (status: WorkflowStatus, fields: { output?: unknown; error?: string }) =>
    db.run(
      `UPDATE _plinth_workflows SET status = ?, output = ?, error = ?, lease_until = 0, updated_at = ? WHERE id = ? AND status = 'running'`,
      [status, fields.output === undefined ? null : JSON.stringify(fields.output), fields.error ?? null, iso(), id],
    );
  if (!handler) {
    await finish("failed", { error: `Unknown workflow "${leased.name}"` });
    return;
  }
  try {
    const output = await handler(JSON.parse(leased.input), makeStep(id), { id, name: leased.name });
    await finish("completed", { output: output ?? null });
    log.info("workflow completed", { workflow: leased.name, id });
  } catch (err) {
    if (err instanceof Suspend) {
      const next = crypto.randomUUID();
      await db.run(`UPDATE _plinth_workflows SET next_token = ? WHERE id = ?`, [next, id]);
      await finish(err.status, {});
      await resume(id, err.delaySeconds, next);
      return;
    }
    await finish("failed", { error: String((err as Error)?.message ?? err) });
    log.error("workflow failed", { workflow: leased.name, id, error: err });
  }
}
