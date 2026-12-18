/**
 * Serverless drivers and adapters (Vercel, AWS). Unit tests always run; tests
 * against real services run when these are set (CI starts them as containers):
 *   PLINTH_TEST_LIBSQL_URL   libSQL server (sqld), e.g. http://127.0.0.1:8081
 *   PLINTH_TEST_AWS_ENDPOINT S3 + SQS compatible endpoint (moto), e.g. http://127.0.0.1:5055
 *   PLINTH_TEST_QSTASH_URL   QStash dev server, e.g. http://127.0.0.1:8082
 */
import { describe, it, expect, beforeAll } from "vitest";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "./conformance.js";
import { signRequest } from "../src/drivers/sigv4.js";
import { libsqlDb } from "../src/drivers/libsql.js";
import { dbKv } from "../src/drivers/kv-db.js";
import { s3Blob } from "../src/drivers/s3.js";
import { sqsQueue, deliverEnvelope, verifyQstashSignature, SQS_MAX_DELAY, type Envelope } from "../src/drivers/push-queue.js";
import { toEventBridgeCron } from "../src/adapters/aws/index.js";
import { checkCapabilities } from "../src/adapters/capabilities.js";
import { setLogSink } from "../src/primitives/log.js";
import type { Platform } from "../src/runtime/platform.js";
import type { ServerApp } from "../src/index.js";

setLogSink(() => {});

const LIBSQL = process.env.PLINTH_TEST_LIBSQL_URL;
const AWS = process.env.PLINTH_TEST_AWS_ENDPOINT;
const QSTASH = process.env.PLINTH_TEST_QSTASH_URL;
const QSTASH_TOKEN = process.env.PLINTH_TEST_QSTASH_TOKEN ?? "eyJVc2VySUQiOiJkZWZhdWx0VXNlciIsIlBhc3N3b3JkIjoiZGVmYXVsdFBhc3N3b3JkIn0=";
const QSTASH_KEYS = {
  current: process.env.PLINTH_TEST_QSTASH_CURRENT_SIGNING_KEY ?? "sig_7kYjw48mhY7kAjqNGcy6cr29RJ6r",
  next: process.env.PLINTH_TEST_QSTASH_NEXT_SIGNING_KEY ?? "sig_5ZB6DVzB1wjE8S6rZ7eenA8Pdnhs",
};
const creds = { accessKeyId: "test", secretAccessKey: "test" };
const root = join(import.meta.dirname, "..");
const fixture = join(root, "test", "fixtures", "basic");

