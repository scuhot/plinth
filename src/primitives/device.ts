import { kv } from "./kv.js";

/**
 * Device: state that belongs to one browser rather than to a user account: theme,
 * dismissed banners, onboarding progress, a cart before sign-in, the visitor's
 * locale and timezone. The browser reads and writes it with plinthjs/device/client
 * (local first, synced in the background), and server code reads the same state
 * for the request it is handling, so a server-rendered page already knows it.
 *
 * The browser is identified by a random id in an HttpOnly cookie; the state lives
 * in KV and expires after a year without visits.
 *
 *   const d = await device.read(request);   // { id, state } or null
 *   if (d?.state.theme === "dark") ...
 */

export const DEVICE_COOKIE = "plinth_device";
const TTL = 60 * 60 * 24 * 365;
const MAX_BYTES = 16_384;
const ID_RE = /^[A-Za-z0-9_-]{22,64}$/;

export interface DeviceState {
  [key: string]: unknown;
}

export interface DeviceConfig {
  /** Route prefix. Default "/__plinth/device". */
  path?: string;
  /** Maximum JSON size of one device's state. Default 16 KB. */
  maxBytes?: number;
}

let config: DeviceConfig | null = null;

export function setDeviceConfig(next: DeviceConfig | boolean | undefined): void {
  config = next === true ? {} : next ? next : null;
}

function readId(request: Request): string | null {
  const m = new RegExp(`(?:^|;\\s*)${DEVICE_COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "");
  const id = m ? decodeURIComponent(m[1]!) : null;
  return id && ID_RE.test(id) ? id : null;
}

const newId = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

const key = (id: string) => `_plinth_device:${id}`;

function cookie(id: string, secure: boolean): string {
  return `${DEVICE_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TTL}${secure ? "; Secure" : ""}`;
}

/** Merges a patch: keys set to null are removed. */
export function applyPatch(state: DeviceState, patch: Record<string, unknown>): DeviceState {
  const next: DeviceState = { ...state };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === null || v === undefined) delete next[k];
    else next[k] = v;
  }
  return next;
}

export const device = {
  /** The device and its state for this request, or null for a browser seen for the first time. */
  async read(request: Request): Promise<{ id: string; state: DeviceState } | null> {
    const id = readId(request);
    if (!id) return null;
    return { id, state: (await kv.get<DeviceState>(key(id))) ?? {} };
  },

  /** One value of this request's device state. */
  async get<T = unknown>(request: Request, name: string): Promise<T | undefined> {
    return (await device.read(request))?.state[name] as T | undefined;
  },

  /**
   * Updates the state for this request's device (creating the device when needed).
   * Returns the new state and, for a new device, the Set-Cookie header to send.
   */
  async update(request: Request, patch: Record<string, unknown>): Promise<{ id: string; state: DeviceState; setCookie: string | null }> {
    const existing = readId(request);
    const id = existing ?? newId();
    const current = existing ? ((await kv.get<DeviceState>(key(id))) ?? {}) : {};
    const state = applyPatch(current, patch);
    if (JSON.stringify(state).length > (config?.maxBytes ?? MAX_BYTES)) throw new RangeError("Device state is too large");
    await kv.set(key(id), state, { ttl: TTL });
    return { id, state, setCookie: existing ? null : cookie(id, new URL(request.url).protocol === "https:") };
  },

  /** Forgets this request's device. Returns a Set-Cookie header that clears the cookie. */
  async clear(request: Request): Promise<string> {
    const id = readId(request);
    if (id) await kv.delete(key(id));
    return `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  },
};

/** GET / PATCH / DELETE {path}: the browser's view of its own device state. */
export async function handleDeviceRoute(request: Request): Promise<Response | null> {
  if (!config) return null;
  const path = (config.path ?? "/__plinth/device").replace(/\/$/, "");
  const url = new URL(request.url);
  if (url.pathname !== path) return null;
  const origin = request.headers.get("origin");
  if (request.method !== "GET" && origin && origin !== url.origin) return Response.json({ error: "cross_site" }, { status: 403 });
  const headers = { "cache-control": "no-store" };
  if (request.method === "GET") {
    const d = await device.read(request);
    return Response.json({ state: d?.state ?? {} }, { headers });
  }
  if (request.method === "PATCH") {
    const patch = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return Response.json({ error: "invalid_json" }, { status: 400 });
    try {
      const r = await device.update(request, patch);
      return Response.json({ state: r.state }, { headers: { ...headers, ...(r.setCookie ? { "set-cookie": r.setCookie } : {}) } });
    } catch (err) {
      if (err instanceof RangeError) return Response.json({ error: err.message }, { status: 413 });
      throw err;
    }
  }
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { ...headers, "set-cookie": await device.clear(request) } });
  }
  return Response.json({ error: "method_not_allowed" }, { status: 405 });
}
