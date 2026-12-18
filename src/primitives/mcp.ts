import { timingSafeEqual } from "./auth.js";
import { log } from "./log.js";

/**
 * MCP server primitive. Exposes app functions as Model Context Protocol tools over
 * the Streamable HTTP transport (JSON responses, stateless), so any MCP client
 * (Claude, Cursor, other agents) can call them. Runs on every adapter because it
 * is plain request/response.
 */

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpToolResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpTool<I = any> {
  description: string;
  /** JSON Schema for the tool arguments. */
  inputSchema?: Record<string, unknown>;
  /** Return any JSON value (sent as text + structuredContent) or a full McpToolResult. */
  handler: (args: I, ctx: { request: Request }) => unknown | Promise<unknown>;
}

export interface McpConfig {
  name?: string;
  version?: string;
  instructions?: string;
  /** Path to mount on. Default "/mcp". */
  path?: string;
  /**
   * Env var holding a bearer token clients must send. Default "MCP_TOKEN".
   * When the variable is unset the endpoint is open; set it in production.
   */
  tokenEnv?: string;
  tools: Record<string, McpTool>;
}

/** Helper for type inference on tool arguments. */
export function defineTool<I = Record<string, unknown>>(tool: McpTool<I>): McpTool<I> {
  return tool;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}

const rpcError = (id: JsonRpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  id: id ?? null,
  error: { code, message },
});

function toToolResult(value: unknown): McpToolResult {
  if (value && typeof value === "object" && Array.isArray((value as McpToolResult).content)) {
    return value as McpToolResult;
  }
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  return {
    content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }],
    structuredContent: value && typeof value === "object" && !Array.isArray(value) ? value : { result: value },
  };
}

async function handleRpc(msg: JsonRpcRequest, config: McpConfig, request: Request): Promise<object | null> {
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: config.name ?? "plinth-app", version: config.version ?? "0.0.0" },
          ...(config.instructions ? { instructions: config.instructions } : {}),
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: Object.entries(config.tools).map(([name, t]) => ({
            name,
            description: t.description,
            inputSchema: t.inputSchema ?? { type: "object", properties: {} },
          })),
        },
      };
    case "tools/call": {
      const name = msg.params?.name;
      const tool = config.tools[name];
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${name}`);
      try {
        const value = await tool.handler(msg.params?.arguments ?? {}, { request });
        return { jsonrpc: "2.0", id: msg.id, result: toToolResult(value) };
      } catch (err) {
        log.warn("mcp tool failed", { tool: name, error: (err as Error).message });
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: (err as Error).message }], isError: true },
        };
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export function createMcpHandler(config: McpConfig, env: () => Record<string, string | undefined>) {
  return async (request: Request): Promise<Response> => {
    const token = env()[config.tokenEnv ?? "MCP_TOKEN"];
    if (token) {
      const header = request.headers.get("authorization") ?? "";
      const sent = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
      const enc = new TextEncoder();
      if (!timingSafeEqual(enc.encode(sent), enc.encode(token))) {
        return new Response(JSON.stringify(rpcError(null, -32001, "Unauthorized")), {
          status: 401,
          headers: { "content-type": "application/json", "www-authenticate": "Bearer" },
        });
      }
    }
    if (request.method === "GET") {
      // No server-initiated stream in stateless mode.
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let payload: JsonRpcRequest | JsonRpcRequest[];
    try {
      payload = (await request.json()) as JsonRpcRequest | JsonRpcRequest[];
    } catch {
      return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses = (await Promise.all(messages.map((m) => handleRpc(m, config, request)))).filter(Boolean);
    if (responses.length === 0) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(payload) ? responses : responses[0]);
  };
}
