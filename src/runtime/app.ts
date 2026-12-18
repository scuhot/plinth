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
import { WORKFLOW_QUEUE, runWorkflowInstance, type WorkflowHandler } from "../primitives/workflow.js";
import { runDaemonTick, type DaemonDefinition } from "../primitives/daemon.js";
import { matchRealtimePath, type RealtimeConfig } from "../primitives/realtime.js";
import { compressResponse, type CompressConfig } from "../primitives/compress.js";
import { handleUiAction, UiValidationError, type UiConfig } from "../primitives/ui.js";
import { handleForgeRoute, setForgeConfig, ForgeError, type ForgeConfig } from "../primitives/forge.js";
import { setHostShellConfig, type HostShellConfig } from "../primitives/shell.js";
import { EMAIL_QUEUE, deliverQueuedEmail, setEmailConfig, EmailError, type EmailConfig } from "../primitives/email.js";
import { CHANNEL_QUEUE, deliverChannelMessage, setChannelsConfig, ChannelError, type ChannelConfig } from "../primitives/channels.js";
import { handleFormRoute, setFormsConfig, type FormsConfig } from "../primitives/forms.js";
import { handleCommentsRoute, setCommentsConfig, CommentsError, type CommentsConfig } from "../primitives/comments.js";
import { handleSyncRoute, setSyncConfig, SyncError, type SyncConfig } from "../primitives/sync.js";
import { handleDeviceRoute, setDeviceConfig, type DeviceConfig } from "../primitives/device.js";
import { handleI18nRoute, setI18nConfig, type ServerI18nConfig } from "../primitives/i18n.js";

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
  /** Durable workflows, started with workflow(name).start(input). */
  workflows?: Record<string, WorkflowHandler>;
  /** Long-lived background loops with durable state. */
  daemons?: Record<string, DaemonDefinition>;
  /** WebSocket rooms. */
  realtime?: RealtimeConfig;
  /** Gzip responses (default on; skipped where the platform compresses at the edge). Set false to disable. */
  compress?: boolean | CompressConfig;
  /** Server actions called by UI buttons and forms (POST /__plinth/ui/actions/:name). */
  ui?: UiConfig;
  /** Git forge sign-in and API access (GitHub, GitLab, Gitea/Forgejo, Bitbucket). */
  forge?: ForgeConfig;
  /** Enables shell.host(): real processes on Node and Bun, limited to these commands. */
  shell?: HostShellConfig;
  /** Transactional email provider, sender and templates. */
  email?: EmailConfig;
  /** Named message destinations (Slack, Discord, Telegram, Teams, webhook, email, inbox). */
  channels?: Record<string, ChannelConfig>;
  /** Visitor forms, posted to /__plinth/forms/:name. */
  forms?: FormsConfig;
  /** Page comments at /__plinth/comments. */
  comments?: CommentsConfig;
  /** Offline-first collections at /__plinth/sync/:collection. */
  sync?: SyncConfig;
  /** Per-browser state at /__plinth/device. */
  device?: DeviceConfig | boolean;
  /** Translations; bundles served at /__plinth/i18n/:locale. */
  i18n?: ServerI18nConfig;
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

const encoder = new TextEncoder();

