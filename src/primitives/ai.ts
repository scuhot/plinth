import { getPlatform } from "../runtime/platform.js";
import { log } from "./log.js";

/**
 * AI gateway: one OpenAI-compatible chat API in front of many providers, with
 * model aliases, ordered fallback, timeouts and usage logging. Every provider is
 * reached through its OpenAI-compatible endpoint, so no provider SDK is bundled
 * and the gateway runs unchanged on every adapter.
 */

export interface ProviderConfig {
  baseURL: string;
  /** Name of the env var holding the API key. Omit for keyless providers (e.g. local Ollama). */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
}

export const PROVIDER_PRESETS: Record<string, ProviderConfig> = {
  openai: { baseURL: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  anthropic: { baseURL: "https://api.anthropic.com/v1", apiKeyEnv: "ANTHROPIC_API_KEY" },
  google: { baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", apiKeyEnv: "GEMINI_API_KEY" },
  groq: { baseURL: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  mistral: { baseURL: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY" },
  deepseek: { baseURL: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" },
  ollama: { baseURL: "http://localhost:11434/v1" },
};

export interface AiConfig {
  /** Extra or overridden providers, merged over the presets. */
  providers?: Record<string, ProviderConfig>;
  /** Model aliases: alias -> ordered list of "provider/model" targets tried in turn. */
  models?: Record<string, string[]>;
  /** Per-attempt timeout in milliseconds. Default 60000. */
  timeoutMs?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface ChatRequest {
  /** An alias from `ai.models`, or a direct "provider/model" target. */
  model: string;
  messages: ChatMessage[];
  [key: string]: unknown;
}

export interface ChatResult {
  text: string;
  message: ChatMessage;
  /** The "provider/model" target that answered. */
  target: string;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  attempts: Array<{ target: string; status: number | "error" | "timeout"; ms: number }>;
  raw: any;
}

export class AiGatewayError extends Error {
  constructor(
    message: string,
    readonly attempts: ChatResult["attempts"],
    readonly status?: number,
  ) {
    super(message);
  }
}

let config: AiConfig = {};
let fetchImpl: typeof fetch = (...args) => fetch(...args);

export function setAiConfig(next: AiConfig | undefined): void {
  config = next ?? {};
}

/** Test hook: replace the fetch used for provider calls. */
export function setAiFetch(f: typeof fetch): void {
  fetchImpl = f;
}

function resolveTargets(model: string): string[] {
  const alias = config.models?.[model];
  if (alias?.length) return alias;
  if (model.includes("/")) return [model];
  const fallback = config.models?.default;
  if (fallback?.length) return fallback;
  throw new AiGatewayError(`Unknown model "${model}". Use an alias from ai.models or "provider/model".`, []);
}

function provider(name: string): ProviderConfig {
  const p = config.providers?.[name] ?? PROVIDER_PRESETS[name];
  if (!p) throw new AiGatewayError(`Unknown AI provider "${name}"`, []);
  return p;
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

type Attempt =
  | { kind: "skipped"; detail: string }
  | { kind: "failed"; status: "error" | "timeout"; detail: string }
  | { kind: "response"; res: Response };

async function attempt(target: string, body: Record<string, unknown>, stream: boolean): Promise<Attempt> {
  const slash = target.indexOf("/");
  const providerName = target.slice(0, slash);
  const modelName = target.slice(slash + 1);
  const p = provider(providerName);
  const headers: Record<string, string> = { "content-type": "application/json", ...p.headers };
  if (p.apiKeyEnv) {
    const key = getPlatform().env[p.apiKeyEnv];
    if (!key) return { kind: "skipped", detail: `missing env ${p.apiKeyEnv}` };
    headers.authorization = `Bearer ${key}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 60_000);
  try {
    const res = await fetchImpl(`${p.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, model: modelName, stream }),
      signal: controller.signal,
    });
    return { kind: "response", res };
  } catch (err) {
    return { kind: "failed", status: controller.signal.aborted ? "timeout" : "error", detail: String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function run(request: ChatRequest, stream: boolean) {
  const { model, ...body } = request;
  const attempts: ChatResult["attempts"] = [];
  let lastStatus: number | undefined;
  let lastDetail = "";
  for (const target of resolveTargets(model)) {
    const started = Date.now();
    const r = await attempt(target, body, stream);
    if (r.kind === "skipped") {
      lastDetail = r.detail;
      continue;
    }
    if (r.kind === "failed") {
      attempts.push({ target, status: r.status, ms: Date.now() - started });
      lastDetail = r.detail;
      continue;
    }
    attempts.push({ target, status: r.res.status, ms: Date.now() - started });
    if (r.res.ok) return { res: r.res, target, attempts };
    lastStatus = r.res.status;
    lastDetail = (await r.res.text().catch(() => "")).slice(0, 500);
    if (!RETRYABLE.has(r.res.status)) break;
  }
  log.warn("ai gateway: all targets failed", { model, attempts, detail: lastDetail });
  throw new AiGatewayError(`AI request for "${model}" failed: ${lastDetail || "no provider available"}`, attempts, lastStatus);
}

export const ai = {
  async chat(request: ChatRequest): Promise<ChatResult> {
    const { res, target, attempts } = await run(request, false);
    const raw = (await res.json()) as any;
    const message: ChatMessage = raw?.choices?.[0]?.message ?? { role: "assistant", content: "" };
    const text = typeof message.content === "string" ? message.content : "";
    log.info("ai gateway: chat", { target, usage: raw?.usage ?? null, attempts: attempts.length });
    return { text, message, target, usage: raw?.usage ?? null, attempts, raw };
  },

  /** Streams the provider's SSE response. Fallback happens only before the first byte. */
  async stream(request: ChatRequest): Promise<Response> {
    const { res, target } = await run(request, true);
    return new Response(res.body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-plinth-ai-target": target },
    });
  },

  /** Ask for JSON and parse it. Uses response_format json_object where supported. */
  async json<T = unknown>(request: ChatRequest): Promise<T> {
    const result = await ai.chat({ response_format: { type: "json_object" }, ...request });
    const text = result.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
    return JSON.parse(text) as T;
  },

  /**
   * OpenAI-compatible endpoint handler (POST .../chat/completions). Mount it on a route
   * so other agents and tools can use this app as their gateway.
   */
  async handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    const body = (await request.json()) as ChatRequest & { stream?: boolean };
    try {
      if (body.stream) return await ai.stream(body);
      const { raw, target } = await ai.chat(body);
      return Response.json(raw, { headers: { "x-plinth-ai-target": target } });
    } catch (err) {
      const status = err instanceof AiGatewayError && err.status ? err.status : 502;
      return Response.json({ error: { message: (err as Error).message, type: "gateway_error" } }, { status });
    }
  },
};
