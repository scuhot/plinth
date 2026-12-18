import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { queue } from "./queue.js";
import { log } from "./log.js";
import { signRequest } from "../drivers/sigv4.js";

/**
 * Email: transactional email through an HTTP provider (Resend, Postmark, SendGrid,
 * Mailgun, Amazon SES) on every adapter. Messages go through the built-in queue,
 * so provider hiccups are retried, and every message is recorded with its status.
 * With no provider configured, messages land in a local outbox (email.outbox()),
 * which is what development and tests use.
 *
 *   await email.send({ to: "ada@example.com", template: "welcome", data: { name: "Ada" } });
 */

registerInternalMigration({
  name: "_plinth_008_email",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_emails (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    message TEXT,
    provider_id TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_emails_created ON _plinth_emails (created_at)`,
});

export const EMAIL_QUEUE = "__plinth_email";

export type EmailProviderName = "resend" | "postmark" | "sendgrid" | "mailgun" | "ses" | "outbox";

export interface EmailTemplate {
  subject: string;
  text?: string;
  html?: string;
}

export interface EmailConfig {
  /** Default: the first provider whose credentials are set, else "outbox". */
  provider?: EmailProviderName;
  /** Default sender, e.g. "Acme <hello@acme.com>". Or set EMAIL_FROM. */
  from?: string;
  replyTo?: string;
  templates?: Record<string, EmailTemplate>;
  /** Override the provider's API base URL (tests, EU regions, proxies). */
  apiUrl?: string;
}

export interface EmailMessage {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  from?: string;
  replyTo?: string;
  subject?: string;
  text?: string;
  html?: string;
  /** Name of a template from defineServer({ email: { templates } }). */
  template?: string;
  data?: Record<string, unknown>;
  headers?: Record<string, string>;
  tags?: Record<string, string>;
}

interface Rendered {
  to: string[];
  cc: string[];
  bcc: string[];
  from: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  headers: Record<string, string>;
  tags: Record<string, string>;
}

export interface EmailRecord {
  id: string;
  provider: string;
  status: "queued" | "sent" | "failed";
  to: string[];
  subject: string;
  providerId: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

export class EmailError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

let config: EmailConfig = {};
let fetchImpl: typeof fetch = (...a) => fetch(...a);

export function setEmailConfig(next: EmailConfig | undefined): void {
  config = next ?? {};
}

/** Test hook. */
export function setEmailFetch(f: typeof fetch): void {
  fetchImpl = f;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function lookup(data: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), data);
}

/** {{name}} (escaped in HTML), {{{name}}} (raw), dotted paths. Missing values render empty. */
export function renderTemplate(template: string, data: Record<string, unknown>, html: boolean): string {
  return template.replace(/\{\{\{\s*([\w.]+)\s*\}\}\}|\{\{\s*([\w.]+)\s*\}\}/g, (_m, raw: string, esc: string) => {
    const v = lookup(data, raw ?? esc);
    const s = v === undefined || v === null ? "" : String(v);
    return raw || !html ? s : escapeHtml(s);
  });
}

/** Plain text from HTML for the text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => `${text.replace(/<[^>]+>/g, "")} (${href})`)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const list = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v]).map((s) => s.trim()).filter(Boolean);
const ADDRESS = /^(?:[^<>]*<)?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/;

function render(message: EmailMessage): Rendered {
  const env = getPlatform().env;
  let subject = message.subject;
  let text = message.text;
  let html = message.html;
  if (message.template) {
    const t = config.templates?.[message.template];
    if (!t) throw new EmailError(`Unknown email template "${message.template}"`);
    const data = message.data ?? {};
    subject ??= renderTemplate(t.subject, data, false);
    text ??= t.text !== undefined ? renderTemplate(t.text, data, false) : undefined;
    html ??= t.html !== undefined ? renderTemplate(t.html, data, true) : undefined;
  }
  const from = message.from ?? config.from ?? env.EMAIL_FROM;
  if (!from) throw new EmailError("No sender: pass `from`, set email.from in defineServer, or set EMAIL_FROM");
  const to = list(message.to);
  if (!to.length) throw new EmailError("At least one recipient is required");
  for (const a of [...to, ...list(message.cc), ...list(message.bcc), from]) {
    if (!ADDRESS.test(a)) throw new EmailError(`Invalid email address: ${a}`);
  }
  if (!subject) throw new EmailError("A subject is required");
  if (!text && !html) throw new EmailError("A text or html body is required");
  return {
    to,
    cc: list(message.cc),
    bcc: list(message.bcc),
    from,
    replyTo: message.replyTo ?? config.replyTo,
    subject,
    text: text ?? htmlToText(html!),
    html,
    headers: message.headers ?? {},
    tags: message.tags ?? {},
  };
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

function pickProvider(): EmailProviderName {
  if (config.provider) return config.provider;
  const env = getPlatform().env;
  if (env.RESEND_API_KEY) return "resend";
  if (env.POSTMARK_SERVER_TOKEN) return "postmark";
  if (env.SENDGRID_API_KEY) return "sendgrid";
  if (env.MAILGUN_API_KEY && env.MAILGUN_DOMAIN) return "mailgun";
  if (env.SES_REGION) return "ses";
  return "outbox";
}

function need(name: string): string {
  const v = getPlatform().env[name];
  if (!v) throw new EmailError(`Set ${name} to send email`);
  return v;
}

async function post(url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new EmailError(`Email provider unreachable: ${(err as Error).message}`, true);
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const detail = typeof body === "string" ? body : (body?.message ?? body?.Message ?? body?.errors?.[0]?.message ?? JSON.stringify(body));
    throw new EmailError(`Provider answered ${res.status}: ${detail}`, res.status >= 500 || res.status === 429);
  }
  return body;
}

const PROVIDERS: Record<Exclude<EmailProviderName, "outbox">, (m: Rendered, id: string) => Promise<string | null>> = {
  async resend(m, id) {
    const body = await post(`${config.apiUrl ?? "https://api.resend.com"}/emails`, {
      method: "POST",
      headers: { authorization: `Bearer ${need("RESEND_API_KEY")}`, "content-type": "application/json", "idempotency-key": id },
      body: JSON.stringify({
        from: m.from,
        to: m.to,
        cc: m.cc.length ? m.cc : undefined,
        bcc: m.bcc.length ? m.bcc : undefined,
        reply_to: m.replyTo,
        subject: m.subject,
        text: m.text,
        html: m.html,
        headers: Object.keys(m.headers).length ? m.headers : undefined,
        tags: Object.entries(m.tags).map(([name, value]) => ({ name, value })),
      }),
    });
    return body?.id ?? null;
  },
  async postmark(m) {
    const body = await post(`${config.apiUrl ?? "https://api.postmarkapp.com"}/email`, {
      method: "POST",
      headers: { "x-postmark-server-token": need("POSTMARK_SERVER_TOKEN"), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        From: m.from,
        To: m.to.join(","),
        Cc: m.cc.join(",") || undefined,
        Bcc: m.bcc.join(",") || undefined,
        ReplyTo: m.replyTo,
        Subject: m.subject,
        TextBody: m.text,
        HtmlBody: m.html,
        Headers: Object.entries(m.headers).map(([Name, Value]) => ({ Name, Value })),
        Metadata: m.tags,
        MessageStream: getPlatform().env.POSTMARK_MESSAGE_STREAM ?? "outbound",
      }),
    });
    return body?.MessageID ?? null;
  },
  async sendgrid(m) {
    const parse = (a: string) => {
      const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(a);
      return match ? { name: match[1] || undefined, email: match[2]! } : { email: a };
    };
    const res = await post(`${config.apiUrl ?? "https://api.sendgrid.com"}/v3/mail/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${need("SENDGRID_API_KEY")}`, "content-type": "application/json" },
      body: JSON.stringify({
        personalizations: [
          { to: m.to.map(parse), ...(m.cc.length ? { cc: m.cc.map(parse) } : {}), ...(m.bcc.length ? { bcc: m.bcc.map(parse) } : {}) },
        ],
        from: parse(m.from),
        ...(m.replyTo ? { reply_to: parse(m.replyTo) } : {}),
        subject: m.subject,
        content: [{ type: "text/plain", value: m.text }, ...(m.html ? [{ type: "text/html", value: m.html }] : [])],
        ...(Object.keys(m.headers).length ? { headers: m.headers } : {}),
        ...(Object.keys(m.tags).length ? { custom_args: m.tags } : {}),
      }),
    });
    return res === null ? null : null;
  },
  async mailgun(m) {
    const form = new URLSearchParams();
    form.set("from", m.from);
    for (const t of m.to) form.append("to", t);
    for (const c of m.cc) form.append("cc", c);
    for (const b of m.bcc) form.append("bcc", b);
    if (m.replyTo) form.set("h:Reply-To", m.replyTo);
    form.set("subject", m.subject);
    form.set("text", m.text);
    if (m.html) form.set("html", m.html);
    for (const [k, v] of Object.entries(m.headers)) form.set(`h:${k}`, v);
    for (const [k, v] of Object.entries(m.tags)) form.set(`v:${k}`, v);
    const base = config.apiUrl ?? getPlatform().env.MAILGUN_API_URL ?? "https://api.mailgun.net";
    const body = await post(`${base}/v3/${need("MAILGUN_DOMAIN")}/messages`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`api:${need("MAILGUN_API_KEY")}`)}` },
      body: form,
    });
    return body?.id ?? null;
  },
  async ses(m) {
    const env = getPlatform().env;
    const region = need("SES_REGION");
    const url = new URL(`${config.apiUrl ?? env.SES_ENDPOINT ?? `https://email.${region}.amazonaws.com`}/v2/email/outbound-emails`);
    const payload = JSON.stringify({
      FromEmailAddress: m.from,
      Destination: { ToAddresses: m.to, CcAddresses: m.cc, BccAddresses: m.bcc },
      ...(m.replyTo ? { ReplyToAddresses: [m.replyTo] } : {}),
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: "UTF-8" },
          Body: { Text: { Data: m.text, Charset: "UTF-8" }, ...(m.html ? { Html: { Data: m.html, Charset: "UTF-8" } } : {}) },
        },
      },
      ...(Object.keys(m.tags).length ? { EmailTags: Object.entries(m.tags).map(([Name, Value]) => ({ Name, Value })) } : {}),
    });
    const headers = await signRequest({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      body: payload,
      region,
      service: "ses",
      credentials: {
        accessKeyId: env.SES_ACCESS_KEY_ID ?? need("AWS_ACCESS_KEY_ID"),
        secretAccessKey: env.SES_SECRET_ACCESS_KEY ?? need("AWS_SECRET_ACCESS_KEY"),
        sessionToken: env.SES_ACCESS_KEY_ID ? undefined : env.AWS_SESSION_TOKEN,
      },
    });
    const body = await post(url.href, { method: "POST", headers, body: payload });
    return body?.MessageId ?? null;
  },
};

