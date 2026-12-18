/// <reference types="@cloudflare/workers-types" />
import type { ServerApp } from "../../runtime/app.js";
import type { RealtimeDriver } from "../../runtime/platform.js";
import { roomLogic, type RealtimeConnection } from "../../primitives/realtime.js";
import { log } from "../../primitives/log.js";
import { createCloudflarePlatform, type CloudflareBindingNames } from "./platform.js";

export const REALTIME_BINDING = "PLINTH_REALTIME";
export const DAEMON_BINDING = "PLINTH_DAEMON";
export const ROOM_CLASS = "PlinthRoom";
export const DAEMON_CLASS = "PlinthDaemon";

interface Attachment {
  id: string;
  identity: Record<string, unknown>;
  room: string;
}

/** Realtime driver that reaches each room's Durable Object. */
export function durableRealtimeDriver(env: Record<string, unknown>): RealtimeDriver {
  const ns = () => {
    const n = env[REALTIME_BINDING] as DurableObjectNamespace | undefined;
    if (!n) throw new Error(`[plinth] Durable Object binding ${REALTIME_BINDING} is missing; rebuild so wrangler.json includes it.`);
    return n;
  };
  const stub = (room: string) => ns().get(ns().idFromName(room));
  return {
    async publish(room, data) {
      await stub(room).fetch("https://plinth.room/publish", {
        method: "POST",
        headers: { "x-plinth-room": room },
        body: JSON.stringify(data),
      });
    },
    async members(room) {
      const res = await stub(room).fetch("https://plinth.room/members", { headers: { "x-plinth-room": room } });
      return (await res.json()) as Array<{ id: string; identity: Record<string, unknown> }>;
    },
  };
}

/** Builds the Durable Object classes for an app. They are exported from the generated Worker entry. */
export function createDurableClasses(app: ServerApp, bindings?: CloudflareBindingNames) {
  const platformFor = (env: Record<string, unknown>, state: DurableObjectState) => {
    const platform = createCloudflarePlatform(env, state, bindings);
    platform.realtime = durableRealtimeDriver(env);
    return platform;
  };

  /** One instance per room. Uses the WebSocket Hibernation API, so idle rooms are evicted for free. */
  class PlinthRoom {
    constructor(
      readonly state: DurableObjectState,
      readonly env: Record<string, unknown>,
    ) {}

    connections(except?: WebSocket): RealtimeConnection[] {
      return this.state
        .getWebSockets()
        .filter((ws) => ws !== except)
        .map((ws) => {
          const a = ws.deserializeAttachment() as Attachment;
          return { id: a.id, identity: a.identity, send: (d: unknown) => safeSend(ws, d) };
        });
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/publish") {
        roomLogic.publish(await request.json(), this.connections());
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/members") {
        return Response.json(this.connections().map((c) => ({ id: c.id, identity: c.identity })));
      }
      if (request.headers.get("upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      const attachment: Attachment = {
        id: crypto.randomUUID(),
        identity: JSON.parse(request.headers.get("x-plinth-identity") ?? "{}"),
        room: request.headers.get("x-plinth-room") ?? "",
      };
      this.state.acceptWebSocket(server);
      server.serializeAttachment(attachment);
      const self: RealtimeConnection = { id: attachment.id, identity: attachment.identity, send: (d) => safeSend(server, d) };
      roomLogic.welcome(self, this.connections());
      return new Response(null, { status: 101, webSocket: client });
    }

    async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
      const a = ws.deserializeAttachment() as Attachment;
      const self: RealtimeConnection = { id: a.id, identity: a.identity, send: (d) => safeSend(ws, d) };
      if (typeof message !== "string") return self.send({ type: "error", error: "binary_not_supported" });
      if (!app.realtime) return;
      try {
        app.activate(platformFor(this.env, this.state));
        await roomLogic.message(app.realtime, a.room, self, message, this.connections());
      } catch (err) {
        log.error("realtime message handler failed", { room: a.room, error: err });
      }
    }

    async webSocketClose(ws: WebSocket, code: number): Promise<void> {
      const a = ws.deserializeAttachment() as Attachment;
      roomLogic.leave({ id: a.id, identity: a.identity }, this.connections(ws));
      try {
        ws.close(code === 1005 ? 1000 : code, "closing");
      } catch {
        /* already closed */
      }
    }

    async webSocketError(ws: WebSocket): Promise<void> {
      await this.webSocketClose(ws, 1011);
    }
  }

  /** One instance per daemon, driven by Durable Object alarms. */
  class PlinthDaemon {
    constructor(
      readonly state: DurableObjectState,
      readonly env: Record<string, unknown>,
    ) {}

    async fetch(request: Request): Promise<Response> {
      const name = new URL(request.url).searchParams.get("name") ?? "";
      if (!app.daemons.some((d) => d.name === name)) return new Response("unknown daemon", { status: 404 });
      await this.state.storage.put("name", name);
      if ((await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now() + 100);
      return new Response(null, { status: 204 });
    }

    async alarm(): Promise<void> {
      const name = (await this.state.storage.get<string>("name")) ?? "";
      const def = app.daemons.find((d) => d.name === name);
      if (!def) return; // Daemon removed from the app: let the loop end.
      await this.state.storage.setAlarm(Date.now() + def.every * 1000);
      await app.runDaemon(name, platformFor(this.env, this.state));
    }
  }

  return { PlinthRoom, PlinthDaemon };
}

function safeSend(ws: WebSocket, data: unknown): void {
  try {
    ws.send(roomLogic.encode(data));
  } catch {
    /* socket closing */
  }
}
