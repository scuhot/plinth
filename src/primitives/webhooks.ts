import { queue } from "./queue.js";
import { timingSafeEqual } from "./auth.js";
import { log } from "./log.js";

/**
 * Signed event delivery following the Standard Webhooks spec
 * (https://www.standardwebhooks.com): headers webhook-id, webhook-timestamp and
 * webhook-signature ("v1,<base64 HMAC-SHA256>"), secrets formatted "whsec_<base64>".
 * Outbound deliveries go through the built-in queue, so they retry with backoff
 * on every adapter.
 */

export const WEBHOOK_QUEUE = "__plinth_webhooks";
const TOLERANCE_SECONDS = 5 * 60;
const enc = new TextEncoder();

const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function secretBytes(secret: string): Uint8Array {
  return secret.startsWith("whsec_") ? fromB64(secret.slice(6)) : enc.encode(secret);
}

async function hmac(secret: string, content: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(content)));
}

export class WebhookVerificationError extends Error {}

export interface WebhookDelivery {
  url: string;
  id: string;
  timestamp: number;
  body: string;
  secret: string;
  headers?: Record<string, string>;
}

export const webhooks = {
  /** Generates a new signing secret ("whsec_..."). */
  generateSecret(): string {
    return "whsec_" + toB64(crypto.getRandomValues(new Uint8Array(24)));
  },

  /** Returns the three Standard Webhooks headers for a payload. */
  async sign(
    body: string,
    secret: string,
    options: { id?: string; timestamp?: number } = {},
  ): Promise<Record<string, string>> {
    const id = options.id ?? `msg_${crypto.randomUUID().replace(/-/g, "")}`;
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const signature = toB64(await hmac(secret, `${id}.${timestamp}.${body}`));
    return { "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` };
  },

  /**
   * Verifies an incoming signed request and returns its parsed JSON body.
   * Throws WebhookVerificationError (the router answers 400) when invalid.
   */
  async verify<T = unknown>(request: Request, secret: string): Promise<T> {
    const id = request.headers.get("webhook-id");
    const ts = request.headers.get("webhook-timestamp");
    const sigHeader = request.headers.get("webhook-signature");
    if (!id || !ts || !sigHeader) throw new WebhookVerificationError("Missing webhook signature headers");
    const timestamp = Number(ts);
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > TOLERANCE_SECONDS) {
      throw new WebhookVerificationError("Webhook timestamp outside tolerance");
    }
    const body = await request.text();
    const expected = await hmac(secret, `${id}.${timestamp}.${body}`);
    const ok = sigHeader.split(" ").some((part) => {
      const [version, sig] = part.split(",");
      if (version !== "v1" || !sig) return false;
      try {
        return timingSafeEqual(fromB64(sig), expected);
      } catch {
        return false;
      }
    });
    if (!ok) throw new WebhookVerificationError("Invalid webhook signature");
    return (body ? JSON.parse(body) : null) as T;
  },

  /**
   * Queues a signed delivery of `payload` to `url`. Non-2xx responses and network
   * errors are retried by the queue with exponential backoff.
   */
  async send(
    url: string,
    payload: unknown,
    options: { secret: string; id?: string; headers?: Record<string, string> },
  ): Promise<string> {
    const id = options.id ?? `msg_${crypto.randomUUID().replace(/-/g, "")}`;
    const delivery: WebhookDelivery = {
      url,
      id,
      timestamp: Math.floor(Date.now() / 1000),
      body: JSON.stringify(payload),
      secret: options.secret,
      headers: options.headers,
    };
    await queue<WebhookDelivery>(WEBHOOK_QUEUE).send(delivery);
    return id;
  },
};

/** Internal queue consumer for outbound deliveries. Registered automatically by defineServer. */
export async function deliverWebhook(d: WebhookDelivery, attempt: number): Promise<void> {
  // Re-sign at delivery time so the timestamp is fresh on retries; the id stays the same.
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = await webhooks.sign(d.body, d.secret, { id: d.id, timestamp });
  const res = await fetch(d.url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "plinth-webhooks/0.1", ...d.headers, ...signed },
    body: d.body,
  });
  if (!res.ok) {
    log.warn("webhook delivery failed", { url: d.url, id: d.id, status: res.status, attempt });
    throw new Error(`Webhook delivery to ${d.url} failed with ${res.status}`);
  }
  log.info("webhook delivered", { url: d.url, id: d.id, attempt });
}
