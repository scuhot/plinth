import { setPlatform, type Platform } from "./platform.js";
import { setAppMigrations, ensureMigrated, type Migration } from "../primitives/db.js";
import { normalizeQueueDefinition, type QueueDefinition, type QueueHandler } from "../primitives/queue.js";
import { parseCron, cronMatches, type ParsedCron } from "../primitives/cron.js";
import { setAiConfig, AiGatewayError, type AiConfig } from "../primitives/ai.js";
import { createMcpHandler, type McpConfig } from "../primitives/mcp.js";
import { AuthError } from "../primitives/auth.js";
import { WebhookVerificationError, WEBHOOK_QUEUE, deliverWebhook, type WebhookDelivery } from "../primitives/webhooks.js";
import { EnvError } from "../primitives/env.js";
import { log, type Logger } from "../primitives/log.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface RouteContext {
  params: Record<string, string>;
  url: URL;
  log: Logger;
  waitUntil(promise: Promise<unknown>): void;
}

export type RouteResult = Response | string | object | null | undefined | void;
export type RouteHandler = (request: Request, ctx: RouteContext) => RouteResult | Promise<RouteResult>;

export interface ScheduleDefinition {
  /** 5-field cron expression, evaluated in UTC on every adapter. */
  cron: string;
  run: (ctx: { name: string; scheduledTime: Date }) => unknown | Promise<unknown>;
}

export interface ServerDefinition {
  /** "METHOD /path/:param" (or "/path" for any method) -> handler. "*" in a path matches the rest. */
  routes?: Record<string, RouteHandler>;
  queues?: Record<string, QueueHandler | QueueDefinition>;
  schedules?: Record<string, ScheduleDefinition>;
  migrations?: Migration[];
  ai?: AiConfig;
  mcp?: McpConfig;
  /** A defineEnv() result; validated on the first request so misconfiguration fails loudly. */
  env?: { $validate(): void };
}

