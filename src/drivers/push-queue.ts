import type { Platform, QueueDriver } from "../runtime/platform.js";
import type { ServerApp } from "../runtime/app.js";
import { retryDelaySeconds } from "../primitives/queue.js";
import { log } from "../primitives/log.js";
import { signRequest, type AwsCredentials } from "./sigv4.js";

/**
 * Queue drivers for services that deliver messages to the app (Amazon SQS through
 * Lambda, Upstash QStash through HTTP). Retries, backoff and long delays are
 * managed by Plinth itself with a small envelope, so behavior matches the Node and
 * Cloudflare queues regardless of each service's own retry settings.
 */

export interface Envelope {
  queue: string;
  body: unknown;
  attempt: number;
  /** Epoch ms before which the message must not be handled (delays longer than the service allows). */
  notBefore?: number;
}

type RawSend = (envelope: Envelope, delaySeconds: number) => Promise<void>;

function envelopeQueue(raw: RawSend, maxDelaySeconds: number): QueueDriver & { raw: RawSend; maxDelaySeconds: number } {
  return {
    raw,
    maxDelaySeconds,
    async send(message, options) {
      const delay = Math.max(0, Math.ceil(options?.delaySeconds ?? 0));
      const envelope: Envelope = { queue: message.queue, body: message.body, attempt: 1 };
      if (delay > maxDelaySeconds) envelope.notBefore = Date.now() + delay * 1000;
      await raw(envelope, Math.min(delay, maxDelaySeconds));
    },
  };
}

/** Handles one delivered envelope: waits out long delays, runs the consumer, re-sends on failure. */
export async function deliverEnvelope(
  app: ServerApp,
  platform: Platform,
  envelope: Envelope,
  resend: RawSend,
  maxDelaySeconds: number,
): Promise<void> {
  if (envelope.notBefore && envelope.notBefore > Date.now()) {
    const remaining = Math.ceil((envelope.notBefore - Date.now()) / 1000);
    await resend(envelope, Math.min(remaining, maxDelaySeconds));
    return;
  }
  try {
    await app.runQueue(envelope.queue, envelope.body, envelope.attempt, platform);
  } catch (err) {
    if (envelope.attempt > app.maxRetries(envelope.queue)) {
      log.error("queue message failed permanently", { queue: envelope.queue, attempts: envelope.attempt, error: err });
      return;
    }
    log.warn("queue message failed, retrying", { queue: envelope.queue, attempt: envelope.attempt, error: err });
    await resend({ queue: envelope.queue, body: envelope.body, attempt: envelope.attempt + 1 }, retryDelaySeconds(envelope.attempt));
  }
}

// ---------------------------------------------------------------------------
// Amazon SQS
// ---------------------------------------------------------------------------

export interface SqsOptions {
  queueUrl: string;
  region: string;
  credentials: AwsCredentials | (() => AwsCredentials);
  fetch?: typeof fetch;
}

/** SQS allows delays up to 15 minutes; longer delays are chained. */
export const SQS_MAX_DELAY = 900;

export function sqsQueue(options: SqsOptions) {
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const creds = () => (typeof options.credentials === "function" ? options.credentials() : options.credentials);
  const raw: RawSend = async (envelope, delaySeconds) => {
    const url = new URL(options.queueUrl);
    const endpoint = new URL(url.origin + "/");
    const body = JSON.stringify({ QueueUrl: options.queueUrl, MessageBody: JSON.stringify(envelope), DelaySeconds: delaySeconds });
    const headers = await signRequest({
      method: "POST",
      url: endpoint,
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": "AmazonSQS.SendMessage" },
      body,
      region: options.region,
      service: "sqs",
      credentials: creds(),
    });
    const res = await doFetch(endpoint, { method: "POST", headers, body });
    if (!res.ok) throw new Error(`[plinth] SQS SendMessage failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  };
  return envelopeQueue(raw, SQS_MAX_DELAY);
}

// ---------------------------------------------------------------------------
// Upstash QStash
// ---------------------------------------------------------------------------

export interface QstashOptions {
  token: string;
  /** Public URL QStash delivers to (the app's /__plinth/queue endpoint). */
  destination: string;
  /** QStash API base. Default https://qstash.upstash.io */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export const QSTASH_MAX_DELAY = 7 * 86_400;

export function qstashQueue(options: QstashOptions) {
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const base = (options.baseUrl ?? "https://qstash.upstash.io").replace(/\/$/, "");
  const raw: RawSend = async (envelope, delaySeconds) => {
    const res = await doFetch(`${base}/v2/publish/${options.destination}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        // Plinth retries failed handlers itself; QStash retries only cover delivery failures.
        "upstash-retries": "3",
        ...(delaySeconds > 0 ? { "upstash-delay": `${delaySeconds}s` } : {}),
      },
      body: JSON.stringify(envelope),
    });
    if (!res.ok) throw new Error(`[plinth] QStash publish failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  };
  return envelopeQueue(raw, QSTASH_MAX_DELAY);
}

const b64urlDecode = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64urlEncode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * Verifies the Upstash-Signature JWT (HS256) against the current or next signing
 * key: issuer, expiry, destination URL and body hash.
 */
export async function verifyQstashSignature(
  signature: string | null,
  body: string,
  keys: { current?: string; next?: string },
  url?: string,
): Promise<boolean> {
  if (!signature) return false;
  const [h, p, s] = signature.split(".");
  if (!h || !p || !s) return false;
  for (const key of [keys.current, keys.next]) {
    if (!key) continue;
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", k, b64urlDecode(s) as BufferSource, new TextEncoder().encode(`${h}.${p}`));
    if (!ok) continue;
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p))) as Record<string, any>;
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== "Upstash") return false;
    if (claims.exp && now > claims.exp + 60) return false;
    if (claims.nbf && now < claims.nbf - 60) return false;
    if (url && claims.sub && claims.sub !== url) return false;
    const bodyHash = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
    return claims.body?.replace(/=+$/, "") === bodyHash;
  }
  return false;
}
