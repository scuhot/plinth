import { getPlatform } from "../runtime/platform.js";

export interface QueueHandlerContext {
  /** 1 on the first delivery, incremented on each retry. */
  attempt: number;
  queue: string;
}

export type QueueHandler<T = any> = (body: T, ctx: QueueHandlerContext) => unknown | Promise<unknown>;

export interface QueueDefinition<T = any> {
  handler: QueueHandler<T>;
  /** Deliveries after the first one before the message is dropped. Default 3. */
  maxRetries?: number;
}

export interface SendOptions {
  /** Deliver no earlier than this many seconds from now. */
  delay?: number;
}

/**
 * Background jobs. `queue("emails").send(body)` enqueues; the consumer is the
 * `queues.emails` entry of `defineServer`. Node: durable SQLite-backed queue with
 * retries and backoff. Cloudflare: one Cloudflare Queue carrying every named queue.
 */
export function queue<T = unknown>(name: string) {
  if (!/^[A-Za-z0-9_.:-]+$/.test(name)) throw new TypeError(`[plinth] Invalid queue name: ${name}`);
  return {
    name,
    async send(body: T, options: SendOptions = {}): Promise<void> {
      await getPlatform().queue.send({ queue: name, body }, { delaySeconds: options.delay });
    },
    async sendBatch(bodies: T[], options: SendOptions = {}): Promise<void> {
      for (const body of bodies) await getPlatform().queue.send({ queue: name, body }, { delaySeconds: options.delay });
    },
  };
}

export function normalizeQueueDefinition(def: QueueHandler | QueueDefinition): Required<QueueDefinition> {
  if (typeof def === "function") return { handler: def, maxRetries: 3 };
  return { handler: def.handler, maxRetries: def.maxRetries ?? 3 };
}

/** Exponential backoff used by adapters that manage their own retries: 2s, 4s, 8s ... capped at 5 min. */
export function retryDelaySeconds(attempt: number): number {
  return Math.min(300, 2 ** attempt);
}
