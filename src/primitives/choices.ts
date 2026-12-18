import { ai, type ChatMessage } from "./ai.js";

/**
 * Choices: turn text into structured options.
 *
 * choices.parse(text)              No model needed. Finds the options a text offers
 *                                  ("1. ...", "- ...", "A) ...", "yes or no?") so a UI can
 *                                  render them as buttons.
 * choices.pick(text, options)      Uses the AI gateway to classify text into one (or several)
 *                                  of your options, with a confidence and a short reason.
 *                                  The answer is validated; it can never be an option you
 *                                  did not list.
 * choices.generate(prompt)         Asks the model for N distinct options for a prompt.
 */

export interface Choice {
  /** Stable id: the option value given to pick(), or a slug of the label. */
  id: string;
  label: string;
  description?: string;
}

export interface ParsedChoices {
  /** Text before the options (usually the question). */
  question: string | null;
  choices: Choice[];
  kind: "list" | "yes-no" | "either-or" | "none";
}

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "option";

const LIST_ITEM = /^\s*(?:(\d{1,2})[.)]|([A-Za-z])[.)]|[-*\u2022]|\[ ?\])\s+(.+?)\s*$/;

function splitLabel(raw: string): { label: string; description?: string } {
  const clean = raw.replace(/\*\*/g, "").trim();
  const m = /^(.{1,80}?)\s*(?::|\s[\u2013\u2014-]\s)\s*(.+)$/.exec(clean);
  return m ? { label: m[1]!.trim(), description: m[2]!.trim() } : { label: clean };
}

function parse(text: string): ParsedChoices {
  const lines = text.split(/\r?\n/);
  // The last run of consecutive list items is the set of options.
  let best: { start: number; items: string[] } | null = null;
  let cur: { start: number; items: string[] } | null = null;
  lines.forEach((line, i) => {
    const m = LIST_ITEM.exec(line);
    if (m) {
      if (!cur) cur = { start: i, items: [] };
      cur.items.push(m[3]!);
    } else if (line.trim() !== "" && cur) {
      if (cur.items.length >= 2) best = cur;
      cur = null;
    }
  });
  if (cur && (cur as { items: string[] }).items.length >= 2) best = cur;
  if (best) {
    const b = best as { start: number; items: string[] };
    const question = lines.slice(0, b.start).join("\n").trim() || null;
    const seen = new Set<string>();
    const choices = b.items.map((raw) => {
      const { label, description } = splitLabel(raw);
      let id = slugify(label);
      while (seen.has(id)) id += "-2";
      seen.add(id);
      return { id, label, ...(description ? { description } : {}) };
    });
    return { question, choices, kind: "list" };
  }
  const lastQuestion = text.trim().split(/(?<=[.!?])\s+/).filter((s) => s.endsWith("?")).pop();
  if (lastQuestion) {
    const either = /(?:^|[\s,])(?:should (?:we|i)|do you want|would you (?:like|prefer)|prefer)?\s*(.{2,60}?)\s+or\s+(.{2,60}?)\?$/i.exec(lastQuestion);
    if (either && !/^(not|no)$/i.test(either[2]!.trim())) {
      const a = either[1]!.replace(/^(to|the|a|an)\s+/i, "").trim();
      const b = either[2]!.replace(/^(to|the|a|an)\s+/i, "").trim();
      if (a.split(/\s+/).length <= 6 && b.split(/\s+/).length <= 6) {
        return { question: lastQuestion, choices: [{ id: slugify(a), label: a }, { id: slugify(b), label: b }], kind: "either-or" };
      }
    }
    if (/^(?:shall|should|do|does|did|can|could|would|will|is|are|was|were|have|has|may|want)\b/i.test(lastQuestion)) {
      return { question: lastQuestion, choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], kind: "yes-no" };
    }
  }
  return { question: null, choices: [], kind: "none" };
}

export interface PickOptions {
  /** AI gateway model alias or "provider/model". */
  model: string;
  /** Allow several options. Default false. */
  multiple?: boolean;
  /** Extra guidance for the classifier. */
  instructions?: string;
  /** Option to return when the model is unsure, e.g. "other". Must be one of the options. */
  fallback?: string;
}