// ---------------------------------------------------------------------------

interface QueuedEmail {
  id: string;
}

async function deliver(id: string, rendered: Rendered, provider: EmailProviderName, attempt: number): Promise<void> {
  const now = () => new Date().toISOString();
  if (provider === "outbox") {
    await db.run(sql`UPDATE _plinth_emails SET status = 'sent', attempts = ${attempt}, updated_at = ${now()} WHERE id = ${id}`);
    log.info("email stored in outbox", { id, to: rendered.to, subject: rendered.subject });
    return;
  }
  try {
    const providerId = await PROVIDERS[provider](rendered, id);
    // Bodies are kept only for the outbox; sent mail keeps its metadata.
    await db.run(sql`UPDATE _plinth_emails SET status = 'sent', provider_id = ${providerId}, message = NULL, error = NULL,
        attempts = ${attempt}, updated_at = ${now()} WHERE id = ${id}`);
    log.info("email sent", { id, provider, providerId });
  } catch (err) {
    const e = err instanceof EmailError ? err : new EmailError((err as Error).message, true);
    await db.run(sql`UPDATE _plinth_emails SET status = ${e.retryable ? "queued" : "failed"}, error = ${e.message},
        attempts = ${attempt}, updated_at = ${now()} WHERE id = ${id}`);
    log.warn("email delivery failed", { id, provider, attempt, error: e.message, retryable: e.retryable });
    if (e.retryable) throw e;
  }
}