describe("sigv4", () => {
  it("matches the AWS SigV4 test suite (get-vanilla)", async () => {
    const headers = await signRequest({
      method: "GET",
      url: new URL("https://example.amazonaws.com/"),
      headers: {},
      region: "us-east-1",
      service: "service",
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      date: new Date(Date.UTC(2015, 7, 30, 12, 36, 0)),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });
});

describe("eventbridge cron", () => {
  it("converts 5-field cron to EventBridge form", () => {
    expect(toEventBridgeCron("0 3 * * *")).toBe("cron(0 3 * * ? *)");
    expect(toEventBridgeCron("*/15 * * * *")).toBe("cron(*/15 * * * ? *)");
    expect(toEventBridgeCron("0 9 * * 1-5")).toBe("cron(0 9 ? * 2-6 *)");
    expect(toEventBridgeCron("0 0 * * 0,7")).toBe("cron(0 0 ? * 1,1 *)");
    expect(toEventBridgeCron("0 0 * * */2")).toBe("cron(0 0 ? * */2 *)");
    expect(() => toEventBridgeCron("0 0 1 * 1")).toThrow(/both day-of-month and day-of-week/);
  });
});

describe("qstash signatures", () => {
  const sign = async (claims: Record<string, unknown>, key: string) => {
    const b64 = (s: string | Uint8Array) =>
      Buffer.from(typeof s === "string" ? s : s).toString("base64url");
    const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const p = b64(JSON.stringify(claims));
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64(s)}`;
  };
  it("accepts valid tokens signed with the current or next key and rejects tampering", async () => {
    const body = '{"queue":"q","body":1,"attempt":1}';
    const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "Upstash", sub: "https://app.example/__plinth/queue", exp: now + 300, nbf: now, body: hash };
    expect(await verifyQstashSignature(await sign(claims, "k1"), body, { current: "k1" })).toBe(true);
    expect(await verifyQstashSignature(await sign(claims, "k2"), body, { current: "k1", next: "k2" })).toBe(true);
    expect(await verifyQstashSignature(await sign(claims, "k3"), body, { current: "k1", next: "k2" })).toBe(false);
    expect(await verifyQstashSignature(await sign(claims, "k1"), body + " ", { current: "k1" })).toBe(false);
    expect(await verifyQstashSignature(await sign({ ...claims, exp: now - 3600 }, "k1"), body, { current: "k1" })).toBe(false);
    expect(await verifyQstashSignature(null, body, { current: "k1" })).toBe(false);
  });
});

describe("capability check", () => {
  it("rejects realtime and daemons on serverless adapters and warns about frequent Vercel crons", () => {
    const features = { crons: ["*/5 * * * *", "0 3 * * *"], realtime: true, daemons: ["poller"] };
    expect(checkCapabilities("node", features).errors).toEqual([]);
    expect(checkCapabilities("cloudflare", features).errors).toEqual([]);
    const vercel = checkCapabilities("vercel", features);
    expect(vercel.errors).toHaveLength(2);
    expect(vercel.warnings[0]).toMatch(/\*\/5/);
    expect(checkCapabilities("aws", { ...features, realtime: false }).errors[0]).toMatch(/daemons \(poller\)/);
  });
});

// ---------------------------------------------------------------------------
// Real services
// ---------------------------------------------------------------------------

async function awsJson(target: string, body: unknown) {
  const url = new URL(AWS! + "/");
  const payload = JSON.stringify(body);
  const headers = await signRequest({
    method: "POST",
    url,
    headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `AmazonSQS.${target}` },
    body: payload,
    region: "us-east-1",
    service: "sqs",
    credentials: creds,
  });
  const res = await fetch(url, { method: "POST", headers, body: payload });
  if (!res.ok) throw new Error(`${target}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
}

async function createBucket(name: string) {
  const url = new URL(`${AWS}/${name}`);
  const headers = await signRequest({ method: "PUT", url, headers: {}, region: "us-east-1", service: "s3", credentials: creds, includeContentSha: true });
  const res = await fetch(url, { method: "PUT", headers });
  if (!res.ok && res.status !== 409) throw new Error(`create bucket: ${res.status}`);
}

async function resetLibsql(url: string) {
  const db = libsqlDb({ url });
  const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  for (const t of tables) await db.run(`DROP TABLE IF EXISTS "${t.name}"`);
}

async function drainSqs(queueUrl: string, app: ServerApp, platform: Platform, raw: (e: Envelope, d: number) => Promise<void>) {
  for (let i = 0; i < 20; i++) {
    const r = await awsJson("ReceiveMessage", { QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 });
    const messages: any[] = r.Messages ?? [];
    if (!messages.length) return;
    for (const m of messages) {
      await deliverEnvelope(app, platform, JSON.parse(m.Body), raw, SQS_MAX_DELAY);
      await awsJson("DeleteMessage", { QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle });
    }
  }
}

if (LIBSQL && AWS) {
  runConformance("serverless drivers (libSQL, KV in DB, S3, SQS)", async () => {
    await resetLibsql(LIBSQL);
    const bucket = `plinth-${Date.now()}`;
    await createBucket(bucket);
    const { QueueUrl } = await awsJson("CreateQueue", { QueueName: `plinth-${Date.now()}` });
    const db = libsqlDb({ url: LIBSQL });
    const queue = sqsQueue({ queueUrl: QueueUrl, region: "us-east-1", credentials: creds });
    const platform: Platform = {
      name: "serverless-test",
      db,
      kv: dbKv(db),
      blob: s3Blob({ bucket, endpoint: AWS, region: "us-east-1", credentials: creds }),
      queue,
      env: {},
      waitUntil: () => {},
    };
    return {
      platform,
      deliverAll: (app) => drainSqs(QueueUrl, app, platform, queue.raw),
      teardown: async () => {},
    };
  });
}

describe.skipIf(!existsSync(join(root, "dist", "vite", "index.js")))("serverless builds", () => {
  const build = (cwd: string, adapter: string) =>
    execSync("npx vite build", { cwd, env: { ...process.env, PLINTH_ADAPTER: adapter }, stdio: "pipe" });

  it("refuses to build an app with realtime and daemons for vercel or aws", () => {
    const example = join(root, "examples", "agent");
    expect(() => build(example, "vercel")).toThrow(/cannot be built for the "vercel" adapter/);
    expect(() => build(example, "aws")).toThrow(/cannot be built for the "aws" adapter/);
  }, 120_000);

  it.skipIf(!LIBSQL || !AWS)("AWS Lambda handler serves HTTP, SQS batches and schedules", async () => {
    build(fixture, "aws");
    await resetLibsql(LIBSQL!);
    const bucket = `plinth-aws-${Date.now()}`;
    await createBucket(bucket);
    const { QueueUrl } = await awsJson("CreateQueue", { QueueName: `plinth-aws-${Date.now()}` });
    Object.assign(process.env, {
      LIBSQL_URL: LIBSQL,
      PLINTH_BUCKET: bucket,
      BLOB_S3_ENDPOINT: AWS,
      PLINTH_QUEUE_URL: QueueUrl,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    });
    const { handler } = await import(join(fixture, "dist", "aws", "index.mjs") + `?t=${Date.now()}`);
    const http = (method: string, path: string, body?: unknown) =>
      handler({
        rawPath: path,
        rawQueryString: "",
        headers: { host: "abc.lambda-url.us-east-1.on.aws", "content-type": "application/json", "accept-encoding": "gzip" },
        body: body === undefined ? undefined : JSON.stringify(body),
        isBase64Encoded: false,
        requestContext: { http: { method } },
      }).then((r: any) => {
        // Responses of unknown length are gzipped; decode them as a Function URL client would.
        if (r.headers["content-encoding"] === "gzip") r.body = gunzipSync(Buffer.from(r.body, "base64")).toString();
        return r;
      });

    expect(JSON.parse((await http("GET", "/api/ping")).body)).toEqual({ pong: true });
    expect(JSON.parse((await http("GET", "/api/sandbox")).body)).toMatchObject({ ok: true, value: 42 });
    const created = await http("POST", "/api/items", { name: "lambda" });
    expect(created.statusCode).toBe(201);
    const id = JSON.parse(created.body).id;

    // Deliver the SQS message through the handler, as the event source mapping would.
    const r = await awsJson("ReceiveMessage", { QueueUrl, MaxNumberOfMessages: 10 });
    const sqsResult = await handler({
      Records: r.Messages.map((m: any) => ({ messageId: m.MessageId, body: m.Body, eventSource: "aws:sqs" })),
    });
    expect(sqsResult).toEqual({ batchItemFailures: [] });
    const item = JSON.parse((await http("GET", `/api/items/${id}`)).body);
    expect(item).toMatchObject({ row: { name: "lambda", processed: 1 }, kv: { name: "lambda" }, blob: "lambda" });

    const signup = await http("POST", "/api/signup", { email: "l@example.com", password: "correct horse" });
    expect(signup.cookies[0]).toMatch(/^plinth_session=/);

    const page = await http("GET", "/some/spa/route");
    expect(page.headers["content-type"]).toContain("text/html");
    expect(await handler({ plinthCron: "0 3 * * *" })).toEqual({ ran: ["nightly"] });
  }, 120_000);

  it.skipIf(!LIBSQL || !AWS || !QSTASH)("Vercel function serves routes, cron and QStash queue deliveries", async () => {
    build(fixture, "vercel");
    await resetLibsql(LIBSQL!);
    const bucket = `plinth-vercel-${Date.now()}`;
    await createBucket(bucket);
    const { default: fn } = await import(join(fixture, ".vercel", "output", "functions", "__plinth.func", "index.mjs") + `?t=${Date.now()}`);
    const server = createServer((req, res) => void fn(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    Object.assign(process.env, {
      LIBSQL_URL: LIBSQL,
      BLOB_S3_BUCKET: bucket,
      BLOB_S3_ENDPOINT: AWS,
      BLOB_S3_REGION: "us-east-1",
      BLOB_S3_ACCESS_KEY_ID: "test",
      BLOB_S3_SECRET_ACCESS_KEY: "test",
      QSTASH_URL: QSTASH,
      QSTASH_TOKEN,
      QSTASH_CURRENT_SIGNING_KEY: QSTASH_KEYS.current,
      QSTASH_NEXT_SIGNING_KEY: QSTASH_KEYS.next,
      PLINTH_PUBLIC_URL: base,
      CRON_SECRET: "cron-secret",
    });
    try {
      expect(await (await fetch(`${base}/api/sandbox`)).json()).toMatchObject({ ok: true, value: 42 });
      const created = await fetch(`${base}/api/items`, { method: "POST", body: JSON.stringify({ name: "vercel" }) });
      expect(created.status).toBe(201);
      const { id } = await created.json();
      const flow = await (await fetch(`${base}/api/flows`, { method: "POST" })).json();
      // QStash (dev server) pushes the queue message and the workflow steps back to /__plinth/queue.
      let item: any;
      let wf: any;
      for (let i = 0; i < 40; i++) {
        item = await (await fetch(`${base}/api/items/${id}`)).json();
        wf = await (await fetch(`${base}/api/flows/${flow.id}`)).json();
        if (item.row.processed === 1 && wf.status === "completed") break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(item).toMatchObject({ row: { processed: 1 }, kv: { name: "vercel" }, blob: "vercel" });
      expect(wf).toMatchObject({ status: "completed", output: { result: 5 } });

      expect((await fetch(`${base}/__plinth/queue`, { method: "POST", body: "{}" })).status).toBe(401);
      expect((await fetch(`${base}/__plinth/cron?schedule=0%203%20*%20*%20*`)).status).toBe(401);
      const cron = await fetch(`${base}/__plinth/cron?schedule=0%203%20*%20*%20*`, { headers: { authorization: "Bearer cron-secret" } });
      expect(await cron.json()).toEqual({ ran: ["nightly"] });
      const page = await fetch(`${base}/dashboard`);
      expect(await page.text()).toContain("fixture");
    } finally {
      server.close();
    }
  }, 120_000);
});