export type OptionInput = string | { id: string; label?: string; description?: string };

export interface PickResult {
  /** The chosen option id (first one when multiple). */
  choice: string;
  choices: string[];
  confidence: number;
  reason: string;
  model: string;
}

export class ChoicesError extends Error {}

function extractJson(text: string): any {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new ChoicesError("Model did not return JSON");
  return JSON.parse(body.slice(start, end + 1));
}

async function pick(text: string, options: OptionInput[], opts: PickOptions): Promise<PickResult> {
  const normalized = options.map((o) => (typeof o === "string" ? { id: o, label: o } : { label: o.id, ...o }));
  if (normalized.length < 2) throw new ChoicesError("pick() needs at least two options");
  const ids = new Set(normalized.map((o) => o.id));
  if (opts.fallback && !ids.has(opts.fallback)) throw new ChoicesError(`fallback "${opts.fallback}" is not one of the options`);
  const optionList = normalized.map((o) => `- ${o.id}${o.label !== o.id ? ` (${o.label})` : ""}${o.description ? `: ${o.description}` : ""}`).join("\n");
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        `You classify text into ${opts.multiple ? "one or more" : "exactly one"} of these options:\n${optionList}\n\n` +
        (opts.instructions ? opts.instructions + "\n\n" : "") +
        `Answer with JSON only: {"choices": [<option ids>], "confidence": <0 to 1>, "reason": "<one sentence>"}. ` +
        `Use only the option ids listed above.`,
    },
    { role: "user", content: text },
  ];
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await ai.chat({ model: opts.model, messages, temperature: 0 });
    try {
      const parsed = extractJson(res.text);
      let chosen: string[] = (Array.isArray(parsed.choices) ? parsed.choices : [parsed.choice]).map(String).filter((c: string) => ids.has(c));
      if (!opts.multiple) chosen = chosen.slice(0, 1);
      if (!chosen.length) {
        if (opts.fallback) chosen = [opts.fallback];
        else throw new ChoicesError(`Model chose none of the options (${JSON.stringify(parsed.choices ?? parsed.choice)})`);
      }
      const confidence = Math.min(1, Math.max(0, Number(parsed.confidence ?? 0.5) || 0));
      return { choice: chosen[0]!, choices: chosen, confidence, reason: String(parsed.reason ?? ""), model: res.target };
    } catch (err) {
      lastError = (err as Error).message;
      messages.push({ role: "assistant", content: res.text }, { role: "user", content: `That was not valid: ${lastError}. Reply with the JSON only.` });
    }
  }
  if (opts.fallback) return { choice: opts.fallback, choices: [opts.fallback], confidence: 0, reason: `fallback: ${lastError}`, model: opts.model };
  throw new ChoicesError(lastError);
}

async function generate(prompt: string, opts: { model: string; count?: number; instructions?: string }): Promise<Choice[]> {
  const count = opts.count ?? 3;
  const res = await ai.chat({
    model: opts.model,
    temperature: 0.7,
    messages: [
      {
        role: "system",
        content:
          `Offer ${count} distinct, concrete options for the user's request. ${opts.instructions ?? ""}\n` +
          `Answer with JSON only: {"options": [{"label": "<short label>", "description": "<one sentence>"}]}`,
      },
      { role: "user", content: prompt },
    ],
  });
  let items: Array<{ label?: string; description?: string }>;
  try {
    items = extractJson(res.text).options ?? [];
  } catch {
    // Fall back to reading a plain list from the reply.
    return parse(res.text).choices.slice(0, count);
  }
  const seen = new Set<string>();
  return items
    .filter((o) => o?.label)
    .slice(0, count)
    .map((o) => {
      let id = slugify(o.label!);
      while (seen.has(id)) id += "-2";
      seen.add(id);
      return { id, label: o.label!.trim(), ...(o.description ? { description: o.description.trim() } : {}) };
    });
}

export const choices = { parse, pick, generate };
