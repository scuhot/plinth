/**
 * Browser side of Sync: a local, offline-capable copy of one collection.
 * Reads are synchronous; writes apply locally at once and are pushed in the
 * background. Changes from other devices arrive by polling, when the browser comes
 * back online, and instantly when the app has realtime configured.
 *
 *   import { createSyncStore } from "plinthjs/sync/client";
 *   const todos = createSyncStore<{ title: string; done: boolean }>("todos");
 *   todos.subscribe(() => render(todos.list()));
 *   todos.put(crypto.randomUUID(), { title: "Buy milk", done: false });
 */

export interface SyncStoreOptions {
  /** Default "/__plinth/sync". */
  path?: string;
  /** Default localStorage (memory when unavailable). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** Poll interval. Default 30 s; 0 disables polling. */
  intervalMs?: number;
  /** Push delay after a local change. Default 200 ms. */
  debounceMs?: number;
  /** Realtime mount path, to get instant updates when the server announces a sync room. Default "/realtime"; false disables. */
  realtimePath?: string | false;
  fetch?: typeof fetch;
  /** Extra headers (e.g. Authorization for token auth). */
  headers?: () => Record<string, string>;
}

export interface SyncStore<T extends Record<string, unknown>> {
  list(): Array<T & { id: string }>;
  get(id: string): (T & { id: string }) | undefined;
  put(id: string, data: T): void;
  update(id: string, patch: Partial<T>): void;
  delete(id: string): void;
  subscribe(fn: () => void): () => void;
  /** Push pending changes and pull new ones now. */
  sync(): Promise<void>;
  readonly status: { pending: number; lastSync: number | null; online: boolean; error: string | null };
  /** Stops timers and connections. */
  close(): void;
}

interface Persisted<T> {
  docs: Record<string, { data: T; version: number }>;
  cursor: number;
  pending: Record<string, { data: T | null; base: number; baseDoc: T | null; seq: number }>;
  clientId: string;
}

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

export function createSyncStore<T extends Record<string, unknown>>(collection: string, options: SyncStoreOptions = {}): SyncStore<T> {
  const path = (options.path ?? "/__plinth/sync").replace(/\/$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  let storage = options.storage;
  if (!storage) {
    try {
      storage = globalThis.localStorage;
      storage.getItem("x");
    } catch {
      storage = memoryStorage();
    }
  }
  const key = `plinth:sync:${collection}`;
  const loaded = JSON.parse(storage.getItem(key) ?? "null") as Persisted<T> | null;
  const s: Persisted<T> = loaded ?? {
    docs: {},
    cursor: 0,
    pending: {},
    clientId: Math.random().toString(36).slice(2) + Date.now().toString(36),
  };
  let seq = 0;
  const listeners = new Set<() => void>();
  const status = { pending: Object.keys(s.pending).length, lastSync: null as number | null, online: true, error: null as string | null };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let socket: WebSocket | null = null;
  let closed = false;

  const persist = () => {
    status.pending = Object.keys(s.pending).length;
    storage!.setItem(key, JSON.stringify(s));
  };
  const emit = () => listeners.forEach((fn) => fn());

  const view = (id: string): T | null | undefined => (id in s.pending ? s.pending[id]!.data : s.docs[id]?.data);

  const write = (id: string, data: T | null) => {
    const current = s.pending[id];
    s.pending[id] = current
      ? { ...current, data, seq: ++seq }
      : { data, base: s.docs[id]?.version ?? 0, baseDoc: s.docs[id]?.data ?? null, seq: ++seq };
    persist();
    emit();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void store.sync(), options.debounceMs ?? 200);
  };

  function connect(room: string) {
    if (options.realtimePath === false || socket || closed || typeof WebSocket === "undefined" || typeof location === "undefined") return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${proto}://${location.host}${options.realtimePath ?? "/realtime"}/${room}`);
    socket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        const data = msg.type === "message" ? msg.data : msg;
        if (data?.type === "sync" && data.clientId !== s.clientId && data.cursor > s.cursor) void store.sync();
      } catch {
        /* ignore */
      }
    };
    socket.onclose = () => {
      socket = null;
      if (!closed) setTimeout(() => connect(room), 5000);
    };
  }

  async function run(): Promise<void> {
    const sent = Object.entries(s.pending).map(([id, p]) => ({ id, ...p }));
    const res = await doFetch(`${path}/${encodeURIComponent(collection)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...(options.headers?.() ?? {}) },
      body: JSON.stringify({
        since: s.cursor,
        clientId: s.clientId,
        changes: sent.map((p) => ({ id: p.id, data: p.data, base: p.base })),
        base: Object.fromEntries(sent.map((p) => [p.id, p.baseDoc])),
      }),
    });
    if (!res.ok) throw new Error(`sync failed: ${res.status}`);
    const body = (await res.json()) as { changes: Array<{ id: string; data: T | null; version: number }>; cursor: number; more: boolean; room: string | null };
    for (const c of body.changes) {
      if (c.data === null) delete s.docs[c.id];
      else s.docs[c.id] = { data: c.data, version: c.version };
    }
    s.cursor = Math.max(s.cursor, body.cursor);
    // Drop pending edits that were sent and not changed again since.
    for (const p of sent) if (s.pending[p.id]?.seq === p.seq) delete s.pending[p.id];
    persist();
    emit();
    if (body.room) connect(body.room);
    if (body.more || Object.keys(s.pending).length) again = true;
  }

  const store: SyncStore<T> = {
    list() {
      const ids = new Set([...Object.keys(s.docs), ...Object.keys(s.pending)]);
      const out: Array<T & { id: string }> = [];
      for (const id of [...ids].sort()) {
        const d = view(id);
        if (d) out.push({ ...d, id });
      }
      return out;
    },
    get(id) {
      const d = view(id);
      return d ? { ...d, id } : undefined;
    },
    put: (id, data) => write(id, { ...data }),
    update(id, patch) {
      const d = view(id);
      if (!d) throw new Error(`No document "${id}"`);
      write(id, { ...d, ...patch });
    },
    delete: (id) => write(id, null),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async sync() {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        try {
          do {
            again = false;
            await run();
          } while (again);
          status.error = null;
          status.online = true;
          status.lastSync = Date.now();
        } catch (err) {
          status.error = (err as Error).message;
          status.online = false;
        } finally {
          running = null;
          emit();
        }
      })();
      return running;
    },
    status,
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      socket?.close();
    },
  };

  const interval = options.intervalMs ?? 30_000;
  const poll = interval > 0 ? setInterval(() => void store.sync(), interval) : null;
  if (typeof window !== "undefined") window.addEventListener?.("online", () => void store.sync());
  void store.sync();
  return store;
}
