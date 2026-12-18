import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { rateLimit } from "./rate-limit.js";
import { channel } from "./channels.js";
import { email } from "./email.js";
import { log } from "./log.js";

/**
 * Forms: accept visitor submissions (contact forms, sign-ups, feedback) from plain
 * HTML forms or fetch, with validation, spam protection (honeypot, rate limit,
 * optional Cloudflare Turnstile), storage, and notifications to a channel or an
 * email address.
 *
 *   defineServer({ forms: { contact: {
 *     fields: { email: { type: "email", required: true }, message: { type: "textarea", required: true, max: 5000 } },
 *     notify: { channel: "ops" },
 *     redirect: "/thanks",
 *   } } })
 *
 *   <form method="post" action="/__plinth/forms/contact"> ... <input name="_gotcha" hidden> </form>
 */

registerInternalMigration({
  name: "_plinth_010_forms",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_form_submissions (
    id TEXT PRIMARY KEY,
    form TEXT NOT NULL,
    data TEXT NOT NULL,
    meta TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_form_submissions_form ON _plinth_form_submissions (form, created_at)`,
});

export interface FormField {
  type: "text" | "textarea" | "email" | "url" | "number" | "tel" | "checkbox" | "select" | "date";
  required?: boolean;
  /** Maximum length (text) or value (number). */
  max?: number;
  min?: number;
  /** select: allowed values. */
  options?: string[];
  /** Custom check; return an error message to reject. */
  validate?: (value: unknown) => string | void;
}

export interface FormSubmission {
  id: string;
  form: string;
  data: Record<string, string | number | boolean | null>;
  meta: { ip: string | null; userAgent: string | null; referer: string | null };
  status: "new" | "read" | "archived" | "spam";
  createdAt: string;
}

export interface FormDefinition {
  fields: Record<string, FormField>;
  /** Where browsers go after a successful HTML form post. Default: back to the page with ?submitted=<form>. */
  redirect?: string;
  /** Per-IP budget. Default 10 per hour; false disables. */
  rateLimit?: { limit: number; window: number } | false;
  /** Require a Cloudflare Turnstile token (cf-turnstile-response); secret in TURNSTILE_SECRET_KEY. */
  turnstile?: boolean;
  /** Send each accepted submission to a channel and/or an email address. */
  notify?: { channel?: string; email?: string | string[] };
  /** Runs after the submission is stored. */
  onSubmit?: (submission: FormSubmission, ctx: { request: Request }) => unknown | Promise<unknown>;
  /** Allowed origins for cross-site posts (e.g. a static site on another domain). Default: same origin only. */
  origins?: string[];
}

export interface FormsConfig {
  [name: string]: FormDefinition;
}

let forms: FormsConfig = {};
let fetchImpl: typeof fetch = (...a) => fetch(...a);

export function setFormsConfig(next: FormsConfig | undefined): void {
  forms = next ?? {};
}

/** Test hook (Turnstile verification). */
export function setFormsFetch(f: typeof fetch): void {
  fetchImpl = f;
}

const HONEYPOT = "_gotcha";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateForm(def: FormDefinition, input: Record<string, unknown>): { data: FormSubmission["data"]; errors: Record<string, string> } {
  const data: FormSubmission["data"] = {};
  const errors: Record<string, string> = {};
  for (const [name, f] of Object.entries(def.fields)) {
    let raw = input[name];
    if (Array.isArray(raw)) raw = raw[0];
    if (f.type === "checkbox") {
      const on = raw === true || raw === "on" || raw === "true" || raw === "1" || raw === 1;
      if (f.required && !on) errors[name] = "Required";
      data[name] = on;
      continue;
    }
    const value = raw === undefined || raw === null ? "" : String(raw).trim();
    if (!value) {
      if (f.required) errors[name] = "Required";
      data[name] = null;
      continue;
    }
    if (f.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) errors[name] = "Must be a number";
      else if (f.min !== undefined && n < f.min) errors[name] = `Must be at least ${f.min}`;
      else if (f.max !== undefined && n > f.max) errors[name] = `Must be at most ${f.max}`;
      data[name] = n;
    } else {
      const max = f.max ?? (f.type === "textarea" ? 10_000 : 500);
      if (value.length > max) errors[name] = `Must be at most ${max} characters`;
      else if (f.min !== undefined && value.length < f.min) errors[name] = `Must be at least ${f.min} characters`;
      else if (f.type === "email" && !EMAIL_RE.test(value)) errors[name] = "Must be an email address";
      else if (f.type === "url" && !/^https?:\/\/\S+$/.test(value)) errors[name] = "Must be a URL";
      else if (f.type === "date" && Number.isNaN(Date.parse(value))) errors[name] = "Must be a date";
      else if (f.type === "select" && f.options && !f.options.includes(value)) errors[name] = "Not one of the options";
      data[name] = value;
    }
    if (!errors[name] && f.validate) {
      const msg = f.validate(data[name]);
      if (msg) errors[name] = msg;
    }
  }
  return { data, errors };
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return ((await request.json()) ?? {}) as Record<string, unknown>;
  if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
    const fd = await request.formData();
    const out: Record<string, unknown> = {};
    for (const [k, v] of fd.entries()) if (typeof v === "string") out[k] = v;
    return out;
  }
  throw new Error("unsupported content type");
}

const clientIp = (request: Request) =>
  request.headers.get("cf-connecting-ip") ?? request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;

function wantsHtml(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return !type.includes("application/json") && (request.headers.get("accept") ?? "").includes("text/html");
}

function backTo(request: Request, params: Record<string, string>, fallback?: string): string {
  const base = fallback ?? request.headers.get("referer") ?? "/";
  let u: URL;
  try {
    u = new URL(base, request.url);
  } catch {
    u = new URL("/", request.url);
  }
  // Only redirect within this site.
  if (u.origin !== new URL(request.url).origin && !fallback) u = new URL("/", request.url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.origin === new URL(request.url).origin ? u.pathname + u.search + u.hash : u.href;
}

async function verifyTurnstile(token: string, ip: string | null): Promise<boolean> {
  const secret = getPlatform().env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new Error("Set TURNSTILE_SECRET_KEY to use turnstile on forms");
  const body = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
  const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  const json = (await res.json()) as { success?: boolean };
  return !!json.success;
}

function cors(def: FormDefinition, request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return origin && def.origins?.includes(origin) ? { "access-control-allow-origin": origin, vary: "origin" } : {};
}

/** Handles {path}/:name. Null when the path does not match. */
export async function handleFormRoute(request: Request, path = "/__plinth/forms"): Promise<Response | null> {
  const url = new URL(request.url);
  const prefix = path.replace(/\/$/, "") + "/";
  if (!url.pathname.startsWith(prefix)) return null;
  const name = decodeURIComponent(url.pathname.slice(prefix.length));
  const def = forms[name];
  if (!def) return Response.json({ error: "unknown_form" }, { status: 404 });
  const corsHeaders = cors(def, request);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...corsHeaders, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" } });
  }
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin && !def.origins?.includes(origin)) {
    return Response.json({ error: "origin_not_allowed" }, { status: 403 });
  }
  const html = wantsHtml(request);
  const fail = (status: number, error: string, errors?: Record<string, string>) =>
    html
      ? new Response(null, { status: 303, headers: { location: backTo(request, { form_error: error }) } })
      : Response.json({ ok: false, error, ...(errors ? { errors } : {}) }, { status, headers: corsHeaders });

  let input: Record<string, unknown>;
  try {
    input = await readBody(request);
  } catch {
    return fail(415, "unsupported_body");
  }
  const ip = clientIp(request);
  if (def.rateLimit !== false) {
    const rl = def.rateLimit ?? { limit: 10, window: 3600 };
    const r = await rateLimit({ key: `form:${name}:${ip ?? "unknown"}`, ...rl });
    if (!r.ok) return fail(429, "rate_limited");
  }
  if (def.turnstile) {
    const token = String(input["cf-turnstile-response"] ?? "");
    if (!token || !(await verifyTurnstile(token, ip))) return fail(400, "captcha_failed");
  }
  const { data, errors } = validateForm(def, input);
  if (Object.keys(errors).length) return fail(400, "invalid", errors);

  const spam = typeof input[HONEYPOT] === "string" && (input[HONEYPOT] as string).length > 0;
  const submission: FormSubmission = {
    id: `fs_${crypto.randomUUID().replace(/-/g, "")}`,
    form: name,
    data,
    meta: { ip, userAgent: request.headers.get("user-agent"), referer: request.headers.get("referer") },
    status: spam ? "spam" : "new",
    createdAt: new Date().toISOString(),
  };
  await db.run(sql`INSERT INTO _plinth_form_submissions (id, form, data, meta, status, created_at)
    VALUES (${submission.id}, ${name}, ${JSON.stringify(data)}, ${JSON.stringify(submission.meta)}, ${submission.status}, ${submission.createdAt})`);

  if (!spam) {
    const lines = Object.entries(data).map(([k, v]) => [k, v === null ? "" : String(v)] as const);
    const text = lines.map(([k, v]) => `${k}: ${v}`).join("\n");
    // The submission is stored; a notification problem must not lose it or block the others.
    const attempt = async (what: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (err) {
        log.error("form notification failed", { form: name, id: submission.id, notify: what, error: err });
      }
    };
    if (def.notify?.channel) {
      await attempt("channel", () => channel(def.notify!.channel!).send({ title: `New "${name}" submission`, text, data: { submissionId: submission.id } }));
    }
    if (def.notify?.email) {
      const replyTo = Object.entries(def.fields).find(([, f]) => f.type === "email")?.[0];
      await attempt("email", () =>
        email.send({ to: def.notify!.email!, subject: `New "${name}" submission`, text, ...(replyTo && data[replyTo] ? { replyTo: String(data[replyTo]) } : {}) }),
      );
    }
    if (def.onSubmit) await attempt("onSubmit", async () => def.onSubmit!(submission, { request }));
  }
  // Spam gets the same answer as a real submission, so bots learn nothing.
  return html
    ? new Response(null, { status: 303, headers: { location: def.redirect ?? backTo(request, { submitted: name }) } })
    : Response.json({ ok: true, id: spam ? `fs_${crypto.randomUUID().replace(/-/g, "")}` : submission.id }, { headers: corsHeaders });
}

const toSubmission = (r: any): FormSubmission => ({
  id: r.id,
  form: r.form,
  data: JSON.parse(r.data),
  meta: JSON.parse(r.meta),
  status: r.status,
  createdAt: r.created_at,
});

/** Read and manage the stored submissions of a form. */
export function form(name: string) {
  return {
    async list(options: { status?: FormSubmission["status"]; limit?: number; offset?: number } = {}): Promise<FormSubmission[]> {
      const rows = await db.query(sql`SELECT * FROM _plinth_form_submissions WHERE form = ${name}
          AND (${options.status ?? null} IS NULL OR status = ${options.status ?? null})
          ORDER BY created_at DESC, id LIMIT ${options.limit ?? 50} OFFSET ${options.offset ?? 0}`);
      return rows.map(toSubmission);
    },
    async get(id: string): Promise<FormSubmission | null> {
      const r = await db.first(sql`SELECT * FROM _plinth_form_submissions WHERE form = ${name} AND id = ${id}`);
      return r ? toSubmission(r) : null;
    },
    async setStatus(id: string, status: FormSubmission["status"]): Promise<boolean> {
      return (await db.run(sql`UPDATE _plinth_form_submissions SET status = ${status} WHERE form = ${name} AND id = ${id}`)).changes > 0;
    },
    async delete(id: string): Promise<boolean> {
      return (await db.run(sql`DELETE FROM _plinth_form_submissions WHERE form = ${name} AND id = ${id}`)).changes > 0;
    },
    async count(status?: FormSubmission["status"]): Promise<number> {
      const r = await db.first<{ n: number }>(sql`SELECT COUNT(*) AS n FROM _plinth_form_submissions WHERE form = ${name}
          AND (${status ?? null} IS NULL OR status = ${status ?? null})`);
      return Number(r?.n ?? 0);
    },
  };
}
