import { getPlatform } from "../runtime/platform.js";
export type { RealtimeDriver } from "../runtime/platform.js";

/**
 * Realtime rooms over WebSockets. Clients connect to `<path>/<room>`; by default every
 * message a client sends is broadcast to the other members of the room, with
 * join/leave presence events. Server code can publish to a room and read its
 * presence from anywhere (routes, queues, workflows).
 *
 * Node: in-process WebSocket server. Cloudflare: one Durable Object per room using
 * the WebSocket Hibernation API, so idle rooms cost nothing.
 *
 * Wire protocol (JSON text frames), server to client:
 *   { type: "welcome", self: Member, members: Member[] }
 *   { type: "join", member: Member }   { type: "leave", member: Member }
 *   { type: "message", from: Member | null, data: any }   (from is null for server publishes)
 * Client to server: any JSON value, delivered as `data`.
 */

export interface Member {
  id: string;
  /** Whatever `authorize` returned for this connection. */
  identity: Record<string, unknown>;
}

export interface RealtimeConnection extends Member {
  send(data: unknown): void;
}

export interface RealtimeMessageContext {
  room: string;
  from: RealtimeConnection;
  data: unknown;
  members(): Member[];
  /** Send to everyone in the room (optionally except one connection id). */
  broadcast(data: unknown, options?: { except?: string }): void;
}

export interface RealtimeConfig {
  /** Mount path. Clients connect to `${path}/<room>`. Default "/realtime". */
  path?: string;
  /**
   * Decide who may join. Return an identity object to accept, or null/false to reject
   * (403). Default: everyone is accepted with an empty identity.
   */
  authorize?: (request: Request, room: string) => Promise<Record<string, unknown> | null | false> | Record<string, unknown> | null | false;
  /** Handle a client message. Default: broadcast it to the rest of the room. */
  onMessage?: (ctx: RealtimeMessageContext) => void | Promise<void>;
  /** Max message size in bytes. Default 64 KiB. */
  maxMessageBytes?: number;
}

const ROOM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isValidRoom(room: string): boolean {
  return ROOM_RE.test(room);
}

/** Matches a request path against the realtime mount. Returns the room or null. */
export function matchRealtimePath(config: RealtimeConfig | undefined, pathname: string): string | null {
  if (!config) return null;
  const base = (config.path ?? "/realtime").replace(/\/$/, "");
  if (!pathname.startsWith(base + "/")) return null;
  const room = decodeURIComponent(pathname.slice(base.length + 1));
  return isValidRoom(room) ? room : null;
}

const encode = (msg: unknown) => JSON.stringify(msg);

/**
 * Room logic shared by every adapter. The adapter supplies the list of live
 * connections; this decides what each event sends to whom.
 */
export const roomLogic = {
  welcome(conn: RealtimeConnection, all: RealtimeConnection[]) {
    conn.send({ type: "welcome", self: member(conn), members: all.map(member) });
    for (const other of all) if (other.id !== conn.id) other.send({ type: "join", member: member(conn) });
  },
  leave(conn: Member, remaining: RealtimeConnection[]) {
    for (const other of remaining) if (other.id !== conn.id) other.send({ type: "leave", member: member(conn) });
  },
  async message(config: RealtimeConfig, room: string, from: RealtimeConnection, raw: string, all: RealtimeConnection[]) {
    if (raw.length > (config.maxMessageBytes ?? 65_536)) {
      from.send({ type: "error", error: "message_too_large" });
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      from.send({ type: "error", error: "invalid_json" });
      return;
    }
    const ctx: RealtimeMessageContext = {
      room,
      from,
      data,
      members: () => all.map(member),
      broadcast: (payload, options = {}) => {
        for (const c of all) if (c.id !== options.except) c.send({ type: "message", from: member(from), data: payload });
      },
    };
    if (config.onMessage) await config.onMessage(ctx);
    else ctx.broadcast(data, { except: from.id });
  },
  publish(data: unknown, all: RealtimeConnection[]) {
    for (const c of all) c.send({ type: "message", from: null, data });
  },
  encode,
};

function member(c: Member): Member {
  return { id: c.id, identity: c.identity };
}

function driver() {
  const d = getPlatform().realtime;
  if (!d) throw new Error("[plinth] Realtime is not configured: add `realtime: {}` to defineServer().");
  return d;
}

export const realtime = {
  /** Send `data` to every connection in a room. */
  publish(room: string, data: unknown): Promise<void> {
    if (!isValidRoom(room)) throw new TypeError(`[plinth] Invalid room name: ${room}`);
    return driver().publish(room, data);
  },
  /** Who is connected to a room right now. */
  members(room: string): Promise<Member[]> {
    if (!isValidRoom(room)) throw new TypeError(`[plinth] Invalid room name: ${room}`);
    return driver().members(room) as Promise<Member[]>;
  },
};
