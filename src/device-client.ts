/**
 * Browser side of Device: per-browser state that is readable synchronously (from a
 * local copy) and kept in sync with the server, so server code sees the same values.
 *
 *   import { createDevice } from "plinthjs/device/client";
 *   const device = createDevice();
 *   device.set("theme", "dark");
 *   device.get("theme");                 // "dark", immediately
 *   device.subscribe((state) => render(state));
 */

export interface DeviceClientOptions {
  /** Default "/__plinth/device". */
  path?: string;
  /** Local copy. Default localStorage (memory when unavailable). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Wait this long to batch writes. Default 250 ms. */
  debounceMs?: number;
  /** Record timezone, language, color scheme and viewport under "env" on start. Default true. */
  reportEnvironment?: boolean;
  fetch?: typeof fetch;
}

export interface DeviceClient {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  remove(key: string): void;
  all(): Record<string, unknown>;
  subscribe(fn: (state: Record<string, unknown>) => void): () => void;
  /** Resolves once the server state has been loaded (or failed to load). */
  ready: Promise<void>;
  /** Sends pending changes now. */
  flush(): Promise<void>;
  /** Forgets this device on the server and locally. */
  reset(): Promise<void>;
}

const KEY = "plinth:device";

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

export function createDevice(options: DeviceClientOptions = {}): DeviceClient {
  const path = options.path ?? "/__plinth/device";
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  let storage = options.storage;
  if (!storage) {
    try {
      storage = globalThis.localStorage;
      storage.setItem(`${KEY}:probe`, "1");
      storage.removeItem(`${KEY}:probe`);
    } catch {
      storage = memoryStorage();
    }
  }
  const saved = JSON.parse(storage.getItem(KEY) ?? "{}") as { state?: Record<string, unknown>; pending?: Record<string, unknown> };
  let state: Record<string, unknown> = saved.state ?? {};
  let pending: Record<string, unknown> = saved.pending ?? {};
  const listeners = new Set<(s: Record<string, unknown>) => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<void> | null = null;

  const persist = () => storage!.setItem(KEY, JSON.stringify({ state, pending }));
  const emit = () => listeners.forEach((fn) => fn({ ...state }));

  async function flush(): Promise<void> {
    if (inflight) await inflight;
    if (!Object.keys(pending).length) return;
    const patch = pending;
    pending = {};
    persist();
    inflight = (async () => {
      try {
        const res = await doFetch(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch), credentials: "same-origin" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { state: Record<string, unknown> };
        // Server state plus anything changed while the request was in flight.
        state = { ...body.state };
        for (const [k, v] of Object.entries(pending)) v === null ? delete state[k] : (state[k] = v);
        persist();
        emit();
      } catch {
        // Keep the patch for the next attempt (offline, server down).
        pending = { ...patch, ...pending };
        persist();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void flush(), options.debounceMs ?? 250);
  };

  const write = (key: string, value: unknown) => {
    if (value === null || value === undefined) delete state[key];
    else state[key] = value;
    pending[key] = value ?? null;
    persist();
    emit();
    schedule();
  };

  const ready = (async () => {
    try {
      const res = await doFetch(path, { credentials: "same-origin" });
      if (res.ok) {
        const body = (await res.json()) as { state: Record<string, unknown> };
        state = { ...body.state };
        for (const [k, v] of Object.entries(pending)) v === null ? delete state[k] : (state[k] = v);
        persist();
        emit();
      }
    } catch {
      /* offline: keep the local copy */
    }
    if (options.reportEnvironment !== false && typeof window !== "undefined") {
      const env = {
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        language: navigator.language,
        colorScheme: window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light",
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
      if (JSON.stringify(state.env) !== JSON.stringify(env)) write("env", env);
    }
    if (Object.keys(pending).length) schedule();
  })();

  if (typeof window !== "undefined") window.addEventListener?.("online", () => void flush());

  return {
    get: <T>(key: string) => state[key] as T | undefined,
    set: write,
    remove: (key) => write(key, null),
    all: () => ({ ...state }),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    ready,
    flush,
    async reset() {
      state = {};
      pending = {};
      storage!.removeItem(KEY);
      emit();
      await doFetch(path, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
    },
  };
}
