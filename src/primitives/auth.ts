import { db, registerInternalMigration } from "./db.js";

registerInternalMigration({
  name: "_plinth_002_auth",
  sql: `CREATE TABLE IF NOT EXISTS _plinth_users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS _plinth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS _plinth_sessions_user ON _plinth_sessions (user_id)`,
});

export interface User {
  id: string;
  email: string;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface Session {
  token: string;
  user: User;
  expiresAt: number;
}

export class AuthError extends Error {
  constructor(
    readonly code: "invalid_credentials" | "email_taken" | "invalid_input" | "unauthorized",
    message: string,
  ) {
    super(message);
  }
}

export const SESSION_COOKIE = "plinth_session";
const SESSION_TTL = 60 * 60 * 24 * 30; // 30 days
// Cloudflare Workers cap PBKDF2 at 100k iterations; use the same value everywhere so hashes are portable.
const PBKDF2_ITERATIONS = 100_000;

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

async function sha256(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text))));
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2-sha256" || !iter || !salt || !hash) return false;
  const actual = await pbkdf2(password, fromB64url(salt), Number(iter));
  return timingSafeEqual(actual, fromB64url(hash));
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    data: JSON.parse(String(row.data ?? "{}")),
    createdAt: String(row.created_at),
  };
}

function normalizeEmail(email: string): string {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new AuthError("invalid_input", "A valid email is required");
  return e;
}

async function createSession(userId: string): Promise<{ token: string; expiresAt: number }> {
  const token = b64url(randomBytes(32));
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL;
  await db.run("INSERT INTO _plinth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", [
    await sha256(token),
    userId,
    expiresAt,
    new Date().toISOString(),
  ]);
  return { token, expiresAt };
}

function readToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim() || null;
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return decodeURIComponent(v.join("="));
  }
  return null;
}

/**
 * Email + password authentication with database-backed sessions. Sessions are sent
 * as an HttpOnly cookie for browsers or as a Bearer token for agents and scripts.
 */
export const auth = {
  async signUp(input: { email: string; password: string; data?: Record<string, unknown> }): Promise<Session> {
    const email = normalizeEmail(input.email);
    if (!input.password || input.password.length < 8) {
      throw new AuthError("invalid_input", "Password must be at least 8 characters");
    }
    if (await db.first("SELECT id FROM _plinth_users WHERE email = ?", [email])) {
      throw new AuthError("email_taken", "An account with this email already exists");
    }
    const user: User = { id: crypto.randomUUID(), email, data: input.data ?? {}, createdAt: new Date().toISOString() };
    await db.run("INSERT INTO _plinth_users (id, email, password_hash, data, created_at) VALUES (?, ?, ?, ?, ?)", [
      user.id,
      email,
      await hashPassword(input.password),
      JSON.stringify(user.data),
      user.createdAt,
    ]);
    const s = await createSession(user.id);
    return { ...s, user };
  },

  async signIn(input: { email: string; password: string }): Promise<Session> {
    const email = normalizeEmail(input.email);
    const row = await db.first("SELECT * FROM _plinth_users WHERE email = ?", [email]);
    if (!row || !(await verifyPassword(input.password ?? "", String(row.password_hash)))) {
      throw new AuthError("invalid_credentials", "Email or password is incorrect");
    }
    const s = await createSession(String(row.id));
    return { ...s, user: rowToUser(row) };
  },

  /** Returns the signed-in user for a request (cookie or Bearer token), or null. */
  async getUser(request: Request): Promise<User | null> {
    const token = readToken(request);
    if (!token) return null;
    const row = await db.first(
      `SELECT u.* FROM _plinth_sessions s JOIN _plinth_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
      [await sha256(token), Math.floor(Date.now() / 1000)],
    );
    return row ? rowToUser(row) : null;
  },

  /** Like getUser, but throws AuthError("unauthorized"), which the router turns into a 401. */
  async requireUser(request: Request): Promise<User> {
    const user = await auth.getUser(request);
    if (!user) throw new AuthError("unauthorized", "Sign in required");
    return user;
  },

  async signOut(request: Request): Promise<void> {
    const token = readToken(request);
    if (token) await db.run("DELETE FROM _plinth_sessions WHERE token_hash = ?", [await sha256(token)]);
  },

  async updateUser(id: string, data: Record<string, unknown>): Promise<void> {
    await db.run("UPDATE _plinth_users SET data = ? WHERE id = ?", [JSON.stringify(data), id]);
  },

  /** Starts a session for an existing user (e.g. after an external sign-in such as Forge). */
  async createSession(userId: string): Promise<Session> {
    const row = await db.first("SELECT * FROM _plinth_users WHERE id = ?", [userId]);
    if (!row) throw new AuthError("invalid_input", "Unknown user");
    const s = await createSession(userId);
    return { ...s, user: rowToUser(row) };
  },

  async getUserById(id: string): Promise<User | null> {
    const row = await db.first("SELECT * FROM _plinth_users WHERE id = ?", [id]);
    return row ? rowToUser(row) : null;
  },

  /** Set-Cookie header value for a session (or a clearing cookie when session is null). */
  cookie(session: Pick<Session, "token" | "expiresAt"> | null, options: { secure?: boolean } = {}): string {
    const secure = options.secure === false ? "" : "; Secure";
    if (!session) return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
    const maxAge = Math.max(0, session.expiresAt - Math.floor(Date.now() / 1000));
    return `${SESSION_COOKIE}=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  },
};

/**
 * Finds the user with this email or creates one without a password (it can only
 * sign in through the external provider until a password is set). Internal: used
 * by Forge sign-in.
 */
export async function findOrCreateExternalUser(email: string, data: Record<string, unknown>): Promise<{ user: User; created: boolean }> {
  const e = normalizeEmail(email);
  const row = await db.first("SELECT * FROM _plinth_users WHERE email = ?", [e]);
  if (row) return { user: rowToUser(row), created: false };
  const user: User = { id: crypto.randomUUID(), email: e, data, createdAt: new Date().toISOString() };
  // "!" never verifies, so password sign-in is impossible for this account.
  await db.run("INSERT INTO _plinth_users (id, email, password_hash, data, created_at) VALUES (?, ?, ?, ?, ?)", [
    user.id,
    e,
    "!",
    JSON.stringify(data),
    user.createdAt,
  ]);
  return { user, created: true };
}