/** Internal queue consumer, registered by defineServer. */
export async function deliverQueuedEmail(body: QueuedEmail, attempt: number, maxRetries: number): Promise<void> {
  const row = await db.first<{ message: string | null; provider: EmailProviderName; status: string }>(
    sql`SELECT message, provider, status FROM _plinth_emails WHERE id = ${body.id}`,
  );
  if (!row || row.status !== "queued" || !row.message) return;
  try {
    await deliver(body.id, JSON.parse(row.message), row.provider, attempt);
  } catch (err) {
    if (attempt >= maxRetries) {
      await db.run(sql`UPDATE _plinth_emails SET status = 'failed', message = NULL, updated_at = ${new Date().toISOString()} WHERE id = ${body.id}`);
    }
    throw err;
  }
}

const toRecord = (r: any): EmailRecord => ({
  id: r.id,
  provider: r.provider,
  status: r.status,
  to: JSON.parse(r.to_addr),
  subject: r.subject,
  providerId: r.provider_id ?? null,
  error: r.error ?? null,
  attempts: Number(r.attempts),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const email = {
  /** Renders and queues a message. Returns its id; delivery (with retries) happens in the background. */
  async send(message: EmailMessage): Promise<string> {
    const rendered = render(message);
    const id = `em_${crypto.randomUUID().replace(/-/g, "")}`;
    const provider = pickProvider();
    const now = new Date().toISOString();
    await db.run(sql`INSERT INTO _plinth_emails (id, provider, status, to_addr, subject, message, created_at, updated_at)
      VALUES (${id}, ${provider}, 'queued', ${JSON.stringify(rendered.to)}, ${rendered.subject}, ${JSON.stringify(rendered)}, ${now}, ${now})`);
    await queue<QueuedEmail>(EMAIL_QUEUE).send({ id });
    return id;
  },

  /** Renders and delivers right away (no queue). Throws EmailError on failure. */
  async sendNow(message: EmailMessage): Promise<EmailRecord> {
    const rendered = render(message);
    const id = `em_${crypto.randomUUID().replace(/-/g, "")}`;
    const provider = pickProvider();
    const now = new Date().toISOString();
    await db.run(sql`INSERT INTO _plinth_emails (id, provider, status, to_addr, subject, message, created_at, updated_at)
      VALUES (${id}, ${provider}, 'queued', ${JSON.stringify(rendered.to)}, ${rendered.subject}, ${JSON.stringify(rendered)}, ${now}, ${now})`);
    try {
      await deliver(id, rendered, provider, 1);
    } catch (err) {
      await db.run(sql`UPDATE _plinth_emails SET status = 'failed' WHERE id = ${id}`);
      throw err;
    }
    const rec = (await email.get(id))!;
    if (rec.status === "failed") throw new EmailError(rec.error ?? "Email failed");
    return rec;
  },

  /** Renders a message without sending it (previews, tests). */
  render(message: EmailMessage) {
    return render(message);
  },

  async get(id: string): Promise<EmailRecord | null> {
    const r = await db.first(sql`SELECT * FROM _plinth_emails WHERE id = ${id}`);
    return r ? toRecord(r) : null;
  },

  async list(options: { status?: EmailRecord["status"]; limit?: number } = {}): Promise<EmailRecord[]> {
    const rows = options.status
      ? await db.query(sql`SELECT * FROM _plinth_emails WHERE status = ${options.status} ORDER BY created_at DESC LIMIT ${options.limit ?? 50}`)
      : await db.query(sql`SELECT * FROM _plinth_emails ORDER BY created_at DESC LIMIT ${options.limit ?? 50}`);
    return rows.map(toRecord);
  },

  /** Messages delivered to the local outbox (no provider configured), newest first, with their bodies. */
  async outbox(options: { to?: string; limit?: number } = {}): Promise<Array<Rendered & { id: string; createdAt: string }>> {
    const rows = await db.query<{ id: string; message: string; created_at: string }>(
      sql`SELECT id, message, created_at FROM _plinth_emails WHERE provider = 'outbox' AND status = 'sent' ORDER BY created_at DESC, rowid DESC LIMIT ${options.limit ?? 50}`,
    );
    return rows
      .map((r) => ({ ...(JSON.parse(r.message) as Rendered), id: r.id, createdAt: r.created_at }))
      .filter((m) => !options.to || m.to.includes(options.to));
  },

  /** The provider in use right now. */
  provider(): EmailProviderName {
    return pickProvider();
  },
};
