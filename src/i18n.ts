/**
 * i18n: translations and locale-aware formatting that run the same on the server
 * and in the browser (import from "plinthjs/i18n" in client code). Messages use a
 * small ICU MessageFormat subset:
 *
 *   "Hello {name}"
 *   "{count, plural, =0 {No items} one {# item} other {# items}}"
 *   "{role, select, admin {Administrator} other {Member}}"
 *   "Total: {amount, number, currency}"  "Due {when, date, medium}"
 *
 *   const i18n = createI18n({ defaultLocale: "en", messages: { en: {...}, "zh-TW": {...} } });
 *   const t = i18n.translator("zh-TW");
 *   t("cart.items", { count: 3 });
 */

export type Messages = { [key: string]: string | Messages };

export interface I18nConfig {
  defaultLocale: string;
  /** Supported locales. Default: the keys of `messages`. */
  locales?: string[];
  messages: Record<string, Messages>;
  /** Currency for `{x, number, currency}`. Default "USD". */
  currency?: string;
  /** Called once per missing key and locale (default: console.warn in development). */
  onMissing?: (key: string, locale: string) => void;
}

export interface Translator {
  (key: string, values?: Record<string, unknown>): string;
  readonly locale: string;
  has(key: string): boolean;
  number(n: number, options?: Intl.NumberFormatOptions): string;
  date(d: Date | number | string, options?: Intl.DateTimeFormatOptions): string;
  relative(value: number, unit: Intl.RelativeTimeFormatUnit): string;
  list(items: string[], type?: "conjunction" | "disjunction"): string;
}

// ---------------------------------------------------------------------------
// Message format
// ---------------------------------------------------------------------------

type Part =
  | string
  | { kind: "arg"; name: string }
  | { kind: "pound" }
  | { kind: "plural"; name: string; offset: number; cases: Record<string, Part[]>; ordinal: boolean }
  | { kind: "select"; name: string; cases: Record<string, Part[]> }
  | { kind: "format"; name: string; type: "number" | "date" | "time"; style: string };

export class MessageFormatError extends Error {}

export function parseMessage(src: string): Part[] {
  let i = 0;
  const parts = (inPlural: boolean, depth: number): Part[] => {
    const out: Part[] = [];
    let text = "";
    const flush = () => {
      if (text) out.push(text);
      text = "";
    };
    while (i < src.length) {
      const c = src[i]!;
      if (c === "'") {
        // ICU quoting: '' is a quote; '{...}' is literal.
        if (src[i + 1] === "'") {
          text += "'";
          i += 2;
          continue;
        }
        if (src[i + 1] === "{" || src[i + 1] === "}" || src[i + 1] === "#") {
          const end = src.indexOf("'", i + 1);
          text += src.slice(i + 1, end === -1 ? src.length : end);
          i = end === -1 ? src.length : end + 1;
          continue;
        }
        text += c;
        i++;
        continue;
      }
      if (c === "}") {
        if (depth === 0) throw new MessageFormatError(`Unexpected } at ${i} in "${src}"`);
        break;
      }
      if (c === "#" && inPlural) {
        flush();
        out.push({ kind: "pound" });
        i++;
        continue;
      }
      if (c === "{") {
        flush();
        i++;
        out.push(argument(depth));
        continue;
      }
      text += c;
      i++;
    }
    flush();
    return out;
  };
  const word = () => {
    while (/\s/.test(src[i] ?? "")) i++;
    const m = /^[^\s,{}]+/.exec(src.slice(i));
    if (!m) throw new MessageFormatError(`Expected a name at ${i} in "${src}"`);
    i += m[0].length;
    while (/\s/.test(src[i] ?? "")) i++;
    return m[0];
  };
  const expect = (ch: string) => {
    while (/\s/.test(src[i] ?? "")) i++;
    if (src[i] !== ch) throw new MessageFormatError(`Expected "${ch}" at ${i} in "${src}"`);
    i++;
  };
  const argument = (depth: number): Part => {
    const name = word();
    if (src[i] === "}") {
      i++;
      return { kind: "arg", name };
    }
    expect(",");
    const type = word();
    if (type === "plural" || type === "selectordinal" || type === "select") {
      expect(",");
      let offset = 0;
      const cases: Record<string, Part[]> = {};
      for (;;) {
        while (/\s/.test(src[i] ?? "")) i++;
        if (src[i] === "}") {
          i++;
          break;
        }
        const sel = word();
        if (sel.startsWith("offset:")) {
          offset = Number(sel.slice(7));
          continue;
        }
        expect("{");
        cases[sel] = parts(type !== "select", depth + 1);
        expect("}");
      }
      if (!cases.other) throw new MessageFormatError(`"${name}" needs an "other" case in "${src}"`);
      return type === "select" ? { kind: "select", name, cases } : { kind: "plural", name, offset, cases, ordinal: type === "selectordinal" };
    }
    if (type === "number" || type === "date" || type === "time") {
      let style = "";
      while (/\s/.test(src[i] ?? "")) i++;
      if (src[i] === ",") {
        i++;
        style = word();
      }
      expect("}");
      return { kind: "format", name, type, style };
    }
    throw new MessageFormatError(`Unknown argument type "${type}" in "${src}"`);
  };
  const result = parts(false, 0);
  if (i < src.length) throw new MessageFormatError(`Unexpected } at ${i} in "${src}"`);
  return result;
}