function toResponse(result: RouteResult): Response {
  if (result instanceof Response) return result;
  if (result === undefined || result === null) return new Response(null, { status: 204 });
  // Encode up front so the length is known (lets Compress skip small bodies).
  const [body, type] =
    typeof result === "string"
      ? [encoder.encode(result), "text/plain; charset=utf-8"]
      : [encoder.encode(JSON.stringify(result)), "application/json"];
  return new Response(body, { headers: { "content-type": type, "content-length": String(body.byteLength) } });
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
  if (err instanceof UiValidationError) {
    log.error("invalid ui returned by an action", { error: err.message });
    return Response.json({ error: "invalid_ui", message: err.message }, { status: 500 });
  }
  if (err instanceof ForgeError) {
    return Response.json({ error: "forge_error", message: err.message }, { status: err.status });
  }
  if (err instanceof EmailError || err instanceof ChannelError) {
    log.error("delivery error", { error: err.message });
    return Response.json({ error: "delivery_error", message: err.message }, { status: 500 });
  }
  if (err instanceof CommentsError || err instanceof SyncError) {
    return Response.json({ error: err.message }, { status: err.status });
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
  readonly daemons: Array<{ name: string; every: number }>;
  /** Run one tick of a daemon. Never throws for tick errors (they are recorded). */
  runDaemon(name: string, platform: Platform): Promise<void>;
  readonly realtime: RealtimeConfig | null;
  /** The room a WebSocket upgrade request is for, or null when it is not a realtime path. */
  matchRealtime(pathname: string): string | null;
  /** Runs `realtime.authorize`. Returns the identity, or null to reject. */
  authorizeRealtime(request: Request, room: string, platform: Platform): Promise<Record<string, unknown> | null>;
  /** Make this platform the active one (used by adapters for work outside fetch/queue/schedules). */
  activate(platform: Platform): void;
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
  const workflows = new Map<string, WorkflowHandler>(Object.entries(definition.workflows ?? {}));
  queues.set(WORKFLOW_QUEUE, {
    handler: (body: { id: string; token?: string }) => runWorkflowInstance(workflows, body),
    maxRetries: 10,
  });
  queues.set(EMAIL_QUEUE, {
    handler: (body: { id: string }, ctx) => deliverQueuedEmail(body, ctx.attempt, 8),
    maxRetries: 8,
  });
  queues.set(CHANNEL_QUEUE, {
    handler: (body: { channel: string; message: any }, ctx) => deliverChannelMessage(body, ctx.attempt, 8),
    maxRetries: 8,
  });
  const daemonDefs = new Map<string, DaemonDefinition>(Object.entries(definition.daemons ?? {}));
  for (const [name, d] of daemonDefs) {
    if (!(d.every >= 1)) throw new Error(`[plinth] Daemon "${name}": every must be at least 1 second`);
  }
  const compress =
    definition.compress === false ? null : typeof definition.compress === "object" ? definition.compress : {};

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
    setForgeConfig(definition.forge);
    setHostShellConfig(definition.shell);
    setEmailConfig(definition.email);
    setChannelsConfig(definition.channels);
    setFormsConfig(definition.forms);
    setCommentsConfig(definition.comments);
    setSyncConfig(definition.sync);
    setDeviceConfig(definition.device);
    setI18nConfig(definition.i18n);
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

async function handle(request: Request, platform: Platform): Promise<Response | null> {
    const url = new URL(request.url);
    const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
    const reqLog = log.child({ requestId, method: request.method, path: url.pathname });
    try {
      ensureActive(platform);
      if (mcpHandler && (url.pathname === mcpPath || url.pathname === mcpPath + "/")) {
        return await mcpHandler(request);
      }
      if (definition.ui && url.pathname.startsWith((definition.ui.path ?? "/__plinth/ui").replace(/\/$/, "") + "/")) {
        await ensureMigrated();
        const r = await handleUiAction(definition.ui, request);
        if (r) return r;
      }
      if (definition.forge && url.pathname.startsWith((definition.forge.path ?? "/__plinth/forge").replace(/\/$/, "") + "/")) {
        await ensureMigrated();
        const r = await handleForgeRoute(request);
        if (r) return r;
      }
      if (url.pathname.startsWith("/__plinth/") || definition.comments?.path || definition.sync?.path || definition.i18n?.path) {
        const builtIn =
          (definition.forms && (await ensureMigrated(), await handleFormRoute(request))) ||
          (definition.comments && (await ensureMigrated(), await handleCommentsRoute(request))) ||
          (definition.sync && (await ensureMigrated(), await handleSyncRoute(request))) ||
          (definition.device && (await ensureMigrated(), await handleDeviceRoute(request))) ||
          (definition.i18n && handleI18nRoute(request));
        if (builtIn) return builtIn;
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
  }

  const app: ServerApp = {
    definition,
    schedules,
    queueNames: [...queues.keys()],
    daemons: [...daemonDefs].map(([name, d]) => ({ name, every: d.every })),
    realtime: definition.realtime ?? null,

    activate: (platform) => ensureActive(platform),

    matchRealtime: (pathname) => matchRealtimePath(definition.realtime, pathname),

    async authorizeRealtime(request, room, platform) {
      ensureActive(platform);
      await ensureMigrated();
      const authorize = definition.realtime?.authorize;
      if (!authorize) return {};
      const identity = await authorize(request, room);
      return identity ? identity : null;
    },

    async runDaemon(name, platform) {
      ensureActive(platform);
      const def = daemonDefs.get(name);
      if (!def) return;
      await ensureMigrated();
      await runDaemonTick(name, def);
    },

    async fetch(request, platform) {
      const response = await handle(request, platform);
      if (!response || !compress || platform.edgeCompression) return response;
      return compressResponse(request, response, compress);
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
  return app;
}
