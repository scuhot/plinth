import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import type { ServerApp } from "../../runtime/app.js";
import type { Platform } from "../../runtime/platform.js";
import { envBlob, envDb, envKv, awsCredentialsFromEnv } from "../services.js";
import { sqsQueue, deliverEnvelope, SQS_MAX_DELAY, type Envelope } from "../../drivers/push-queue.js";
import { compressResponse, isCompressible } from "../../primitives/compress.js";
import { log } from "../../primitives/log.js";

/**
 * AWS Lambda adapter (Function URL or API Gateway HTTP API, payload v2).
 *
 *   Database: libSQL / Turso        KV: in the database      Blob: Amazon S3
 *   Queue: Amazon SQS               Schedule: EventBridge    Static assets: served by the function
 *   Realtime and Daemon: not supported
 */

export const capabilities = {
  db: "libSQL / Turso over HTTP",
  kv: "Table in the database",
  blob: "Amazon S3",
  queue: "Amazon SQS (delays over 15 min are chained)",
  schedule: "Amazon EventBridge schedules",
  env: "Lambda environment variables",
  workflow: "Journal in the database, resumed through SQS",
  compress: "gzip in the function",
  realtime: null,
  daemon: null,
} as const;

type Env = Record<string, string | undefined>;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

export function createAwsPlatform(env: Env = process.env as Env) {
  const region = env.AWS_REGION ?? "us-east-1";
  const db = envDb(env);
  const queue = sqsQueue({
    get queueUrl() {
      if (!env.PLINTH_QUEUE_URL) throw new Error("[plinth] Queue is not configured: set PLINTH_QUEUE_URL.");
      return env.PLINTH_QUEUE_URL;
    },
    region,
    credentials: awsCredentialsFromEnv(env),
  } as any);
  const pending: Promise<unknown>[] = [];
  const platform: Platform & { pending: Promise<unknown>[]; queue: typeof queue } = {
    name: "aws",
    db,
    kv: envKv(db),
    blob: envBlob(env, { bucket: env.PLINTH_BUCKET, endpoint: `https://s3.${region}.amazonaws.com`, region }),
    queue,
    env,
    pending,
    waitUntil(promise) {
      pending.push(promise.catch((err) => log.error("waitUntil task failed", { error: err })));
    },
  };
  return platform;
}

interface HttpEventV2 {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { http: { method: string } };
}

interface HttpResultV2 {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

function toRequest(event: HttpEventV2): Request {
  const headers = new Headers(event.headers ?? {});
  if (event.cookies?.length) headers.set("cookie", event.cookies.join("; "));
  const host = headers.get("x-forwarded-host") ?? headers.get("host") ?? "lambda.local";
  const proto = headers.get("x-forwarded-proto") ?? "https";
  const url = `${proto}://${host}${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ""}`;
  const method = event.requestContext.http.method;
  const body =
    event.body && method !== "GET" && method !== "HEAD"
      ? event.isBase64Encoded
        ? Uint8Array.from(atob(event.body), (c) => c.charCodeAt(0))
        : event.body
      : undefined;
  return new Request(url, { method, headers, body });
}

async function toResult(response: Response): Promise<HttpResultV2> {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    if (k !== "set-cookie") headers[k] = v;
  });
  const cookies = response.headers.getSetCookie?.() ?? [];
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type") ?? "";
  const text = !response.headers.get("content-encoding") && (isCompressible(type) || type === "");
  let body = "";
  if (text) body = new TextDecoder().decode(bytes);
  else for (const b of bytes) body += String.fromCharCode(b);
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length ? { cookies } : {}),
    body: text ? body : btoa(body),
    isBase64Encoded: !text,
  };
}

function staticResponse(clientDir: string, request: Request): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const root = resolve(clientDir);
  const pathname = decodeURIComponent(new URL(request.url).pathname);
  let file = resolve(join(root, normalize(pathname)));
  if (!file.startsWith(root)) return null;
  if (!(existsSync(file) && statSync(file).isFile())) {
    if (extname(pathname)) return null;
    file = join(root, "index.html"); // SPA fallback
    if (!existsSync(file)) return null;
  }
  const headers: Record<string, string> = { "content-type": MIME[extname(file)] ?? "application/octet-stream" };
  if (pathname.startsWith("/assets/")) headers["cache-control"] = "public, max-age=31536000, immutable";
  return new Response(request.method === "HEAD" ? null : readFileSync(file), { headers });
}

/** Lambda handler for HTTP (payload v2), SQS batches and EventBridge schedules. */
export function createLambdaHandler(app: ServerApp, options: { clientDir?: string } = {}) {
  return async function handler(event: any): Promise<unknown> {
    const platform = createAwsPlatform(process.env as Env);
    try {
      // SQS batch
      if (Array.isArray(event?.Records) && event.Records[0]?.eventSource === "aws:sqs") {
        app.activate(platform);
        const batchItemFailures: Array<{ itemIdentifier: string }> = [];
        for (const record of event.Records) {
          try {
            await deliverEnvelope(app, platform, JSON.parse(record.body) as Envelope, platform.queue.raw, SQS_MAX_DELAY);
          } catch (err) {
            log.error("sqs record failed", { error: err });
            batchItemFailures.push({ itemIdentifier: record.messageId });
          }
        }
        return { batchItemFailures };
      }
      // EventBridge schedule (the template passes { "plinthCron": "<expression>" })
      if (typeof event?.plinthCron === "string") {
        return { ran: await app.runSchedules(platform, { cron: event.plinthCron }) };
      }
      // HTTP
      if (event?.requestContext?.http) {
        const request = toRequest(event as HttpEventV2);
        let response = await app.fetch(request, platform);
        if (!response && options.clientDir) {
          const file = staticResponse(options.clientDir, request);
          if (file) response = compressResponse(request, file);
        }
        return await toResult(response ?? Response.json({ error: "not_found" }, { status: 404 }));
      }
      log.warn("unrecognized lambda event", { keys: Object.keys(event ?? {}) });
      return null;
    } finally {
      if (platform.pending.length) await Promise.allSettled(platform.pending);
    }
  };
}

/** Converts a 5-field UTC cron expression to EventBridge's 6-field form. */
export function toEventBridgeCron(expression: string): string {
  const [min, hour, dom, mon, dow] = expression.trim().split(/\s+/);
  if (!min || !hour || !dom || !mon || !dow) throw new Error(`[plinth] Invalid cron "${expression}"`);
  const mapDow = (field: string) =>
    field.replace(/(?<!\/)\d+/g, (d) => String((Number(d) % 7) + 1)); // cron 0-6 (Sun=0) -> EventBridge 1-7 (Sun=1); step values stay
  if (dow === "*") return `cron(${min} ${hour} ${dom} ${mon} ? *)`;
  if (dom === "*") return `cron(${min} ${hour} ? ${mon} ${mapDow(dow)} *)`;
  throw new Error(
    `[plinth] Cron "${expression}" restricts both day-of-month and day-of-week, which EventBridge does not support. Split it into two schedules.`,
  );
}
