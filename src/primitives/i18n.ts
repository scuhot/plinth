import { createI18n, parseAcceptLanguage, type I18n, type I18nConfig, type Translator } from "../i18n.js";
import { log } from "./log.js";

/**
 * Server side of i18n: picks the locale for a request (?lang=, the plinth_locale
 * cookie, then Accept-Language), gives route code a translator, and serves each
 * locale's messages to the browser at GET /__plinth/i18n/:locale.
 *
 *   defineServer({ i18n: { defaultLocale: "en", messages: { en, "zh-TW": zhTW } } })
 *   const t = i18n.from(request);
 *   return { title: t("home.title"), items: t("cart.items", { count: 3 }) };
 */

export const LOCALE_COOKIE = "plinth_locale";

export interface ServerI18nConfig extends I18nConfig {
  /** Route prefix for client message bundles. Default "/__plinth/i18n". */
  path?: string;
}

let instance: I18n | null = null;
let cfg: ServerI18nConfig | null = null;

export function setI18nConfig(next: ServerI18nConfig | undefined): void {
  if (next === cfg) return;
  cfg = next ?? null;
  instance = next ? createI18n({ onMissing: (key, locale) => log.warn("i18n: missing message", { key, locale }), ...next }) : null;
}

function need(): I18n {
  if (!instance) throw new Error("[plinth] i18n is not configured: add `i18n: { defaultLocale, messages }` to defineServer().");
  return instance;
}

export const i18n = {
  /** The best locale for a request. */
  locale(request: Request): string {
    const i = need();
    const url = new URL(request.url);
    const explicit = url.searchParams.get("lang");
    const cookie = new RegExp(`(?:^|;\\s*)${LOCALE_COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
    const prefs = [
      ...(explicit ? [explicit] : []),
      ...(cookie ? [decodeURIComponent(cookie)] : []),
      ...parseAcceptLanguage(request.headers.get("accept-language")),
    ];
    return i.negotiate(prefs);
  },
  /** A translator for the request's locale. */
  from(request: Request): Translator {
    return need().translator(i18n.locale(request));
  },
  /** A translator for a locale (background jobs, emails). */
  for(locale: string): Translator {
    return need().translator(need().negotiate([locale]));
  },
  t(locale: string, key: string, values?: Record<string, unknown>): string {
    return need().t(locale, key, values);
  },
  get locales(): string[] {
    return need().locales;
  },
  /** Set-Cookie value that remembers a chosen locale. */
  cookie(locale: string): string {
    return `${LOCALE_COOKIE}=${encodeURIComponent(need().negotiate([locale]))}; Path=/; SameSite=Lax; Max-Age=31536000`;
  },
};

/** GET {path}/:locale -> { locale, messages } for the browser. */
export function handleI18nRoute(request: Request): Response | null {
  if (!cfg || !instance) return null;
  const prefix = (cfg.path ?? "/__plinth/i18n").replace(/\/$/, "");
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/") && url.pathname !== prefix) return null;
  if (request.method !== "GET") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const requested = decodeURIComponent(url.pathname.slice(prefix.length + 1));
  const locale = requested ? instance.negotiate([requested]) : i18n.locale(request);
  return Response.json(
    { locale, locales: instance.locales, defaultLocale: instance.defaultLocale, messages: instance.messages(locale) },
    { headers: { "cache-control": "public, max-age=300", vary: "accept-language, cookie" } },
  );
}