interface CompiledRoute {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: RouteHandler;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

function compileRoute(key: string, handler: RouteHandler): CompiledRoute {
  const parts = key.trim().split(/\s+/);
  let method = "*";
  let path = parts[0]!;
  if (parts.length === 2) {
    method = parts[0]!.toUpperCase();
    path = parts[1]!;
    if (!METHODS.includes(method) && method !== "*") throw new Error(`[plinth] Invalid route method in "${key}"`);
  }
  if (!path.startsWith("/")) throw new Error(`[plinth] Route path must start with "/": "${key}"`);
  const keys: string[] = [];
  const source = path
    .split("/")
    .map((seg) => {
      if (seg === "*") {
        keys.push("*");
        return "(.*)";
      }
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { method, pattern: key, regex: new RegExp(`^${source}/?$`), keys, handler };
}

/** Specific routes win: fewer params and no wildcard first, then longer paths. */
function routeScore(r: CompiledRoute): number {
  const wildcard = r.keys.includes("*") ? 1000 : 0;
  return wildcard + r.keys.length * 10 - r.pattern.length / 1000 + (r.method === "*" ? 1 : 0);
}

function toResponse(result: RouteResult): Response {
  if (result instanceof Response) return result;
  if (result === undefined || result === null) return new Response(null, { status: 204 });
  if (typeof result === "string") return new Response(result, { headers: { "content-type": "text/plain; charset=utf-8" } });
  return Response.json(result);
}

function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return Response.json(err.body ?? { error: err.message }, { status: err.status });
  }
  if (err instanceof AuthError) {
    const status = { unauthorized: 401, invalid_credentials: 401, email_taken: 409, invalid_input: 400 }[err.code];
    return Response.json({ error: err.code, message: err.message }, { status });
  }
  if (err instanceof WebhookVerificationError) {
    return Response.json({ error: "invalid_signature", message: err.message }, { status: 400 });
  }
  if (err instanceof AiGatewayError) {
    log.error("ai gateway error", { error: err.message, attempts: err.attempts });
    return Response.json({ error: "ai_unavailable" }, { status: 502 });
  }
  if (err instanceof EnvError) {
    log.error("configuration error", { error: err.message });
    return Response.json({ error: "server_misconfigured" }, { status: 500 });
  }
  log.error("unhandled error", { error: err });
  return Response.json({ error: "internal_error" }, { status: 500 });
}

export interface ServerApp {
  readonly definition: ServerDefinition;
  readonly schedules: Array<{ name: string; cron: ParsedCron; def: ScheduleDefinition }>;
  readonly queueNames: string[];
  /** Handle a request. Resolves to null when no route matches, so the adapter can serve static assets. */
  fetch(request: Request, platform: Platform): Promise<Response | null>;
  /** Deliver one queue message. Throws to signal the adapter to retry. */
  runQueue(queueName: string, body: unknown, attempt: number, platform: Platform): Promise<void>;
  maxRetries(queueName: string): number;
  /** Run every schedule whose cron matches `when` (or the one named / with the given expression). */
  runSchedules(platform: Platform, options: { when?: Date; cron?: string; name?: string }): Promise<string[]>;
}

export function defineServer(definition: ServerDefinition): ServerApp {
  const routes = Object.entries(definition.routes ?? {})
    .map(([k, h]) => compileRoute(k, h))
    .sort((a, b) => routeScore(a) - routeScore(b));

  const mcpHandler = definition.mcp ? createMcpHandler(definition.mcp, () => currentEnv) : null;
  const mcpPath = definition.mcp?.path ?? "/mcp";
  let currentEnv: Record<string, string | undefined> = {};

  const queues = new Map<string, Required<QueueDefinition>>();
  for (const [name, def] of Object.entries(definition.queues ?? {})) queues.set(name, normalizeQueueDefinition(def));
  queues.set(WEBHOOK_QUEUE, {
    handler: (body: WebhookDelivery, ctx) => deliverWebhook(body, ctx.attempt),
    maxRetries: 8,
  });

  const schedules = Object.entries(definition.schedules ?? {}).map(([name, def]) => ({
    name,
    cron: parseCron(def.cron),
    def,
  }));

  let envValidated = false;
  const activate = (platform: Platform) => {
    setPlatform(platform);
    currentEnv = platform.env;
    setAppMigrations(definition.migrations ?? []);
    setAiConfig(definition.ai);
    if (!envValidated && definition.env) {
      definition.env.$validate();
      envValidated = true;
    }
  };
  let activePlatform: Platform | null = null;
  const ensureActive = (platform: Platform) => {
    if (activePlatform !== platform) {
      activePlatform = null;
      activate(platform);
      activePlatform = platform;
    } else {
      setPlatform(platform);
    }
  };

  return {
    definition,
    schedules,
    queueNames: [...queues.keys()],

    async fetch(request, platform) {
      const url = new URL(request.url);
      const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
      const reqLog = log.child({ requestId, method: request.method, path: url.pathname });
      try {
        ensureActive(platform);
        if (mcpHandler && (url.pathname === mcpPath || url.pathname === mcpPath + "/")) {
          return await mcpHandler(request);
        }
        let pathMatched = false;
        for (const route of routes) {
          const m = route.regex.exec(url.pathname);
          if (!m) continue;
          pathMatched = true;
          const methodOk =
            route.method === "*" || route.method === request.method || (route.method === "GET" && request.method === "HEAD");
          if (!methodOk) continue;
          const params: Record<string, string> = {};
          route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1] ?? "")));
          await ensureMigrated();
          const result = await route.handler(request, {
            params,
            url,
            log: reqLog,
            waitUntil: (p) => platform.waitUntil(p),
          });
          return toResponse(result);
        }
        if (pathMatched) return Response.json({ error: "method_not_allowed" }, { status: 405 });
        return null;
      } catch (err) {
        return errorResponse(err);
      }
    },

    async runQueue(queueName, body, attempt, platform) {
      ensureActive(platform);
      const q = queues.get(queueName);
      if (!q) {
        log.error("message for unknown queue dropped", { queue: queueName });
        return;
      }
      await ensureMigrated();
      await q.handler(body, { attempt, queue: queueName });
    },

    maxRetries(queueName) {
      return queues.get(queueName)?.maxRetries ?? 3;
    },

    async runSchedules(platform, options) {
      ensureActive(platform);
      await ensureMigrated();
      const when = options.when ?? new Date();
      const due = schedules.filter((s) => {
        if (options.name) return s.name === options.name;
        if (options.cron) return s.def.cron.trim() === options.cron.trim();
        return cronMatches(s.cron, when);
      });
      const ran: string[] = [];
      for (const s of due) {
        try {
          await s.def.run({ name: s.name, scheduledTime: when });
          ran.push(s.name);
        } catch (err) {
          log.error("schedule failed", { schedule: s.name, error: err });
        }
      }
      return ran;
    },
  };
}
