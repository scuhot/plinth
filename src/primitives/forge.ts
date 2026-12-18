import { getPlatform } from "../runtime/platform.js";
import { db, sql, registerInternalMigration } from "./db.js";
import { kv } from "./kv.js";
import { auth, findOrCreateExternalUser, type User } from "./auth.js";
import { log } from "./log.js";

/**
 * Forge: Git forge identity. "Sign in with GitHub / GitLab / Gitea / Forgejo /
 * Bitbucket", linked to Plinth Auth users, plus authenticated API access to the
 * forge on the user's behalf (tokens are stored encrypted with PLINTH_SECRET).
 *
 *   defineServer({ forge: { providers: { github: {}, gitlab: {} } } })
 *
 *   <a href="/__plinth/forge/github/start?redirect=/app">Sign in with GitHub</a>
 *
 *   const gh = await forge.client(user.id, "github");
 *   const repos = await gh.json("/user/repos");
 */

registerInternalMigration({
  name: "_plinth_007_forge",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_forge_accounts (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    login TEXT NOT NULL,
    name TEXT,
    email TEXT,
    avatar_url TEXT,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at INTEGER,
    scopes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (provider, account_id)
  );
  CREATE INDEX IF NOT EXISTS _plinth_forge_accounts_user ON _plinth_forge_accounts (user_id)`,
});

export type ForgeKind = "github" | "gitlab" | "gitea" | "bitbucket";

export interface ForgeProviderConfig {
  /** Which forge API this provider speaks. Default: the provider's key when it is a known kind. */
  kind?: ForgeKind;
  /** Web base URL, for self-hosted instances (GitHub Enterprise, GitLab, Gitea, Forgejo, Codeberg ...). */
  baseUrl?: string;
  /** API base URL when it is not derived from baseUrl. */
  apiUrl?: string;
  /** Env var names for the OAuth app credentials. Default <KEY>_CLIENT_ID / <KEY>_CLIENT_SECRET. */
  clientIdEnv?: string;
  clientSecretEnv?: string;
  scopes?: string[];
}

export interface ForgeConfig {
  providers: Record<string, ForgeProviderConfig>;
  /** Route prefix. Default "/__plinth/forge". */
  path?: string;
  /** Where to send the user after signing in when no ?redirect= is given. Default "/". */
  redirectTo?: string;
  /** Public origin used for OAuth callback URLs. Default: the request's origin. */
  publicUrl?: string;
}

export interface ForgeAccount {
  provider: string;
  accountId: string;
  userId: string;
  login: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  scopes: string[];
}

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface Profile {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** A verified email, or null. */
  email: string | null;
}

interface Kind {
  authorizeUrl(base: string): string;
  tokenUrl(base: string): string;
  api(base: string): string;
  defaultScopes: string[];
  scopeSeparator: string;
  basicAuthToken?: boolean;
  profile(api: (path: string) => Promise<any>): Promise<Profile>;
  defaultBase: string;
}

const KINDS: Record<ForgeKind, Kind> = {
  github: {
    defaultBase: "https://github.com",
    authorizeUrl: (b) => `${b}/login/oauth/authorize`,
    tokenUrl: (b) => `${b}/login/oauth/access_token`,
    api: (b) => (b === "https://github.com" ? "https://api.github.com" : `${b}/api/v3`),
    defaultScopes: ["read:user", "user:email"],
    scopeSeparator: " ",
    async profile(api) {
      const u = await api("/user");
      let email: string | null = null;
      try {
        const emails = (await api("/user/emails")) as Array<{ email: string; primary: boolean; verified: boolean }>;
        email = emails.find((e) => e.primary && e.verified)?.email ?? emails.find((e) => e.verified)?.email ?? null;
      } catch {
        /* scope not granted */
      }
      return { id: String(u.id), login: u.login, name: u.name ?? null, avatarUrl: u.avatar_url ?? null, email };
    },
  },
  gitlab: {
    defaultBase: "https://gitlab.com",
    authorizeUrl: (b) => `${b}/oauth/authorize`,
    tokenUrl: (b) => `${b}/oauth/token`,
    api: (b) => `${b}/api/v4`,
    defaultScopes: ["read_user"],
    scopeSeparator: " ",
    async profile(api) {
      const u = await api("/user");
      return {
        id: String(u.id),
        login: u.username,
        name: u.name ?? null,
        avatarUrl: u.avatar_url ?? null,
        email: u.confirmed_at && u.email ? u.email : null,
      };
    },
  },
  gitea: {
    defaultBase: "https://codeberg.org",
    authorizeUrl: (b) => `${b}/login/oauth/authorize`,
    tokenUrl: (b) => `${b}/login/oauth/access_token`,
    api: (b) => `${b}/api/v1`,
    defaultScopes: ["read:user"],
    scopeSeparator: " ",
    async profile(api) {
      const u = await api("/user");
      let email: string | null = null;
      try {
        const emails = (await api("/user/emails")) as Array<{ email: string; verified: boolean; primary: boolean }>;
        email = emails.find((e) => e.primary && e.verified)?.email ?? emails.find((e) => e.verified)?.email ?? null;
      } catch {
        /* scope not granted */
      }
      return { id: String(u.id), login: u.login, name: u.full_name || null, avatarUrl: u.avatar_url ?? null, email };
    },
  },
  bitbucket: {
    defaultBase: "https://bitbucket.org",
    authorizeUrl: (b) => `${b}/site/oauth2/authorize`,
    tokenUrl: (b) => `${b}/site/oauth2/access_token`,
    api: (b) => (b === "https://bitbucket.org" ? "https://api.bitbucket.org/2.0" : `${b}/2.0`),
    defaultScopes: ["account", "email"],
    scopeSeparator: " ",
    basicAuthToken: true,
    async profile(api) {
      const u = await api("/user");
      let email: string | null = null;
      try {
        const emails = (await api("/user/emails")) as { values: Array<{ email: string; is_primary: boolean; is_confirmed: boolean }> };
        email = emails.values.find((e) => e.is_primary && e.is_confirmed)?.email ?? null;
      } catch {
        /* scope not granted */
      }
      return { id: String(u.uuid ?? u.account_id), login: u.username ?? u.nickname, name: u.display_name ?? null, avatarUrl: u.links?.avatar?.href ?? null, email };
    },
  },
};

// ---------------------------------------------------------------------------
// Token encryption (AES-GCM, key derived from PLINTH_SECRET)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const keyCache = new Map<string, Promise<CryptoKey>>();

function secretKey(): Promise<CryptoKey> {
  const secret = getPlatform().env.PLINTH_SECRET;
  if (!secret || secret.length < 16) throw new ForgeError("Forge needs PLINTH_SECRET (at least 16 characters) to encrypt tokens", 500);
  let key = keyCache.get(secret);
  if (!key) {
    key = (async () => {
      const material = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("plinth-forge"), info: enc.encode("token-encryption") },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    keyCache.set(secret, key);
  }
  return key;
}

export async function encryptSecret(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await secretKey(), enc.encode(plain)));
  return `v1.${b64(iv)}.${b64(data)}`;
}

export async function decryptSecret(sealed: string): Promise<string> {
  const [v, iv, data] = sealed.split(".");
  if (v !== "v1" || !iv || !data) throw new ForgeError("Unreadable stored token", 500);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) as BufferSource }, await secretKey(), unb64(data) as BufferSource);
  return new TextDecoder().decode(plain);
}

// ---------------------------------------------------------------------------

let config: ForgeConfig | null = null;
let fetchImpl: typeof fetch = (...a) => fetch(...a);

export function setForgeConfig(next: ForgeConfig | undefined): void {
  config = next ?? null;
}

/** Test hook. */
export function setForgeFetch(f: typeof fetch): void {
  fetchImpl = f;
}

function provider(name: string) {
  const p = config?.providers[name];
  if (!p) throw new ForgeError(`Unknown forge provider "${name}"`, 404);
  const kindName = (p.kind ?? name) as ForgeKind;
  const kind = KINDS[kindName];
  if (!kind) throw new ForgeError(`Provider "${name}" needs a kind (github, gitlab, gitea or bitbucket)`, 500);
  const base = (p.baseUrl ?? kind.defaultBase).replace(/\/$/, "");
  const env = getPlatform().env;
  const idVar = p.clientIdEnv ?? `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_CLIENT_ID`;
  const secretVar = p.clientSecretEnv ?? `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_CLIENT_SECRET`;
  return {
    name,
    kind,
    base,
    api: (p.apiUrl ?? kind.api(base)).replace(/\/$/, ""),
    scopes: p.scopes ?? kind.defaultScopes,
    clientId: () => env[idVar] ?? (() => { throw new ForgeError(`Set ${idVar}`, 500); })(),
    clientSecret: () => env[secretVar] ?? (() => { throw new ForgeError(`Set ${secretVar}`, 500); })(),
  };
}

type Provider = ReturnType<typeof provider>;

interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function tokenRequest(p: Provider, params: Record<string, string>): Promise<TokenSet> {
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  if (p.kind.basicAuthToken) headers.authorization = `Basic ${btoa(`${p.clientId()}:${p.clientSecret()}`)}`;
  else {
    body.set("client_id", p.clientId());
    body.set("client_secret", p.clientSecret());
  }
  const res = await fetchImpl(p.kind.tokenUrl(p.base), { method: "POST", headers, body });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = Object.fromEntries(new URLSearchParams(text));
  }
  if (!res.ok || !json.access_token) throw new ForgeError(`Token exchange failed: ${json.error_description ?? json.error ?? res.status}`, 502);
  return json as TokenSet;
}

/** Resolves an API path; absolute URLs must point at this forge's API (tokens never go elsewhere). */
function apiUrl(p: Provider, path: string): string {
  if (!/^https?:\/\//.test(path)) return p.api + (path.startsWith("/") ? path : "/" + path);
  if (path === p.api || path.startsWith(p.api + "/")) return path;
  throw new ForgeError(`Refusing to send ${p.name} credentials to ${new URL(path).host}`, 400);
}

function apiCaller(p: Provider, token: string) {
  return async (path: string, init: RequestInit = {}) => {
    const res = await fetchImpl(apiUrl(p, path), {
      ...init,
      headers: { accept: "application/json", "user-agent": "plinth", authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
    });
    if (!res.ok) throw new ForgeError(`${p.name} API ${path} failed: ${res.status}`, res.status);
    return res.json();
  };
}

const rowToAccount = (r: any): ForgeAccount => ({
  provider: r.provider,
  accountId: r.account_id,
  userId: r.user_id,
  login: r.login,
  name: r.name ?? null,
  email: r.email ?? null,
  avatarUrl: r.avatar_url ?? null,
  scopes: r.scopes ? String(r.scopes).split(/[\s,]+/).filter(Boolean) : [],
});

function safeRedirect(target: string | null | undefined, fallback: string): string {
  if (!target || !target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\")) return fallback;
  return target;
}

const randomState = () => b64(crypto.getRandomValues(new Uint8Array(24))).replace(/[+/=]/g, "");

async function codeChallenge(verifier: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)));
  return b64(hash).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Handles {path}/:provider/start and {path}/:provider/callback. Null when the path does not match. */
export async function handleForgeRoute(request: Request): Promise<Response | null> {
  if (!config) return null;
  const prefix = (config.path ?? "/__plinth/forge").replace(/\/$/, "");
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/")) return null;
  const [name, step] = url.pathname.slice(prefix.length + 1).split("/");
  if (!name || (step !== "start" && step !== "callback")) return null;
  const origin = (config.publicUrl ?? url.origin).replace(/\/$/, "");
  const callbackUrl = `${origin}${prefix}/${name}/callback`;
  const fallback = config.redirectTo ?? "/";
  try {
    const p = provider(name);
    if (step === "start") {
      const state = randomState();
      const verifier = randomState() + randomState();
      const current = await auth.getUser(request);
      await kv.set(
        `_plinth_forge_state:${state}`,
        { provider: name, redirect: safeRedirect(url.searchParams.get("redirect"), fallback), linkUserId: current?.id ?? null, verifier },
        { ttl: 600 },
      );
      const authorize = new URL(p.kind.authorizeUrl(p.base));
      authorize.searchParams.set("client_id", p.clientId());
      authorize.searchParams.set("redirect_uri", callbackUrl);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("scope", p.scopes.join(p.kind.scopeSeparator));
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("code_challenge", await codeChallenge(verifier));
      authorize.searchParams.set("code_challenge_method", "S256");
      return Response.redirect(authorize.href, 302);
    }

    // callback
    const state = url.searchParams.get("state") ?? "";
    const saved = await kv.get<{ provider: string; redirect: string; linkUserId: string | null; verifier: string }>(`_plinth_forge_state:${state}`);
    if (!saved || saved.provider !== name) throw new ForgeError("Sign-in expired or was not started here. Please try again.");
    await kv.delete(`_plinth_forge_state:${state}`);
    if (url.searchParams.get("error")) throw new ForgeError(`${name}: ${url.searchParams.get("error_description") ?? url.searchParams.get("error")}`);
    const code = url.searchParams.get("code");
    if (!code) throw new ForgeError("Missing authorization code");
    const tokens = await tokenRequest(p, {
      grant_type: "authorization_code",
      code,
      redirect_uri: callbackUrl,
      code_verifier: saved.verifier,
    });
    const profile = await p.kind.profile(apiCaller(p, tokens.access_token));
    const user = await linkAccount(p, profile, tokens, saved.linkUserId);
    const session = await auth.createSession(user.id);
    return new Response(null, {
      status: 302,
      headers: { location: saved.redirect, "set-cookie": auth.cookie(session, { secure: url.protocol === "https:" }) },
    });
  } catch (err) {
    const status = err instanceof ForgeError ? err.status : 500;
    log.warn("forge sign-in failed", { provider: name, error: err });
    return Response.json({ error: "forge_sign_in_failed", message: err instanceof ForgeError ? err.message : "Sign-in failed" }, { status });
  }
}

async function linkAccount(p: Provider, profile: Profile, tokens: TokenSet, linkUserId: string | null): Promise<User> {
  const now = new Date().toISOString();
  const existing = await db.first<{ user_id: string }>(
    sql`SELECT user_id FROM _plinth_forge_accounts WHERE provider = ${p.name} AND account_id = ${profile.id}`,
  );
  let userId: string;
  if (existing) {
    if (linkUserId && linkUserId !== existing.user_id) throw new ForgeError(`This ${p.name} account is already linked to another user`, 409);
    userId = existing.user_id;
  } else if (linkUserId) {
    userId = linkUserId;
  } else {
    // Link by verified email; otherwise create a user with a placeholder address.
    const email = profile.email ?? `${p.name}-${profile.id.replace(/[^A-Za-z0-9_-]/g, "")}@forge.invalid`;
    userId = (await findOrCreateExternalUser(email, { name: profile.name ?? profile.login })).user.id;
  }
  const access = await encryptSecret(tokens.access_token);
  const refresh = tokens.refresh_token ? await encryptSecret(tokens.refresh_token) : null;
  const expiresAt = tokens.expires_in ? Math.floor(Date.now() / 1000) + Number(tokens.expires_in) : null;
  await db.run(sql`INSERT INTO _plinth_forge_accounts
      (provider, account_id, user_id, login, name, email, avatar_url, access_token, refresh_token, expires_at, scopes, created_at, updated_at)
    VALUES (${p.name}, ${profile.id}, ${userId}, ${profile.login}, ${profile.name}, ${profile.email}, ${profile.avatarUrl},
            ${access}, ${refresh}, ${expiresAt}, ${tokens.scope ?? p.scopes.join(" ")}, ${now}, ${now})
    ON CONFLICT(provider, account_id) DO UPDATE SET login = excluded.login, name = excluded.name, email = excluded.email,
      avatar_url = excluded.avatar_url, access_token = excluded.access_token,
      refresh_token = COALESCE(excluded.refresh_token, _plinth_forge_accounts.refresh_token),
      expires_at = excluded.expires_at, scopes = excluded.scopes, updated_at = excluded.updated_at`);
  const user = await auth.getUserById(userId);
  if (!user) throw new ForgeError("Linked user no longer exists", 500);
  return user;
}

export interface ForgeClient {
  account: ForgeAccount;
  /** Authenticated fetch against the forge API (paths are relative to the API base). */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  json<T = any>(path: string, init?: RequestInit): Promise<T>;
}

export const forge = {
  /** URL that starts sign-in (or linking, when the user is already signed in). */
  signInUrl(provider: string, redirect?: string): string {
    const prefix = (config?.path ?? "/__plinth/forge").replace(/\/$/, "");
    return `${prefix}/${encodeURIComponent(provider)}/start${redirect ? `?redirect=${encodeURIComponent(redirect)}` : ""}`;
  },

  async accounts(userId: string): Promise<ForgeAccount[]> {
    const rows = await db.query(sql`SELECT * FROM _plinth_forge_accounts WHERE user_id = ${userId} ORDER BY provider`);
    return rows.map(rowToAccount);
  },

  async unlink(userId: string, providerName: string): Promise<boolean> {
    const r = await db.run(sql`DELETE FROM _plinth_forge_accounts WHERE user_id = ${userId} AND provider = ${providerName}`);
    return r.changes > 0;
  },

  /** API client acting as the user's linked account. Refreshes expired tokens when the forge issued a refresh token. */
  async client(userId: string, providerName: string): Promise<ForgeClient> {
    const p = provider(providerName);
    const row = await db.first<any>(sql`SELECT * FROM _plinth_forge_accounts WHERE user_id = ${userId} AND provider = ${providerName}`);
    if (!row) throw new ForgeError(`No ${providerName} account is linked to this user`, 404);
    let token = await decryptSecret(row.access_token);
    if (row.expires_at && Number(row.expires_at) < Math.floor(Date.now() / 1000) + 60 && row.refresh_token) {
      const refreshed = await tokenRequest(p, { grant_type: "refresh_token", refresh_token: await decryptSecret(row.refresh_token) });
      token = refreshed.access_token;
      const expiresAt = refreshed.expires_in ? Math.floor(Date.now() / 1000) + Number(refreshed.expires_in) : null;
      await db.run(sql`UPDATE _plinth_forge_accounts SET access_token = ${await encryptSecret(token)},
          refresh_token = ${refreshed.refresh_token ? await encryptSecret(refreshed.refresh_token) : row.refresh_token},
          expires_at = ${expiresAt}, updated_at = ${new Date().toISOString()}
        WHERE provider = ${providerName} AND account_id = ${row.account_id}`);
    }
    const doFetch = (path: string, init: RequestInit = {}) =>
      fetchImpl(apiUrl(p, path), {
        ...init,
        headers: { accept: "application/json", "user-agent": "plinth", authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
      });
    return {
      account: rowToAccount(row),
      fetch: doFetch,
      async json(path, init) {
        const res = await doFetch(path, init);
        if (!res.ok) throw new ForgeError(`${providerName} API ${path} failed: ${res.status}`, res.status);
        return res.json();
      },
    };
  },
};