function formatParts(parts: Part[], values: Record<string, unknown>, locale: string, currency: string, pound: number | null): string {
  let out = "";
  for (const p of parts) {
    if (typeof p === "string") out += p;
    else if (p.kind === "arg") out += values[p.name] === undefined || values[p.name] === null ? `{${p.name}}` : String(values[p.name]);
    else if (p.kind === "pound") out += pound === null ? "#" : new Intl.NumberFormat(locale).format(pound);
    else if (p.kind === "select") {
      const v = String(values[p.name] ?? "other");
      out += formatParts(p.cases[v] ?? p.cases.other!, values, locale, currency, pound);
    } else if (p.kind === "plural") {
      const n = Number(values[p.name] ?? 0);
      const exact = p.cases[`=${n}`];
      const value = n - p.offset;
      const cat = new Intl.PluralRules(locale, { type: p.ordinal ? "ordinal" : "cardinal" }).select(value);
      out += formatParts(exact ?? p.cases[cat] ?? p.cases.other!, values, locale, currency, value);
    } else {
      const v = values[p.name];
      if (v === undefined || v === null) {
        out += `{${p.name}}`;
        continue;
      }
      if (p.type === "number") {
        const opts: Intl.NumberFormatOptions =
          p.style === "percent" ? { style: "percent" } : p.style === "currency" ? { style: "currency", currency } : p.style === "integer" ? { maximumFractionDigits: 0 } : {};
        out += new Intl.NumberFormat(locale, opts).format(Number(v));
      } else {
        const d = v instanceof Date ? v : new Date(v as string | number);
        const style = (["short", "medium", "long", "full"].includes(p.style) ? p.style : "medium") as "short" | "medium" | "long" | "full";
        out += new Intl.DateTimeFormat(locale, p.type === "date" ? { dateStyle: style } : { timeStyle: style }).format(d);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Locales
// ---------------------------------------------------------------------------

/** "zh-Hant-TW" -> ["zh-Hant-TW", "zh-Hant", "zh"] */
export function localeChain(locale: string): string[] {
  const parts = locale.split("-");
  const out: string[] = [];
  for (let n = parts.length; n > 0; n--) out.push(parts.slice(0, n).join("-"));
  return out;
}

/** Picks the best supported locale for a list of preferences (e.g. from Accept-Language). */
export function negotiate(preferred: string[], supported: string[], fallback: string): string {
  const lower = new Map(supported.map((s) => [s.toLowerCase(), s]));
  for (const pref of preferred) {
    for (const candidate of localeChain(pref.trim())) {
      const hit = lower.get(candidate.toLowerCase());
      if (hit) return hit;
    }
    // "zh" request matches "zh-TW" support.
    const prefix = pref.split("-")[0]!.toLowerCase();
    const partial = supported.find((s) => s.toLowerCase().split("-")[0] === prefix);
    if (partial) return partial;
  }
  return fallback;
}

/** Parses an Accept-Language header into locales by preference. */
export function parseAcceptLanguage(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      return { tag: tag!.trim(), q: q ? Number(q.slice(2)) : 1 };
    })
    .filter((x) => x.tag && x.tag !== "*" && x.q > 0)
    .sort((a, b) => b.q - a.q)
    .map((x) => x.tag);
}

function flatten(messages: Messages, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(messages)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out[key] = v;
    else flatten(v, key, out);
  }
  return out;
}

export interface I18n {
  readonly defaultLocale: string;
  readonly locales: string[];
  translator(locale: string): Translator;
  t(locale: string, key: string, values?: Record<string, unknown>): string;
  /** Best supported locale for a list of preferences. */
  negotiate(preferred: string[]): string;
  /** The flattened messages of one locale (with fallbacks applied), e.g. to send to the browser. */
  messages(locale: string): Record<string, string>;
}

export function createI18n(config: I18nConfig): I18n {
  const locales = config.locales ?? Object.keys(config.messages);
  if (!locales.includes(config.defaultLocale)) locales.unshift(config.defaultLocale);
  const flat = new Map(Object.entries(config.messages).map(([l, m]) => [l, flatten(m)]));
  const compiled = new Map<string, Part[]>();
  const warned = new Set<string>();
  const onMissing =
    config.onMissing ??
    ((key: string, locale: string) => {
      if (typeof console !== "undefined") console.warn(`[plinth] i18n: missing "${key}" for ${locale}`);
    });
  const chainFor = (locale: string) => {
    const chain = [...localeChain(locale), ...localeChain(config.defaultLocale)];
    return [...new Set(chain)].filter((l) => flat.has(l));
  };

  const lookup = (locale: string, key: string): { source: string; locale: string } | null => {
    for (const l of chainFor(locale)) {
      const s = flat.get(l)![key];
      if (s !== undefined) return { source: s, locale: l };
    }
    return null;
  };

  const t = (locale: string, key: string, values: Record<string, unknown> = {}) => {
    const hit = lookup(locale, key);
    if (!hit) {
      if (!warned.has(`${locale}\0${key}`)) {
        warned.add(`${locale}\0${key}`);
        onMissing(key, locale);
      }
      return key;
    }
    const cacheKey = `${hit.locale}\0${key}`;
    let parts = compiled.get(cacheKey);
    if (!parts) {
      parts = parseMessage(hit.source);
      compiled.set(cacheKey, parts);
    }
    return formatParts(parts, values, locale, config.currency ?? "USD", null);
  };

  return {
    defaultLocale: config.defaultLocale,
    locales,
    t,
    negotiate: (preferred) => negotiate(preferred, locales, config.defaultLocale),
    translator(locale) {
      const fn = ((key: string, values?: Record<string, unknown>) => t(locale, key, values)) as Translator;
      Object.defineProperty(fn, "locale", { value: locale });
      return Object.assign(fn, {
        has: (key: string) => lookup(locale, key) !== null,
        number: (n: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options).format(n),
        date: (d: Date | number | string, options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }) =>
          new Intl.DateTimeFormat(locale, options).format(d instanceof Date ? d : new Date(d)),
        relative: (value: number, unit: Intl.RelativeTimeFormatUnit) => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(value, unit),
        list: (items: string[], type: "conjunction" | "disjunction" = "conjunction") => new Intl.ListFormat(locale, { type }).format(items),
      });
    },
    messages(locale) {
      const out: Record<string, string> = {};
      for (const l of chainFor(locale).reverse()) Object.assign(out, flat.get(l));
      return out;
    },
  };
}

/**
 * Browser helper: loads the messages the server serves at /__plinth/i18n/:locale
 * (the request's own locale when none is given) and returns a ready translator.
 */
export async function loadI18n(options: { locale?: string; path?: string; fetch?: typeof fetch } = {}): Promise<Translator & { i18n: I18n }> {
  const path = (options.path ?? "/__plinth/i18n").replace(/\/$/, "");
  const res = await (options.fetch ?? fetch)(`${path}/${options.locale ? encodeURIComponent(options.locale) : ""}`, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Could not load messages (${res.status})`);
  const body = (await res.json()) as { locale: string; locales: string[]; defaultLocale: string; messages: Record<string, string> };
  const i = createI18n({ defaultLocale: body.locale, locales: body.locales, messages: { [body.locale]: body.messages } });
  return Object.assign(i.translator(body.locale), { i18n: i });
}
