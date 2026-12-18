import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import type { ServerApp } from "../../runtime/app.js";
import type { Platform, RealtimeDriver } from "../../runtime/platform.js";
import { roomLogic, type RealtimeConnection } from "../../primitives/realtime.js";
import { log } from "../../primitives/log.js";
import { toWebRequest } from "./http.js";

interface NodeConnection extends RealtimeConnection {
  socket: WebSocket;
}

/** In-process WebSocket rooms for the Node adapter and the Vite dev server. */
export class NodeRealtimeHub {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly rooms = new Map<string, Set<NodeConnection>>();

  driver(): RealtimeDriver {
    return {
      publish: async (room, data) => roomLogic.publish(data, this.list(room)),
      members: async (room) => this.list(room).map((c) => ({ id: c.id, identity: c.identity })),
    };
  }

  private list(room: string): NodeConnection[] {
    return [...(this.rooms.get(room) ?? [])];
  }

  /**
   * Handles an HTTP upgrade. Resolves true when the request was a realtime path
   * (accepted or rejected), false when the caller should handle it.
   */
  async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    getApp: () => Promise<ServerApp | null> | ServerApp | null,
    platform: Platform,
  ): Promise<boolean> {
    const app = await getApp();
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    const room = app?.matchRealtime(pathname);
    if (!app || !room) return false;

    let identity: Record<string, unknown> | null;
    try {
      identity = await app.authorizeRealtime(toWebRequest(req), room, platform);
    } catch (err) {
      log.error("realtime authorize failed", { room, error: err });
      identity = null;
    }
    if (!identity) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const conn: NodeConnection = {
        id: crypto.randomUUID(),
        identity: identity!,
        socket: ws,
        send: (data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(roomLogic.encode(data));
        },
      };
      let members = this.rooms.get(room);
      if (!members) this.rooms.set(room, (members = new Set()));
      members.add(conn);
      roomLogic.welcome(conn, this.list(room));

      ws.on("message", async (raw, isBinary) => {
        if (isBinary) return conn.send({ type: "error", error: "binary_not_supported" });
        try {
          const current = await getApp();
          if (!current?.realtime) return;
          current.activate(platform);
          await roomLogic.message(current.realtime, room, conn, raw.toString(), this.list(room));
        } catch (err) {
          log.error("realtime message handler failed", { room, error: err });
        }
      });
      ws.on("close", () => {
        members!.delete(conn);
        if (members!.size === 0) this.rooms.delete(room);
        roomLogic.leave(conn, this.list(room));
      });
      ws.on("error", (err) => log.warn("realtime socket error", { room, error: err }));
    });
    return true;
  }

  close(): void {
    for (const members of this.rooms.values()) for (const c of members) c.socket.close(1001, "server shutting down");
    this.rooms.clear();
    this.wss.close();
  }
}
